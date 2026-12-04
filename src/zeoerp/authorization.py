"""Narrow fail-closed adapter for an injected Core verifier and Runtime admission.

No issuer, keys, wire decoder, identity service or nonce cache is implemented.
The trusted launcher must inject the actual admitted dependencies. Test doubles
are synthetic only; dataclass values are not transferable bearer authority.
"""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType
from typing import Protocol, cast

from .documents import require_id
from .serialization import canonical_json, load_canonical_json, sha256_bytes


class AuthorizationRefused(RuntimeError):
    """Fixed refusal code only; raw authority/context/signatures are never echoed."""


def _id(value: object) -> str:
    result = getattr(value, "value", None)
    require_id(cast(str, result))
    return cast(str, result)


@dataclass(frozen=True)
class BusinessRequest:
    company_id: str
    operation: str
    resource_ref: str
    expected_version: int
    idempotency_key: str
    payload_json: bytes

    def __post_init__(self) -> None:
        for value in (self.company_id, self.operation, self.resource_ref, self.idempotency_key):
            require_id(value)
        if type(self.expected_version) is not int or self.expected_version < 0:
            raise ValueError("explicit expected resource version required")
        load_canonical_json(self.payload_json)

    def digest(self) -> str:
        # Hash the exact supplied canonical payload bytes, not a normalized copy.
        return sha256_bytes(canonical_json({
            "company_id": self.company_id, "operation": self.operation,
            "resource_ref": self.resource_ref, "expected_version": self.expected_version,
            "idempotency_key": self.idempotency_key,
            "payload_sha256": sha256_bytes(self.payload_json),
        }))


@dataclass(frozen=True)
class CompanyAuthority:
    """Server-owned expectations; Core identifier objects are injected, not copied."""
    company_id: str
    organization_id: object
    connection_id: object
    connector_revision: object
    operations: frozenset[str]
    callers: frozenset[str]
    review_approvers: frozenset[str]

    def __post_init__(self) -> None:
        require_id(self.company_id)
        for value in (self.organization_id, self.connection_id, self.connector_revision):
            _id(value)
        for values in (self.operations, self.callers, self.review_approvers):
            if type(values) is not frozenset or not values:
                raise ValueError("explicit immutable controller policy sets required")
            for value in values:
                require_id(value)
        if self.callers & self.review_approvers:
            raise ValueError("callers and review approvers must be disjoint")


@dataclass(frozen=True)
class PolicyDecision:
    """Result from Runtime's admitted current-policy/identity/approval binding.

    This data class does not authenticate either the caller or the approver.
    In particular an agent seat label cannot name itself as a human approver.
    """
    allowed: bool
    caller_id: str = ""
    approving_principal_id: str = ""
    approval_ref: str = ""
    admission_ref: str = ""
    policy_revision: str = ""


@dataclass(frozen=True)
class AuthorizedAttempt:
    """Ephemeral verified binding facts, NOT proof of an applied business effect."""
    company_id: str
    caller_id: str
    approving_principal_id: str
    operation: str
    resource_ref: str
    expected_version: int
    idempotency_key: str
    request_digest: str
    authorization_ref: str
    issuer: str
    nonce: str
    expires_at: datetime
    admission_ref: str
    approval_ref: str
    policy_revision: str
    runtime_attempt_ref: str
    runtime_binding_ref: str


class _DecodedContext(Protocol):
    issuer: str
    nonce: str
    issued_at: datetime
    expires_at: datetime
    idempotency_key: object
    authorization_id: object
    approval_refs: tuple[str, ...]
    attempt_id: object
    runtime_binding_id: object


class _VerifiedBinding(Protocol):
    organization_id: object
    connection_id: object
    connector_revision: object
    operation_id: object
    request_digest: str
    checked_at: datetime
    authorization_id: object


class ExactVerifier(Protocol):
    def verify(self, **kwargs: object) -> object: ...


class NonceLedger(Protocol):
    """Read-only view of the SAME company PostgreSQL effect-claim ledger."""
    def authorization_nonce_seen(self, *, company_id: str, issuer: str, nonce: str) -> bool: ...


class _ScopedNonceLookup:
    def __init__(self, ledger: NonceLedger, rule: CompanyAuthority, issuer: str):
        self.ledger, self.rule, self.issuer = ledger, rule, issuer

    def has_authorization_nonce(self, *, organization_id: object, nonce: str) -> bool:
        if _id(organization_id) != _id(self.rule.organization_id):
            raise AuthorizationRefused("nonce_scope_mismatch")
        value = self.ledger.authorization_nonce_seen(company_id=self.rule.company_id,
                                                    issuer=self.issuer, nonce=nonce)
        if type(value) is not bool:
            raise AuthorizationRefused("nonce_state_unknown")
        return value


