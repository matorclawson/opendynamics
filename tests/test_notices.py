"""Synthetic poll-to-Broker boundary; no provider or live sheet calls."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import json
from jsonschema import Draft202012Validator
import unittest

from zeo_core.integrations.hosted.client import (HostedConnectionClient, HostedExpectedBinding,
    HostedOperationRequest, HostedOperationResponse)
from zeoerp.notices import BrokerWhatsAppNotices, ShippingNoticePoller, Template
from zeoerp.ordering import Ordering, Refused
from zeoerp.ports import AccessGrant, CustomerIdentity, DraftApproval, RequestContext
from zeoerp.sheets import SheetsBackend
from zeoerp.values import InMemoryValues
from test_sheets import tables


CONTRACT = json.loads((Path(__file__).parent / "fixtures/broker-twilio-c4d9410e.json").read_text())


class Authority:
    approval = None
    def authorize(self, context, action):
        admin = context.principal_ref == "admin"
        return AccessGrant("demo", CustomerIdentity("whatsapp", "whatsapp:+15550000001"),
                           self.approval, "admin" if admin else "customer")


class StatusNotices(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name)/"journal.sqlite")
        self.values = InMemoryValues(tables())
        self.backend = SheetsBackend(self.values, company_id="demo", cache_seconds=0)
        self.auth = Authority()
        self.engine = Ordering("demo", self.backend, self.auth, self.path)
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
        self.channel = BrokerWhatsAppNotices(HostedConnectionClient(transport=Transport()),
            HostedOperationRequest, connection_id="synthetic-twilio",
            expect=HostedExpectedBinding(connection_revision="1", external_identity="synthetic-account"),
            template=Template(content_sid="HX" + "0" * 32, order_variable="1"))
        self.poller = ShippingNoticePoller(self.backend, self.channel)

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def test_shipped_polls_and_restart_send_exactly_once(self):
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["state"], "confirmed")
        self.poller.poll(self.engine, self.admin)
        self.backend.sync(self.engine)  # Changes ERP-owned fields, preserves Status.
        self.engine.close()
        self.engine = Ordering("demo", self.backend, self.auth, self.path)
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)
        sent = self.calls[0]
        self.assertEqual(sent["operation_id"], "twilio.whatsapp_send_template")
        self.assertEqual(sent["arguments"], {"to": "whatsapp:+15550000001",
            "content_sid": "HX" + "0" * 32, "variables": {"1": self.order["order_id"]}})
        self.assertTrue(sent["idempotency_key"].startswith("shipping_"))
        self.assertEqual(self.engine.db.execute("SELECT state FROM core_orders").fetchone()[0], "fulfilled")

    def test_concurrent_pollers_share_durable_claim(self):
        second = Ordering("demo", self.backend, self.auth, self.path)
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
        self.engine = Ordering("demo", self.backend, self.auth, self.path)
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
            ShippingNoticePoller(other, self.channel).poll(self.engine, self.admin)
        self.assertEqual(self.calls, [])

    def test_cancelled_order_and_other_channel_do_not_dispatch(self):
        with self.engine._transaction():
            self.engine.db.execute("UPDATE core_orders SET state='cancelled'")
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "ORDER_NOT_CONFIRMED")
        with self.engine._transaction():
            self.engine.db.execute("UPDATE core_orders SET state='confirmed'")
            self.engine.db.execute("UPDATE customers SET channel='telegram'")
        self.assertEqual(self.poller.poll(self.engine, self.admin)[0]["reason"], "WHATSAPP_CUSTOMER_REQUIRED")
        self.assertEqual(self.calls, [])

    def test_sheet_reorder_keeps_same_order_and_recipient(self):
        self.values.tables["Orders"].insert(1, [])
        self.poller.poll(self.engine, self.admin)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]["arguments"]["to"], "whatsapp:+15550000001")

    def test_config_refuses_invalid_or_missing_template(self):
        with self.assertRaises(ValueError):
            Template(content_sid="not-approved")
        with self.assertRaises(ValueError):
            Template(content_sid="HX" + "0" * 32, variables={"1": "x" * 201})


if __name__ == "__main__":
    unittest.main()
