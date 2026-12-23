"""Verified-call v1 receiving checks. Fake resolver is not live authentication."""
import asyncio
from dataclasses import replace
from types import SimpleNamespace
import unittest

from starlette.datastructures import Headers

from zeoerp.ordering import Refused
from zeoerp.ports import RequestContext
from zeoerp.producer_authority import ProducerAuthority, VerifiedCallClaim, arguments_sha256

NOW = 1794771600
MAP = "a" * 64
SELECTOR = "synthetic-selector"
ORDER = "ord_" + "a" * 24
CONFIRM = {"order_id": ORDER, "draft_version": 1}


class ResolverFixture:
    def __init__(self):
        self.rows = {}
        self.calls = []

    def resolve_verified_call(self, selector, action, arguments_sha256, *, now_epoch):
        self.calls.append((selector, action, arguments_sha256, now_epoch))
        return self.rows[selector]


def approval(**changes):
    data = dict(order_id=ORDER, draft_version=1, prompt_sha256="c"*64,
                prompt_receipt_ref="synthetic-confirmed-prompt", prompt_confirmed_epoch=NOW-1,
                reply_observation_sha256="b"*64, expires_at_epoch=NOW+30)
    data.update(changes)
    return data


def claim(action="list_products", arguments=None, **changes):
    args = {} if arguments is None else arguments
    data = dict(v=1, run_id="synthetic-run", selector=SELECTOR, company_id="demo", channel="telegram",
                user_id="123456", request_id="original-request", action=action,
                arguments_sha256=arguments_sha256(action, args), observation_sha256="b"*64,
                fixture_map_sha256=MAP, grant_expires_at_epoch=NOW+60, approval=None)
    data.update(changes)
    return data


