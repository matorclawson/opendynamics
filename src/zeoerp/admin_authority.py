"""Receiving half of the injected host-local operator admin capability v1.

Only the owning admitted launcher issues capabilities. No string, MCP header,
model argument or metadata object is a credential. This module never mints one.
"""
from dataclasses import dataclass, field
import math
import re
import time
from typing import Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .mcp_models import INPUTS
from .ordering import Refused, _digest
from .ports import AccessGrant, CustomerIdentity, RequestContext
from .producer_authority import ProducerAuthority, _VerifiedContext

# Exact class-day bound in the owning ADMIN-CAPABILITY-v1 contract.
CLASS_DAY_END_EPOCH = 1794873599.0  # November 16, 2026, 23:59:59 UTC.


class AdminCapabilityGrant(BaseModel):
    """Strict verifier metadata; construction confers no authority."""
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, revalidate_instances="always")
    launcher_identity: Annotated[str, StringConstraints(pattern=r"^sha256:[0-9a-f]{64}$")]
    company_id: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
    action: Literal["fulfill_order"]
    run_id: Annotated[str, StringConstraints(pattern=r"^[\x20-\x7e]{1,128}$")]
    expires_at_epoch: float = Field(gt=0, allow_inf_nan=False)


class AdminCapabilityVerifier(Protocol):
    def verify_admin_capability(self, capability, *, launcher_identity, company_id,
                                action, run_id, now_epoch) -> AdminCapabilityGrant:
        """Read-only exact-type AND retained original-object identity check.

        Owner issuer compares every binding and expiry. Close revokes the
        capability. Must be bounded and thread-safe; never issue on lookup.
        """
        ...


@dataclass(frozen=True)
class _AdminContext(RequestContext):
    principal_ref: str = field(repr=False)
    _capability: object = field(repr=False)
    _owner: object = field(repr=False)
    _fingerprint: str = field(repr=False)


class OperatorAdminAuthority:
    def __init__(self, *, capability_type: type, verifier: AdminCapabilityVerifier,
                 launcher_identity: str, company_id: str, run_id: str,
                 not_after_epoch: float, clock=time.time):
        # Validate configured metadata before retaining any issuer or capability.
        AdminCapabilityGrant(launcher_identity=launcher_identity, company_id=company_id,
            action="fulfill_order", run_id=run_id, expires_at_epoch=not_after_epoch)
        if (not isinstance(capability_type, type) or capability_type in (str, bytes, dict, object, int, float, bool)
                or type(not_after_epoch) not in (int, float) or
                not_after_epoch > CLASS_DAY_END_EPOCH or not callable(clock)
                or not callable(getattr(verifier, "verify_admin_capability", None))):
            raise ValueError("EXPLICIT_ADMIN_VERIFIER_REQUIRED")
        self.capability_type, self.verifier = capability_type, verifier
        self.launcher_identity, self.company_id, self.run_id = launcher_identity, company_id, run_id
        self.not_after_epoch, self.clock = not_after_epoch, clock
        self._context_owner = object()

    def _now(self):
        value = self.clock()
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError("INVALID_ADMIN_CLOCK")
        return value

    def _resolve(self, capability):
        try:
            if type(capability) is not self.capability_type:
                raise ValueError("EXACT_CAPABILITY_TYPE_REQUIRED")
            now = self._now()
            raw = self.verifier.verify_admin_capability(capability,
                launcher_identity=self.launcher_identity, company_id=self.company_id,
                action="fulfill_order", run_id=self.run_id, now_epoch=now)
            if isinstance(raw, BaseModel):
                raw = raw.model_dump(mode="python")
            grant = AdminCapabilityGrant.model_validate(raw)
            now = self._now()  # Issuer lookup latency cannot extend validity.
            if ((grant.launcher_identity, grant.company_id, grant.action, grant.run_id) !=
                    (self.launcher_identity, self.company_id, "fulfill_order", self.run_id) or
                    not now < grant.expires_at_epoch <= self.not_after_epoch <= CLASS_DAY_END_EPOCH):
                raise ValueError("ADMIN_BINDING_OR_EXPIRY_MISMATCH")
            return grant
        except Exception:
            raise Refused("ADMIN_CAPABILITY_REQUIRED") from None

    def admin_context_for(self, capability, request_id):
        """Trusted in-process launcher entry only; no public HTTP/MCP counterpart."""
        try:
            if (type(request_id) is not str or
                    not re.fullmatch(r"[^\x00-\x1f\x7f]{1,128}", request_id)):
                raise ValueError("BOUNDED_ADMIN_REQUEST_REQUIRED")
            grant = self._resolve(capability)
            return _AdminContext(self.company_id, request_id, "host-local-admin", capability,
                                 self._context_owner, _digest(grant.model_dump(mode="json")))
        except Exception:
            raise Refused("ADMIN_CAPABILITY_REQUIRED") from None

    def authorize(self, context, action):
        if (type(context) is not _AdminContext or action != "fulfill_order" or
                context._owner is not self._context_owner or context.company_id != self.company_id or
                context.principal_ref != "host-local-admin" or type(context.request_id) is not str or
                not re.fullmatch(r"[^\x00-\x1f\x7f]{1,128}", context.request_id)):
            raise Refused("ADMIN_CAPABILITY_REQUIRED")
        grant = self._resolve(context._capability)
        if context._fingerprint != _digest(grant.model_dump(mode="json")):
            raise Refused("ADMIN_CAPABILITY_REQUIRED")
        return AccessGrant(self.company_id, CustomerIdentity("admin", self.run_id), role="admin")


class CustomerAndAdminAuthority:
    """Dispatch only private receiving context types, without fallback grants."""
    def __init__(self, *, customer: ProducerAuthority, admin: OperatorAdminAuthority):
        if not isinstance(customer, ProducerAuthority) or not isinstance(admin, OperatorAdminAuthority):
            raise TypeError("EXPLICIT_CUSTOMER_AND_ADMIN_AUTHORITIES_REQUIRED")
        if customer.company_id != admin.company_id or customer.run_id != admin.run_id:
            raise ValueError("COMPOSED_COMPANY_AND_RUN_MUST_MATCH")
        self.customer, self.admin = customer, admin

    def authorize(self, context, action):
        if type(context) is _AdminContext and action == "fulfill_order":
            return self.admin.authorize(context, action)
        if type(context) is _VerifiedContext and action in INPUTS:
            return self.customer.authorize(context, action)
        raise Refused("UNAUTHENTICATED")
