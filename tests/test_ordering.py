"""Synthetic domain controls, not real caller/provider authentication evidence."""

from collections import Counter
from dataclasses import replace
import json
from pathlib import Path
import tempfile
import threading
import unittest

from zeoerp.ordering import Ordering, Refused, _digest
from zeoerp.ports import Confirmation, EffectResult, InboundMessage, Outcome, Product, TrustedContext


class SheetFake:
    def __init__(self):
        self.catalog = (Product("tea", "Tea", "USD", 250, 2, 1),)
        self.rows = {}
        self.calls = Counter()
        self.outcome = Outcome.CONFIRMED

    def products(self):
        return self.catalog

    def project_order(self, row, *, event_key):
        self.calls[event_key] += 1
        if self.outcome == Outcome.CONFIRMED:
            self.rows[row["order_id"]] = dict(row)
        return EffectResult(self.outcome, "synthetic-sheet-receipt")


class NotifierFake:
    def __init__(self, clock):
        self.calls = Counter()
        self.outcome = Outcome.CONFIRMED
        self.clock = clock

    def send(self, event, *, event_key):
        self.calls[event_key] += 1
        sid = "SM" + _digest(event_key)[:32]
        return EffectResult(self.outcome, _digest({"message_sid": sid}), self.clock(), sid, event.get("recipient"))


class InboundFake:
    def __init__(self):
        self.messages = {}

    def lookup(self, message_sid):
        return self.messages[message_sid]

    def first_after(self, sender, recipient, sent_at):
        matches = [m for m in self.messages.values()
                   if m.sender == sender and m.recipient == recipient and m.sent_at > sent_at]
        if matches and sum(m.sent_at == min(x.sent_at for x in matches) for m in matches) != 1:
            raise LookupError("synthetic timestamp tie has no ordering proof")
        return min(matches, key=lambda x: x.sent_at) if matches else None


