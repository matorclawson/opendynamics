"""ERP receiving checks for the injected verified-call resolver contract v1.

The configured resolver verifies actual persisted claims/provenance. This module
never issues selectors, trusts raw header JSON, or supplies a fixture fallback.
"""
import asyncio
from dataclasses import dataclass, field
import hashlib
import json
import math
import re
import time
from typing import Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from .mcp_models import INPUTS
from .ordering import Refused, _digest
from .ports import AccessGrant, CustomerIdentity, DraftApproval, RequestContext

TextRef = Annotated[str, StringConstraints(min_length=1, max_length=256,
                                           pattern=r"^[^\x00-\x1f\x7f]+$")]
Company = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
RequestId = Annotated[str, StringConstraints(min_length=1, max_length=128,
                                            pattern=r"^[^\x00-\x1f\x7f]+$")]
Selector = Annotated[str, StringConstraints(pattern=r"^[\x20-\x7e]{1,256}$")]
Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
Epoch = Annotated[float, Field(gt=0, allow_inf_nan=False)]
Action = Literal["list_products", "check_stock", "create_draft_order", "confirm_order",
                 "order_status", "cancel_order", "my_orders"]


class _Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, revalidate_instances="always")


class ExactApproval(_Closed):
    order_id: TextRef
    draft_version: int = Field(ge=1)
    prompt_sha256: Digest
    prompt_receipt_ref: TextRef
    prompt_confirmed_epoch: Epoch
    reply_observation_sha256: Digest
    expires_at_epoch: Epoch


class VerifiedCallClaim(_Closed):
    """Resolver result only. A typed claim alone is not authentication."""
    v: Literal[1]
    run_id: TextRef
    selector: Selector = Field(repr=False)
    company_id: Company
    channel: Literal["telegram"]
    user_id: Annotated[str, StringConstraints(pattern=r"^[1-9][0-9]{0,15}$")]
    request_id: RequestId
    action: Action
    arguments_sha256: Digest
    observation_sha256: Digest
    fixture_map_sha256: Digest
    grant_expires_at_epoch: Epoch
    approval: ExactApproval | None

    @field_validator("v", mode="before")
    @classmethod
    def integer_version(cls, value):
        if type(value) is not int or value != 1:
            raise ValueError("INTEGER_VERSION_REQUIRED")
        return value

    @field_validator("user_id")
    @classmethod
    def private_chat_bound(cls, value):
        if int(value) > 10**15:
            raise ValueError("CHAT_OUTSIDE_BROKER_BOUND")
        return value


class TrustedClaimResolver(Protocol):
    def resolve_verified_call(self, selector: str, action: str, arguments_sha256: str,
                              *, now_epoch: float) -> VerifiedCallClaim:
        """Read-only synchronous proof/provenance verification by owner backer.

        Must compare the actual frozen argument digest and current run/map/turn
        authority. Repeated lookups never consume updates or dispatch effects.
        """
        ...


@dataclass(frozen=True)
class _VerifiedContext(RequestContext):
    principal_ref: str = field(repr=False)
    _action: str = field(repr=False)
    _arguments_json: str = field(repr=False)
    _arguments_sha256: str = field(repr=False)
    _fingerprint: str = field(repr=False)


def _canonical_arguments(action, arguments):
    if action not in INPUTS or type(arguments) is not dict:
        raise ValueError("INVALID_ACTION_OR_ARGUMENTS")
    INPUTS[action].model_validate(arguments, strict=True)
    # Hash validated wire values, not a model dump that could add defaults.
    return json.dumps(arguments, sort_keys=True, separators=(",", ":"),
                      allow_nan=False, ensure_ascii=True)


def arguments_sha256(action, arguments):
    return hashlib.sha256(_canonical_arguments(action, arguments).encode("utf-8")).hexdigest()