class AuthorizationAdapter:
    def __init__(self, *, verifier: ExactVerifier, decode_context: Callable[[bytes], object],
                 policy_admission: Callable[[object, BusinessRequest, datetime], PolicyDecision],
                 companies: Mapping[str, CompanyAuthority], ledger: NonceLedger,
                 clock: Callable[[], datetime]):
        if not callable(getattr(verifier, "verify", None)) or not callable(decode_context):
            raise ValueError("admitted Core verifier and context decoder required")
        if not callable(policy_admission) or not callable(clock):
            raise ValueError("admitted Runtime policy and server clock required")
        if not callable(getattr(ledger, "authorization_nonce_seen", None)):
            raise ValueError("same-ledger durable nonce lookup required")
        copied = dict(companies)
        if not copied or any(not isinstance(v, CompanyAuthority) or k != v.company_id
                             for k, v in copied.items()):
            raise ValueError("server-owned exact company expectations required")
        self._verifier, self._decode, self._policy = verifier, decode_context, policy_admission
        self._companies, self._ledger, self._clock = MappingProxyType(copied), ledger, clock

    def authorize(self, request: BusinessRequest, raw_context: bytes | None) -> AuthorizedAttempt:
        if not isinstance(request, BusinessRequest):
            raise AuthorizationRefused("invalid_request")
        if type(raw_context) is not bytes or not 1 <= len(raw_context) <= 65536:
            raise AuthorizationRefused("authority_absent_or_unbounded")
        rule = self._companies.get(request.company_id)
        if rule is None or request.operation not in rule.operations:
            raise AuthorizationRefused("company_or_operation_not_admitted")
        try:
            now = self._clock()
            if not isinstance(now, datetime) or now.utcoffset() is None:
                raise AuthorizationRefused("server_clock_unavailable")
            auth = cast(_DecodedContext, self._decode(raw_context))
            issuer, nonce = auth.issuer, auth.nonce
            require_id(issuer)
            require_id(nonce)
            if (auth.issued_at.utcoffset() is None or auth.expires_at.utcoffset() is None or
                    not auth.issued_at <= now < auth.expires_at):
                raise AuthorizationRefused("authority_time_invalid")
            if _id(auth.idempotency_key) != request.idempotency_key:
                raise AuthorizationRefused("business_key_mismatch")
            digest = request.digest()
            verdict = self._verifier.verify(
                authorization=auth, organization_id=rule.organization_id,
                connection_id=rule.connection_id, connector_revision=rule.connector_revision,
                operation_id=request.operation, request_digest=digest, now=now,
                seen_nonces=_ScopedNonceLookup(self._ledger, rule, issuer))
            if getattr(verdict, "authorized", None) is not True:
                raise AuthorizationRefused("mechanical_authority_refused")
            verdict = cast(_VerifiedBinding, verdict)
            if (verdict.organization_id != rule.organization_id or
                    verdict.connection_id != rule.connection_id or
                    verdict.connector_revision != rule.connector_revision or
                    _id(verdict.operation_id) != request.operation or
                    verdict.request_digest != digest or verdict.checked_at != now or
                    verdict.authorization_id != auth.authorization_id):
                raise AuthorizationRefused("verifier_binding_mismatch")
            policy = self._policy(auth, request, now)  # Current revocation/approval/caller binding EVERY request.
            if not isinstance(policy, PolicyDecision) or policy.allowed is not True:
                raise AuthorizationRefused("current_policy_refused")
            for value in (policy.caller_id, policy.approval_ref, policy.admission_ref, policy.policy_revision):
                require_id(value)
            if policy.caller_id not in rule.callers or policy.approval_ref not in auth.approval_refs:
                raise AuthorizationRefused("caller_or_approval_not_bound")
            if type(policy.approving_principal_id) is not str:
                raise AuthorizationRefused("approver_binding_invalid")
            if request.operation in ("review.record", "catalogue.record", "effect.resolve"):
                if policy.approving_principal_id == policy.caller_id:
                    raise AuthorizationRefused("self_approval_refused")
                if policy.approving_principal_id not in rule.review_approvers:
                    raise AuthorizationRefused("review_approver_not_admitted")
            finished = self._clock()
            if (not isinstance(finished, datetime) or finished.utcoffset() is None or
                    finished < now or finished >= auth.expires_at):
                raise AuthorizationRefused("authority_expired_during_verification")
            return AuthorizedAttempt(request.company_id, policy.caller_id, policy.approving_principal_id,
                request.operation, request.resource_ref, request.expected_version, request.idempotency_key,
                digest, _id(auth.authorization_id), issuer, nonce, auth.expires_at,
                policy.admission_ref, policy.approval_ref, policy.policy_revision,
                _id(auth.attempt_id), _id(auth.runtime_binding_id))
        except AuthorizationRefused:
            raise
        except Exception:
            # Decoder/verifier/ledger/policy errors must not disclose context values.
            raise AuthorizationRefused("authority_dependency_unavailable") from None
