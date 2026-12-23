"""Synthetic poll-to-Broker boundary; no provider or live sheet calls."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import json
from jsonschema import Draft202012Validator
import unittest

from zeo_core.integrations.hosted.client import (HostedConnectionClient, HostedExpectedBinding,
    HostedOperationRequest, HostedOperationResponse)
from zeoerp.notices import BrokerNotices, NoticePermit, NoticeRoute, ShippingNoticePoller
from zeoerp.ordering import Ordering, Refused
from zeoerp.ports import AccessGrant, CustomerIdentity, DraftApproval, RequestContext
from zeoerp.sheets import SheetsBackend
from zeoerp.values import InMemoryValues
from test_sheets import tables


# Fixed synthetic time keeps permit expiry tests independent of the host date.
NOTICE_NOW = 1794959880
NOTICE_EXPIRES = NOTICE_NOW + 60


CONTRACT = json.loads((Path(__file__).parent / "fixtures/broker-telegram-c4d9410e.json").read_text())


class Authority:
    approval = None
    def authorize(self, context, action):
        admin = context.principal_ref == "admin"
        return AccessGrant("demo", CustomerIdentity("telegram", "15550000001"),
                           self.approval, "admin" if admin else "customer")


class SyntheticNoticeAuthority:
    """Synthetic grant fixture; not the production mapping verifier."""
    def authorize_notice(self, **fields):
        fields.pop("now")
        return NoticePermit(**fields, valid_until=NOTICE_EXPIRES, binding_ref="synthetic-reviewed-binding")


class StatusNotices(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name)/"journal.sqlite")
        self.values = InMemoryValues(tables())
        self.backend = SheetsBackend(self.values, company_id="demo", cache_seconds=0)
        self.auth = Authority()
        self.engine = Ordering("demo", self.backend, self.auth, self.path, clock=lambda: NOTICE_NOW)
        self.admin = RequestContext("demo", "poll", "admin")
        ctx = RequestContext("demo", "draft", "customer")
        draft = self.engine.create_draft_order(ctx, [{"product_id": "tea", "quantity": 1}])
        self.auth.approval = DraftApproval(draft["order_id"], draft["version"])
        self.order = self.engine.confirm_order(RequestContext("demo", "confirm", "customer"),
                                               draft["order_id"], draft["version"])
        self.backend.sync(self.engine)
        self.values.tables["Orders"][1][10] = "shipped"
        outer = self
        self.calls = []
        self.response = {"status": "confirmed", "execution_id": "synthetic-send",
                         "result": {"confirmation_digest": "a" * 64}, "receipt": {"result_digest": "a" * 64}}
        class Transport:
            def invoke(self, request):
                outer.assertFalse(outer.engine.db.in_transaction)
                Draft202012Validator(CONTRACT["schema"]).validate(request.arguments)
                outer.calls.append(request.model_dump(mode="json", exclude_none=True))
                if isinstance(outer.response, BaseException):
                    raise outer.response
                return HostedOperationResponse.model_validate(outer.response)
        self.channel = BrokerNotices(HostedConnectionClient(transport=Transport()),
            HostedOperationRequest, connection_id="synthetic-telegram",
            expect=HostedExpectedBinding(connection_revision="1", external_identity="synthetic-account"),
            route=NoticeRoute(channel="telegram", operation="telegram.message.send",
                recipient_field="chat_id", recipient_pattern=r"[1-9][0-9]{0,14}",
                recipient_integer=True, arguments={"text": "Your order {order_id} has shipped."}))
        self.notice_auth = SyntheticNoticeAuthority()
        self.poller = ShippingNoticePoller(self.backend, self.channel, self.notice_auth)

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def test_shipped_polls_and_restart_send_exactly_once(self):
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["state"], "confirmed")
        self.poller.poll(self.engine, self.admin)
        self.backend.sync(self.engine)  # Changes ERP-owned fields, preserves Status.
        self.engine.close()
        self.engine = Ordering("demo", self.backend, self.auth, self.path, clock=lambda: NOTICE_NOW)
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)
        sent = self.calls[0]
        self.assertEqual(sent["operation_id"], "telegram.message.send")
        self.assertEqual(sent["arguments"], {"chat_id": 15550000001,
            "text": "Your order " + self.order["order_id"] + " has shipped."})
        self.assertTrue(sent["idempotency_key"].startswith("shipping_"))
        self.assertEqual(self.engine.db.execute("SELECT state FROM core_orders").fetchone()[0], "fulfilled")

    def test_concurrent_pollers_share_durable_claim(self):
        second = Ordering("demo", self.backend, self.auth, self.path, clock=lambda: NOTICE_NOW)
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                list(pool.map(lambda e: self.poller.poll(e, self.admin), [self.engine, second]))
            self.assertEqual(len(self.calls), 1)
        finally:
            second.close()

    def assert_held_once(self, response):
        self.response = response
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["state"], "held")
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)

    def test_timeout_never_resends(self):
        self.assert_held_once(TimeoutError())

    def test_ambiguous_never_resends(self):
        self.assert_held_once({"status": "ambiguous", "execution_id": "unknown"})

    def test_safe_failure_never_automatically_resends(self):
        self.assert_held_once({"status": "failed_safe", "execution_id": "safe"})

    def test_missing_confirmation_receipt_holds(self):
        self.assert_held_once({"status": "confirmed", "execution_id": "missing-receipt"})

    def test_crash_after_claim_does_not_resend_on_restart(self):
        self.response = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.poller.poll(self.engine, self.admin)
        self.engine.close()
        self.engine = Ordering("demo", self.backend, self.auth, self.path, clock=lambda: NOTICE_NOW)
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["state"], "held")
        self.assertEqual(len(self.calls), 1)

    def test_no_ship_no_send_and_non_admin_refused(self):
        self.values.tables["Orders"][1][10] = "processing"
        self.assertEqual(self.poller.poll(self.engine, self.admin), [])
        with self.assertRaises(Refused):
            self.poller.poll(self.engine, RequestContext("demo", "poll", "customer"))
        self.assertEqual(self.calls, [])

    def test_duplicate_and_tampered_rows_never_send(self):
        row = self.values.tables["Orders"][1]
        self.values.tables["Orders"].append(row[:])
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "DUPLICATE_BUSINESS_ID")
        self.values.tables["Orders"].pop()
        row[1] = "attacker"
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "ORDER_ROW_MISMATCH")
        self.assertEqual(self.calls, [])

    def test_wrong_company_backend_refuses(self):
        other = SheetsBackend(self.values, company_id="other")
        with self.assertRaises(Refused):
            ShippingNoticePoller(other, self.channel, self.notice_auth).poll(self.engine, self.admin)
        self.assertEqual(self.calls, [])

    def test_cancelled_order_and_other_channel_do_not_dispatch(self):
        with self.engine._transaction():
            self.engine.db.execute("UPDATE core_orders SET state='cancelled'")
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "ORDER_NOT_CONFIRMED")
        with self.engine._transaction():
            self.engine.db.execute("UPDATE core_orders SET state='confirmed'")
            self.engine.db.execute("UPDATE customers SET channel='other'")
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "CHANNEL_BINDING_MISMATCH")
        self.assertEqual(self.calls, [])

    def test_sheet_reorder_keeps_same_order_and_recipient(self):
        self.values.tables["Orders"].insert(1, [])
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]["arguments"]["chat_id"], 15550000001)

    def test_fulfillment_operation_and_notice_claim_commit_together(self):
        self.poller.poll(self.engine, self.admin)
        operation = self.engine.db.execute("SELECT * FROM core_operations WHERE action='fulfill_order'").fetchone()
        self.assertEqual(operation["request_id"], self.calls[0]["idempotency_key"])
        self.assertEqual(json.loads(operation["result"])["state"], "fulfilled")
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(self.engine.db.execute(
            "SELECT COUNT(*) FROM core_operations WHERE action='fulfill_order'").fetchone()[0], 1)

    def test_malformed_row_reports_hold_and_does_not_send(self):
        self.values.tables["Orders"][1].pop()
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "MALFORMED_ORDER_ROW")
        self.assertEqual(self.calls, [])

    def test_notice_binding_mismatch_refuses_before_claim(self):
        class WrongBinding(SyntheticNoticeAuthority):
            def authorize_notice(self, **fields):
                return super().authorize_notice(**fields).model_copy(update={"customer_id": "other"})
        self.poller.authority = WrongBinding()
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "NOTICE_AUTHORITY_REQUIRED")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.engine.db.execute("SELECT state FROM core_orders").fetchone()[0], "confirmed")

    def test_notice_binding_expired_refuses_before_claim(self):
        self.engine.clock = lambda: NOTICE_EXPIRES
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "NOTICE_AUTHORITY_REQUIRED")
        self.assertEqual(self.calls, [])

    def test_notice_expiry_after_claim_holds_without_send(self):
        times = iter([NOTICE_EXPIRES - 2, NOTICE_EXPIRES - 1, NOTICE_EXPIRES])
        self.engine.clock = lambda: next(times)
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["state"], "held")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.engine.db.execute("SELECT state FROM shipping_notices").fetchone()[0], "held")

    def test_config_refuses_invalid_or_missing_route(self):
        with self.assertRaises(ValueError):
            NoticeRoute(channel="Telegram", operation="telegram.message.send",
                        recipient_field="chat_id", recipient_pattern=".*", arguments={})
        with self.assertRaises(ValueError):
            NoticeRoute(channel="telegram", operation="telegram.message.send",
                        recipient_field="chat_id", recipient_pattern=".*", arguments={"chat_id": 7})

    def test_group_tracker_and_noncanonical_recipient_refused(self):
        for value in ("-123456", "shop-abcdef", "+123456", "0123456", "15550000001 "):
            with self.subTest(value=value):
                with self.engine._transaction():
                    self.engine.db.execute("UPDATE customers SET user_id=?", (value,))
                self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "INVALID_RECIPIENT")
        self.assertEqual(self.calls, [])

    def test_whatsapp_template_is_only_a_configuration_change(self):
        schema = json.loads((Path(__file__).parent / "fixtures/broker-twilio-c4d9410e.json").read_text())["schema"]
        route = NoticeRoute(channel="whatsapp", operation="twilio.whatsapp_send_template",
            recipient_field="to", recipient_pattern=r"whatsapp:\+[1-9][0-9]{6,14}",
            arguments={"content_sid": "HX" + "0" * 32, "variables": {"1": "{order_id}"}})
        self.channel.route = route
        # The same adapter/poller classes; only explicit operator configuration
        # and this synthetic authenticated binding change.
        with self.engine._transaction():
            self.engine.db.execute("UPDATE customers SET channel='whatsapp',user_id='whatsapp:+15550000001'")
        outer = self
        class Transport:
            def invoke(self, request):
                Draft202012Validator(schema).validate(request.arguments)
                outer.calls.append(request.model_dump(mode="json"))
                return HostedOperationResponse.model_validate(outer.response)
        self.channel.client = HostedConnectionClient(transport=Transport())
        self.poller.poll(self.engine, self.admin)
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]["operation_id"], "twilio.whatsapp_send_template")
        self.assertEqual(self.calls[0]["arguments"]["to"], "whatsapp:+15550000001")


if __name__ == "__main__":
    unittest.main()
