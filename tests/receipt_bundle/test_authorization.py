"""Synthetic interface/refusal cases, not cryptographic or real-user acceptance."""
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import unittest

from zeoerp.authorization import (
    AuthorizationAdapter, AuthorizationRefused, BusinessRequest, CompanyAuthority, PolicyDecision,
)
from zeoerp.serialization import canonical_json


@dataclass(frozen=True)
class SyntheticId:
    value: str


class SyntheticLedger:
    def __init__(self):
        self.seen = False
        self.calls = []
        self.fail = False

    def authorization_nonce_seen(self, **kwargs):
        self.calls.append(kwargs)
        if self.fail:
            raise RuntimeError("synthetic unavailable ledger")
        return self.seen


class SyntheticVerifier:
    """Contract double ONLY; no signature, identity or Core acceptance claim."""
    def __init__(self):
        self.allowed = True
        self.calls = []
        self.bad_digest = False

    def verify(self, **kwargs):
        self.calls.append(kwargs)
        auth = kwargs["authorization"]
        seen = kwargs["seen_nonces"].has_authorization_nonce(
            organization_id=kwargs["organization_id"], nonce=auth.nonce)
        return SimpleNamespace(authorized=self.allowed and not seen,
            organization_id=kwargs["organization_id"], connection_id=kwargs["connection_id"],
            connector_revision=kwargs["connector_revision"], operation_id=SyntheticId(kwargs["operation_id"]),
            authorization_id=auth.authorization_id, checked_at=kwargs["now"],
            request_digest="wrong" if self.bad_digest else kwargs["request_digest"])