class ProducerAuthority:
    def __init__(self, *, company_id: str, run_id: str, fixture_map_sha256: str,
                 not_after_epoch: float, resolver: TrustedClaimResolver, clock=time.time):
        if (type(company_id) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", company_id) or
                type(run_id) is not str or not 1 <= len(run_id) <= 256 or
                any(ord(c) < 32 or ord(c) == 127 for c in run_id) or
                type(fixture_map_sha256) is not str or not re.fullmatch(r"[0-9a-f]{64}", fixture_map_sha256) or
                type(not_after_epoch) not in (int, float) or not math.isfinite(not_after_epoch) or
                not_after_epoch <= 0 or not callable(clock) or
                not callable(getattr(resolver, "resolve_verified_call", None))):
            raise ValueError("EXPLICIT_PRODUCER_VERIFIER_REQUIRED")
        self.company_id, self.run_id = company_id, run_id
        self.fixture_map_sha256, self.not_after_epoch = fixture_map_sha256, not_after_epoch
        self.resolver, self.clock = resolver, clock

    def _resolve(self, selector, action, digest, arguments):
        try:
            if (type(selector) is not str or not re.fullmatch(r"[\x20-\x7e]{1,256}", selector) or
                    action not in INPUTS):
                raise ValueError("INVALID_SELECTOR_OR_ACTION")
            now = self.clock()
            if type(now) not in (int, float) or not math.isfinite(now):
                raise ValueError("INVALID_CLOCK")
            raw = self.resolver.resolve_verified_call(selector, action, digest, now_epoch=now)
            if isinstance(raw, BaseModel):
                raw = raw.model_dump(mode="python")
            claim = VerifiedCallClaim.model_validate(raw)
            now = self.clock()  # Resolver latency cannot extend claim validity.
            if type(now) not in (int, float) or not math.isfinite(now):
                raise ValueError("INVALID_CLOCK")
            if ((claim.selector, claim.company_id, claim.run_id, claim.fixture_map_sha256,
                 claim.action, claim.arguments_sha256) !=
                    (selector, self.company_id, self.run_id, self.fixture_map_sha256, action, digest) or
                    not now < claim.grant_expires_at_epoch <= self.not_after_epoch):
                raise ValueError("CLAIM_SCOPE_OR_EXPIRY")
            approval = claim.approval
            if action == "confirm_order":
                if (approval is None or
                        (approval.order_id, approval.draft_version) !=
                        (arguments["order_id"], arguments["draft_version"]) or
                        approval.reply_observation_sha256 != claim.observation_sha256 or
                        not approval.prompt_confirmed_epoch <= now < approval.expires_at_epoch <= claim.grant_expires_at_epoch):
                    raise ValueError("EXACT_APPROVAL_REQUIRED")
            elif approval is not None:
                raise ValueError("UNEXPECTED_APPROVAL")
            return claim
        except Exception:
            raise Refused("UNAUTHENTICATED") from None

    def context_for(self, selector, action, arguments):
        """Private receiving entry. No selector issuance or new HTTP endpoint."""
        try:
            canonical = _canonical_arguments(action, arguments)
            digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            claim = self._resolve(selector, action, digest, arguments)
            return _VerifiedContext(claim.company_id, claim.request_id, selector, action,
                canonical, digest, _digest(claim.model_dump(mode="json")))
        except Exception:
            raise Refused("UNAUTHENTICATED") from None

    async def __call__(self, ctx, action):
        try:
            values = ctx.request.headers.getlist("X-ZeoERP-Request-ID")
            if len(values) != 1:
                raise ValueError("ONE_SELECTOR_REQUIRED")
            params = ctx.params or {}
            if params.get("name") != action:
                raise ValueError("ACTUAL_TOOL_REQUIRED")
            arguments = json.loads(_canonical_arguments(action, params.get("arguments", {})))
            return await asyncio.to_thread(self.context_for, values[0], action, arguments)
        except Exception:
            raise Refused("UNAUTHENTICATED") from None

    def authorize(self, context, action):
        if not isinstance(context, _VerifiedContext) or context._action != action:
            raise Refused("UNAUTHENTICATED")
        try:
            arguments = json.loads(context._arguments_json)
            if arguments_sha256(action, arguments) != context._arguments_sha256:
                raise ValueError("CONTEXT_ARGUMENTS_CHANGED")
            claim = self._resolve(context.principal_ref, action, context._arguments_sha256, arguments)
            if ((context.company_id, context.request_id) != (claim.company_id, claim.request_id) or
                    context._fingerprint != _digest(claim.model_dump(mode="json"))):
                raise ValueError("CLAIM_CHANGED")
            approval = claim.approval
            return AccessGrant(claim.company_id, CustomerIdentity(claim.channel, claim.user_id),
                DraftApproval(approval.order_id, approval.draft_version) if approval else None, "customer")
        except Exception:
            raise Refused("UNAUTHENTICATED") from None