class ProducerChecks(unittest.TestCase):
    def setUp(self):
        self.resolver = ResolverFixture()
        self.resolver.rows[SELECTOR] = claim()
        self.now = NOW
        self.authority = ProducerAuthority(company_id="demo", run_id="synthetic-run", fixture_map_sha256=MAP,
            not_after_epoch=NOW+120, resolver=self.resolver, clock=lambda: self.now)

    def context(self, action="list_products", arguments=None):
        return self.authority.context_for(SELECTOR, action, {} if arguments is None else arguments)

    def test_valid_claim_is_reverified_read_only_for_each_grant(self):
        context = self.context()
        for _ in range(3):
            result = self.authority.authorize(context, "list_products")
            self.assertEqual((result.company_id, result.customer.channel, result.customer.user_id, result.role),
                             ("demo", "telegram", "123456", "customer"))
        self.assertEqual(len(self.resolver.calls), 4)
        self.assertNotIn(SELECTOR, repr(context))

    def test_unknown_forged_or_missing_selector_refuses_without_payload_leak(self):
        for selector in ("forged-private-marker", "", "x\nprivate", None, "non-ascii-雪"):
            with self.subTest(selector_type=type(selector).__name__):
                with self.assertRaisesRegex(Refused, "^UNAUTHENTICATED$"):
                    self.authority.context_for(selector, "list_products", {})

    def test_missing_duplicate_headers_and_wrong_actual_tool_refuse(self):
        for raw in ([], [(b"x-zeoerp-request-id", SELECTOR.encode())]*2,
                    [(b"x-zeoerp-request-id", SELECTOR.encode()), (b"x-zeoerp-request-id", b"other")]):
            ctx = SimpleNamespace(request=SimpleNamespace(headers=Headers(raw=raw)),
                                  params={"name": "list_products", "arguments": {}})
            with self.subTest(count=len(raw)), self.assertRaises(Refused):
                asyncio.run(self.authority(ctx, "list_products"))
        ctx = SimpleNamespace(request=SimpleNamespace(headers=Headers({"X-ZeoERP-Request-ID": SELECTOR})),
                              params={"name": "list_products", "arguments": {}})
        self.assertEqual(asyncio.run(self.authority(ctx, "list_products")).company_id, "demo")
        ctx.params["name"] = "my_orders"
        with self.assertRaises(Refused):
            asyncio.run(self.authority(ctx, "list_products"))

    def test_wrong_company_run_map_action_digest_selector_and_version_refuse(self):
        for changes in ({"company_id": "other"}, {"run_id": "other"}, {"fixture_map_sha256": "c"*64},
                        {"action": "my_orders"}, {"arguments_sha256": "d"*64},
                        {"selector": "other"}, {"v": True}, {"role": "admin"}):
            self.resolver.rows[SELECTOR] = claim(**changes)
            with self.subTest(changes=list(changes)), self.assertRaises(Refused):
                self.context()

    def test_expired_at_context_or_authorize_and_beyond_profile_refuse(self):
        context = self.context()
        self.now = NOW+60
        with self.assertRaises(Refused):
            self.context()
        with self.assertRaises(Refused):
            self.authority.authorize(context, "list_products")
        self.now = NOW
        for value in (NOW+121, float("inf"), True, float("nan")):
            self.resolver.rows[SELECTOR] = claim(grant_expires_at_epoch=value)
            with self.subTest(expiry_type=type(value).__name__), self.assertRaises(Refused):
                self.context()

    def test_changed_resolved_identity_or_lifetime_invalidates_context(self):
        for changes in ({"user_id": "654321"}, {"request_id": "new-request"},
                        {"observation_sha256": "e"*64}, {"grant_expires_at_epoch": NOW+61}):
            self.resolver.rows[SELECTOR] = claim()
            context = self.context()
            self.resolver.rows[SELECTOR] = claim(**changes)
            with self.subTest(changes=list(changes)), self.assertRaises(Refused):
                self.authority.authorize(context, "list_products")

    def test_plain_tampered_and_cross_tool_context_refuse(self):
        for context, action in ((RequestContext("demo", "original-request", SELECTOR), "list_products"),
                                (replace(self.context(), company_id="other"), "list_products"),
                                (replace(self.context(), _arguments_json='{"extra":1}'), "list_products"),
                                (self.context(), "my_orders")):
            with self.subTest(action=action), self.assertRaises(Refused):
                self.authority.authorize(context, action)

    def test_confirm_requires_complete_exact_approval(self):
        self.resolver.rows[SELECTOR] = claim("confirm_order", CONFIRM)
        with self.assertRaises(Refused):
            self.context("confirm_order", CONFIRM)
        for change in ({"order_id": "other"}, {"draft_version": 2},
                       {"reply_observation_sha256": "f"*64}, {"expires_at_epoch": NOW},
                       {"expires_at_epoch": NOW+61}, {"prompt_confirmed_epoch": NOW+1},
                       {"prompt_receipt_ref": ""}, {"prompt_sha256": ""}, {"draft_version": True}):
            self.resolver.rows[SELECTOR] = claim("confirm_order", CONFIRM, approval=approval(**change))
            with self.subTest(changes=list(change)), self.assertRaises(Refused):
                self.context("confirm_order", CONFIRM)
        self.resolver.rows[SELECTOR] = claim("confirm_order", CONFIRM, approval=approval())
        grant = self.authority.authorize(self.context("confirm_order", CONFIRM), "confirm_order")
        self.assertEqual((grant.approval.order_id, grant.approval.draft_version), (ORDER, 1))

    def test_admin_and_unexpected_approval_refuse(self):
        with self.assertRaises(Refused):
            self.context("fulfill_order")
        self.resolver.rows[SELECTOR] = claim(approval=approval())
        with self.assertRaises(Refused):
            self.context()

    def test_typed_model_copy_does_not_bypass_strict_revalidation(self):
        good = VerifiedCallClaim.model_validate(claim("confirm_order", CONFIRM, approval=approval()))
        self.resolver.rows[SELECTOR] = good.model_copy(update={
            "approval": good.approval.model_copy(update={"draft_version": True})})
        with self.assertRaises(Refused):
            self.context("confirm_order", CONFIRM)

    def test_argument_hash_validates_wire_and_never_adds_defaults(self):
        import hashlib
        self.assertEqual(arguments_sha256("list_products", {}), hashlib.sha256(b"{}").hexdigest())
        args = {"lines": [{"quantity": 1, "product_id": "tea"}]}
        self.assertEqual(arguments_sha256("create_draft_order", args),
            hashlib.sha256(b'{"lines":[{"product_id":"tea","quantity":1}]}').hexdigest())
        with self.assertRaises(Refused):
            self.authority.context_for(SELECTOR, "list_products", {"principal_ref": "model"})

    def test_resolution_latency_does_not_extend_expiry(self):
        outer = self
        class SlowResolver(ResolverFixture):
            def resolve_verified_call(self, *args, **kwargs):
                result = super().resolve_verified_call(*args, **kwargs)
                outer.now = NOW+61
                return result
        resolver = SlowResolver()
        resolver.rows[SELECTOR] = claim()
        self.authority.resolver = resolver
        with self.assertRaises(Refused):
            self.context()

    def test_resolver_exception_fails_closed(self):
        self.resolver.rows.clear()
        with self.assertRaisesRegex(Refused, "^UNAUTHENTICATED$"):
            self.context()


if __name__ == "__main__":
    unittest.main()