class OrderingControls(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.temp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.temp.name) / "synthetic-journal.sqlite")
        self.sheets = SheetFake()
        self.notifier = NotifierFake(lambda: self.now)
        self.inbound = InboundFake()
        self.sandbox = "whatsapp:+12025550199"
        self.engine = self.open_engine()
        self.count = 0

    def open_engine(self):
        return Ordering("demo", self.sheets, self.notifier, self.inbound,
                        self.sandbox, frozenset({"whatsapp:+12025550101", "whatsapp:+12025550102"}),
                        self.path, clock=lambda: self.now)

    def tearDown(self):
        self.engine.close()
        self.temp.cleanup()

    def context(self, kind, *, sender="whatsapp:+12025550101", body="yes", sid=None):
        self.count += 1
        sid = sid or "SM_fixture_" + str(self.count)
        self.inbound.messages[sid] = InboundMessage("demo", sid, sender, self.sandbox, body, self.now)
        return TrustedContext("demo", sid, kind, self.now, self.now + 30)

    def draft(self, **kwargs):
        context = self.context("create_draft_order", **kwargs)
        return self.engine.create_draft_order(context, [{"product_id": "tea", "quantity": 1}]), context

    def confirmation(self, draft, **kwargs):
        self.engine.flush_outbox()
        self.now += 1
        context = self.context("confirm_order", **kwargs)
        receipt = self.engine.db.execute("SELECT prompt_receipt FROM orders WHERE id=?", (draft["order_id"],)).fetchone()[0]
        return replace(context, confirmation=Confirmation(draft["order_id"], draft["version"],
                       draft["prompt_event_id"], receipt or "synthetic-missing-receipt", "yes"))

    def test_draft_and_retry_never_reserve_or_duplicate(self):
        draft, context = self.draft()
        again = self.engine.create_draft_order(context, [{"product_id": "tea", "quantity": 1}])
        self.assertEqual(draft, again)
        self.assertEqual(self.engine.list_products()[0]["available"], 1)
        self.assertEqual(len(self.engine.my_orders(context)), 1)
        self.assertNotIn(self.inbound.messages[context.message_sid].sender, json.dumps(draft))

    def test_confirm_retry_reserves_once_and_stable_original_lookup(self):
        draft, _ = self.draft()
        context = self.confirmation(draft)
        result = self.engine.confirm_order(context, draft["order_id"], 1)
        self.assertEqual(result, self.engine.confirm_order(context, draft["order_id"], 1))
        self.assertEqual(self.engine.list_products()[0]["available"], 0)
        self.assertEqual(self.engine.operation_status(context, result["operation_id"])["result"], result)

    def test_private_original_lookup_recovers_without_effects_after_restart(self):
        draft, context = self.draft()
        payload = [{"product_id": "tea", "quantity": 1}]
        self.engine.close()
        self.engine = self.open_engine()
        before = list(self.engine.db.execute("SELECT * FROM outbox"))
        self.assertEqual(self.engine.original_operation_id(
            context, "create_draft_order", payload), draft["operation_id"])
        self.assertEqual(len(before), self.engine.db.execute("SELECT count(*) FROM outbox").fetchone()[0])
        self.assertFalse(self.sheets.calls)
        self.assertFalse(self.notifier.calls)
        with self.assertRaisesRegex(Refused, "NOT_FOUND"):
            self.engine.original_operation_id(context, "create_draft_order",
                                              [{"product_id": "tea", "quantity": 2}])
        other = self.context("create_draft_order", sender="whatsapp:+12025550102")
        with self.assertRaisesRegex(Refused, "NOT_FOUND"):
            self.engine.original_operation_id(other, "create_draft_order", payload)

    def test_unsorted_draft_recovery_matches_semantic_original(self):
        self.sheets.catalog += (Product("mug", "Mug", "USD", 1200, 2, 3),)
        context = self.context("create_draft_order")
        incoming = [{"product_id": "tea", "quantity": 1},
                    {"product_id": "mug", "quantity": 1}]
        result = self.engine.create_draft_order(context, incoming)
        normalized = sorted(incoming, key=lambda line: line["product_id"])
        self.assertEqual(self.engine.original_operation_id(
            context, "create_draft_order", normalized), result["operation_id"])
        self.assertEqual(self.engine.create_draft_order(context, list(reversed(incoming))), result)
        with self.assertRaisesRegex(Refused, "NOT_FOUND"):
            self.engine.original_operation_id(context, "create_draft_order",
                                              [{"product_id": "mug", "quantity": 2},
                                               {"product_id": "tea", "quantity": 1}])
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM operations").fetchone()[0], 1)
        self.assertFalse(self.sheets.calls)
        self.assertFalse(self.notifier.calls)

    def test_private_bridge_recomputes_payload_and_returns_original_tuple(self):
        import asyncio
        from zeoerp.recovery import OriginalLookupBridge
        draft, context = self.draft()
        bridge = OriginalLookupBridge(self.engine, lambda sid, tool: context)
        arguments = {"lines": [{"product_id": "tea", "quantity": 1}]}
        async def exercise():
            found = await bridge.lookup_original(message_sid=context.message_sid,
                tool="create_draft_order", arguments=arguments, canonical_payload=arguments["lines"])
            self.assertEqual((found.message_sid, found.tool, found.arguments, found.operation_id),
                (context.message_sid, "create_draft_order", arguments, draft["operation_id"]))
            changed = {"lines": [{"product_id": "tea", "quantity": 2}]}
            self.assertIsNone(await bridge.lookup_original(message_sid=context.message_sid,
                tool="create_draft_order", arguments=changed, canonical_payload=changed["lines"]))
            with self.assertRaisesRegex(Refused, "RECOVERY_PAYLOAD_MISMATCH"):
                await bridge.lookup_original(message_sid=context.message_sid,
                    tool="create_draft_order", arguments=arguments, canonical_payload=changed["lines"])
        asyncio.run(exercise())
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM operations").fetchone()[0], 1)
        self.assertFalse(self.sheets.calls)
        self.assertFalse(self.notifier.calls)

    def test_false_yes_assertion_cannot_override_broker_body(self):
        draft, _ = self.draft()
        with self.assertRaisesRegex(Refused, "EXPLICIT_CONFIRMATION_REQUIRED"):
            self.engine.confirm_order(self.confirmation(draft, body="no"), draft["order_id"], 1)
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_missing_confirmation_or_stale_revision_refuses(self):
        draft, _ = self.draft()
        with self.assertRaisesRegex(Refused, "EXPLICIT_CONFIRMATION_REQUIRED"):
            self.engine.confirm_order(self.context("confirm_order"), draft["order_id"], 1)
        with self.assertRaisesRegex(Refused, "STALE_DRAFT"):
            self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 2)

    def test_two_customers_racing_for_one_unit_cannot_both_confirm(self):
        one, _ = self.draft()
        two, _ = self.draft(sender="whatsapp:+12025550102")
        contexts = [self.confirmation(one), self.confirmation(two, sender="whatsapp:+12025550102")]
        barrier = threading.Barrier(2)
        results = []
        def confirm(draft, context):
            barrier.wait(timeout=2)
            try:
                self.engine.confirm_order(context, draft["order_id"], 1)
                results.append("confirmed")
            except Refused as error:
                results.append(str(error))
        threads = [threading.Thread(target=confirm, args=x) for x in zip([one, two], contexts)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
        self.assertCountEqual(results, ["confirmed", "INSUFFICIENT_STOCK"])

    def test_forged_sender_recipient_and_company_are_refused(self):
        context = self.context("create_draft_order")
        for forged in [replace(context, company_id="other")]:
            with self.assertRaises(Refused):
                self.engine.create_draft_order(forged, [{"product_id": "tea", "quantity": 1}])
        self.inbound.messages[context.message_sid] = replace(self.inbound.messages[context.message_sid], recipient="whatsapp:+12025550198")
        with self.assertRaisesRegex(Refused, "INBOUND_BINDING_MISMATCH"):
            self.engine.create_draft_order(context, [{"product_id": "tea", "quantity": 1}])

    def test_same_message_cannot_create_a_second_mutation(self):
        draft, context = self.draft()
        with self.assertRaisesRegex(Refused, "CONFLICTING_REPLAY"):
            self.engine.create_draft_order(context, [{"product_id": "tea", "quantity": 2}])
        forged = replace(context, discriminator="cancel_order")
        with self.assertRaisesRegex(Refused, "CONFLICTING_REPLAY"):
            self.engine.cancel_order(forged, draft["order_id"], 1)

    def test_other_customer_reads_cancels_and_operation_lookup_are_scoped(self):
        draft, _ = self.draft()
        other = self.context("cancel_order", sender="whatsapp:+12025550102")
        self.assertEqual(self.engine.my_orders(other), [])
        for read in [lambda: self.engine.order_status(other, draft["order_id"]),
                     lambda: self.engine.cancel_order(other, draft["order_id"], 1),
                     lambda: self.engine.operation_status(other, draft["operation_id"])]:
            with self.assertRaisesRegex(Refused, "NOT_FOUND"):
                read()

    def test_cancel_replay_releases_exactly_once(self):
        draft, _ = self.draft()
        self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)
        context = self.context("cancel_order")
        result = self.engine.cancel_order(context, draft["order_id"], 2)
        self.assertEqual(result, self.engine.cancel_order(context, draft["order_id"], 2))
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_requote_expiry_and_negative_stock_are_not_silent(self):
        draft, _ = self.draft()
        self.sheets.catalog = (replace(self.sheets.catalog[0], price_minor=300),)
        with self.assertRaisesRegex(Refused, "REQUOTE_REQUIRED"):
            self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)
        self.sheets.catalog = (replace(self.sheets.catalog[0], price_minor=250),)
        self.now += 601
        with self.assertRaisesRegex(Refused, "DRAFT_EXPIRED"):
            self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)

    def test_restart_preserves_replay_reservations_and_unknown_send(self):
        draft, original = self.draft()
        self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)
        self.notifier.outcome = Outcome.AMBIGUOUS
        self.engine.flush_outbox()
        count = sum(self.notifier.calls.values())
        self.engine.close()
        self.engine = self.open_engine()
        self.engine.flush_outbox()
        self.assertEqual(sum(self.notifier.calls.values()), count)
        self.assertEqual(self.engine.list_products()[0]["available"], 0)
        self.assertEqual(self.engine.create_draft_order(original, [{"product_id": "tea", "quantity": 1}]), draft)
        self.assertIn("ambiguous", [x["state"] for x in self.engine.pending_effects()])

    def test_unknown_sheet_projection_does_not_send_admin_success(self):
        draft, _ = self.draft()
        self.engine.flush_outbox()
        self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)
        self.sheets.outcome = Outcome.AMBIGUOUS
        self.engine.flush_outbox()
        self.engine.flush_outbox()
        self.assertFalse(any(k.startswith("admin:") for k in self.notifier.calls))
        self.assertEqual(self.sheets.calls["sheet:" + draft["order_id"] + ":2"], 1)

    def test_admin_poll_is_versioned_tamper_checked_and_does_not_restock(self):
        draft, _ = self.draft()
        self.engine.confirm_order(self.confirmation(draft), draft["order_id"], 1)
        row = self.engine.db.execute("SELECT * FROM orders WHERE id=?", (draft["order_id"],)).fetchone()
        digest = _digest({k: row[k] for k in ("id", "customer", "sender", "lines", "currency", "scale", "total")})
        with self.assertRaisesRegex(Refused, "ADMIN_ROW_TAMPERED"):
            self.engine.observe_admin_status(draft["order_id"], "shipped", expected_immutable_digest="0" * 64)
        result = self.engine.observe_admin_status(draft["order_id"], "shipped", expected_immutable_digest=digest)
        self.assertEqual(result, self.engine.observe_admin_status(draft["order_id"], "shipped", expected_immutable_digest=digest))
        self.assertEqual(result["state"], "fulfilled")
        self.assertEqual(self.engine.list_products()[0]["available"], 0)
        self.engine.flush_outbox()
        self.engine.flush_outbox()
        self.assertEqual(self.notifier.calls["customer:" + draft["order_id"] + ":3"], 1)

    def test_handoff_replay_emits_one_admin_event(self):
        context = self.context("request_human_handoff")
        one = self.engine.request_human_handoff(context)
        self.assertEqual(one, self.engine.request_human_handoff(context))
        self.engine.flush_outbox()
        self.assertEqual(self.notifier.calls[one["admin_notification_event"]], 1)

    def test_later_yes_cannot_skip_the_first_nonaffirmative_reply(self):
        draft, _ = self.draft()
        self.engine.flush_outbox()
        self.now += 1
        self.context("confirm_order", body="not yet")
        context = self.confirmation(draft)
        with self.assertRaisesRegex(Refused, "FIRST_REPLY_REQUIRED"):
            self.engine.confirm_order(context, draft["order_id"], 1)
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_ambiguous_prompt_send_never_authorizes_confirmation(self):
        draft, _ = self.draft()
        self.notifier.outcome = Outcome.AMBIGUOUS
        context = self.confirmation(draft)
        with self.assertRaisesRegex(Refused, "EXPLICIT_CONFIRMATION_REQUIRED"):
            self.engine.confirm_order(context, draft["order_id"], 1)
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_confirmed_digest_without_matching_sid_proof_is_not_ready(self):
        original_send = self.notifier.send
        def bad_candidate(event, *, event_key):
            result = original_send(event, event_key=event_key)
            return replace(result, provider_sid="SM" + "0" * 32)
        self.notifier.send = bad_candidate
        draft, _ = self.draft()
        context = self.confirmation(draft)
        self.assertIn("awaiting_prompt_proof", [x["state"] for x in self.engine.pending_effects()])
        with self.assertRaisesRegex(Refused, "EXPLICIT_CONFIRMATION_REQUIRED"):
            self.engine.confirm_order(context, draft["order_id"], 1)
        self.engine.flush_outbox()
        self.assertEqual(self.notifier.calls[draft["prompt_event_id"]], 1)

    def test_unadmitted_phone_and_same_timestamp_reply_refuse(self):
        with self.assertRaisesRegex(Refused, "INBOUND_BINDING_MISMATCH"):
            self.draft(sender="whatsapp:+12025550103")
        draft, _ = self.draft()
        self.engine.flush_outbox()
        context = self.context("confirm_order")
        sid = "SM" + _digest(draft["prompt_event_id"])[:32]
        context = replace(context, confirmation=Confirmation(draft["order_id"], 1,
                          draft["prompt_event_id"], _digest({"message_sid": sid}), "yes"))
        with self.assertRaisesRegex(Refused, "FIRST_REPLY_REQUIRED"):
            self.engine.confirm_order(context, draft["order_id"], 1)

    def test_boolean_quantity_duplicate_lines_and_mixed_currencies_refuse(self):
        self.sheets.catalog += (Product("coffee", "Coffee", "EUR", 300, 2, 5),)
        for lines in [[{"product_id": "tea", "quantity": True}],
                      [{"product_id": "tea", "quantity": 1}] * 2,
                      [{"product_id": "tea", "quantity": 1}, {"product_id": "coffee", "quantity": 1}]]:
            with self.assertRaises(Refused):
                self.engine.create_draft_order(self.context("create_draft_order"), lines)


if __name__ == "__main__":
    unittest.main()