class AuthorizationBoundaryScenarios(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 10, 31, 6, tzinfo=timezone.utc)
        self.request = BusinessRequest("fixture-a", "review.record", "item-a", 1, "business-key",
                                       canonical_json({"gross": "12.34", "currency": "EUR"}))
        self.rule = CompanyAuthority("fixture-a", SyntheticId("org"), SyntheticId("connection"),
            SyntheticId("revision"), frozenset({"review.record", "document.submit"}),
            frozenset({"synthetic-agent"}), frozenset({"synthetic-human-approver"}))
        self.auth = SimpleNamespace(issuer="synthetic-issuer", nonce="nonce-1",
            issued_at=self.now-timedelta(minutes=1), expires_at=self.now+timedelta(minutes=5),
            idempotency_key=SyntheticId("business-key"), authorization_id=SyntheticId("auth-1"),
            approval_refs=("synthetic-human-approval",), attempt_id=SyntheticId("runtime-attempt-1"),
            runtime_binding_id=SyntheticId("runtime-binding-1"))
        self.policy = PolicyDecision(True, "synthetic-agent", "synthetic-human-approver",
                                     "synthetic-human-approval", "fixture-admission", "policy-1")
        self.policy_calls = 0
        self.verifier = SyntheticVerifier()
        self.ledger = SyntheticLedger()
        self.adapter = self.make_adapter()

    def make_adapter(self, **overrides):
        def current_policy(*_):
            self.policy_calls += 1
            return self.policy
        args = dict(verifier=self.verifier, decode_context=lambda _: self.auth,
            policy_admission=current_policy, companies={"fixture-a": self.rule},
            ledger=self.ledger, clock=lambda: self.now)
        args.update(overrides)
        return AuthorizationAdapter(**args)

    def test_exact_bindings_delegated_and_nonce_lookup_is_same_company_issuer_scope(self):
        attempt = self.adapter.authorize(self.request, b"synthetic opaque context")
        self.assertEqual(attempt.caller_id, "synthetic-agent")
        self.assertEqual(attempt.approving_principal_id, "synthetic-human-approver")
        self.assertEqual(attempt.request_digest, self.request.digest())
        self.assertEqual(self.ledger.calls, [dict(company_id="fixture-a", issuer="synthetic-issuer", nonce="nonce-1")])
        self.assertEqual(self.verifier.calls[0]["connection_id"], self.rule.connection_id)
        self.assertEqual(self.verifier.calls[0]["connector_revision"], self.rule.connector_revision)

    def test_absent_wrong_company_or_operation_refuses_without_private_lookup(self):
        for context in (None, b"", "actor-name", b"x" * 65537):
            with self.subTest(context_type=type(context).__name__), self.assertRaises(AuthorizationRefused):
                self.adapter.authorize(self.request, context)
        for request in (replace(self.request, company_id="foreign"), replace(self.request, operation="pay.execute")):
            with self.assertRaises(AuthorizationRefused):
                self.adapter.authorize(request, b"synthetic")
        self.assertEqual(self.ledger.calls, [])

    def test_expired_future_and_wrong_business_key_refuse_before_verification(self):
        for changes in (dict(expires_at=self.now), dict(issued_at=self.now+timedelta(seconds=1)),
                        dict(idempotency_key=SyntheticId("another-key"))):
            saved = vars(self.auth).copy()
            vars(self.auth).update(changes)
            with self.subTest(changes=tuple(changes)), self.assertRaises(AuthorizationRefused):
                self.adapter.authorize(self.request, b"synthetic")
            vars(self.auth).clear()
            vars(self.auth).update(saved)
        self.assertEqual(self.verifier.calls, [])

    def test_unavailable_unknown_or_consumed_nonce_never_becomes_unused(self):
        self.ledger.fail = True
        with self.assertRaises(AuthorizationRefused):
            self.adapter.authorize(self.request, b"synthetic")
        self.ledger.fail = False
        for seen in (True, None, 0):
            self.ledger.seen = seen
            with self.subTest(seen=seen), self.assertRaises(AuthorizationRefused):
                self.adapter.authorize(self.request, b"synthetic")

    def test_agent_label_or_unbound_approval_cannot_approve_its_own_review(self):
        for policy in (replace(self.policy, approving_principal_id="synthetic-agent"),
                       replace(self.policy, caller_id="foreign-agent"),
                       replace(self.policy, approval_ref="another-approval"),
                       replace(self.policy, allowed=False)):
            self.policy = policy
            with self.assertRaises(AuthorizationRefused):
                self.adapter.authorize(self.request, b"synthetic")

    def test_controller_rejects_overlap_between_callers_and_review_approvers(self):
        with self.assertRaisesRegex(ValueError, "must be disjoint"):
            replace(self.rule, review_approvers=self.rule.review_approvers | self.rule.callers)

    def test_current_policy_cannot_self_approve_any_review_action(self):
        actions = ("review.record", "catalogue.record", "effect.resolve")
        self.rule = replace(self.rule, operations=frozenset(actions))
        self.adapter = self.make_adapter()
        self.policy = replace(self.policy, approving_principal_id=self.policy.caller_id)
        for action in actions:
            with self.subTest(action=action), self.assertRaisesRegex(
                    AuthorizationRefused, "^self_approval_refused$"):
                self.adapter.authorize(replace(self.request, operation=action), b"synthetic")

    def test_policy_is_rechecked_and_prior_allowed_attempt_is_not_a_cache(self):
        self.adapter.authorize(self.request, b"synthetic")
        self.policy = replace(self.policy, allowed=False)
        with self.assertRaises(AuthorizationRefused):
            self.adapter.authorize(self.request, b"synthetic")
        self.assertEqual(self.policy_calls, 2)

    def test_verifier_echo_mismatch_and_decoder_failure_refuse_without_echoing_context(self):
        self.verifier.bad_digest = True
        with self.assertRaises(AuthorizationRefused):
            self.adapter.authorize(self.request, b"synthetic")
        def bad_decoder(_):
            raise ValueError("opaque signature must never be logged")
        adapter = self.make_adapter(decode_context=bad_decoder)
        with self.assertRaises(AuthorizationRefused) as caught:
            adapter.authorize(self.request, b"synthetic")
        self.assertNotIn("opaque signature", str(caught.exception))
        self.assertIsNone(caught.exception.__cause__)

    def test_all_business_scope_fields_bind_digest_and_expiry_during_verification_refuses(self):
        changes = (dict(resource_ref="another-item"), dict(expected_version=2),
                   dict(idempotency_key="another-key"), dict(payload_json=canonical_json({"gross": "99.00"})))
        for fields in changes:
            self.assertNotEqual(replace(self.request, **fields).digest(), self.request.digest())
        times = iter([self.now, self.auth.expires_at])
        adapter = self.make_adapter(clock=lambda: next(times))
        with self.assertRaises(AuthorizationRefused):
            adapter.authorize(self.request, b"synthetic")


if __name__ == "__main__":
    unittest.main()
