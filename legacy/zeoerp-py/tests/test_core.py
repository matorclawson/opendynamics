"""Channel-neutral stock and order acceptance using synthetic ports only."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

from zeoerp.ordering import Ordering, Refused
from zeoerp.ports import AccessGrant, CustomerIdentity, DraftApproval, InMemoryCatalog, Product, RequestContext


class TestAuthority:
    """Test-only identity/permission source, not a deployable authenticator."""
    def __init__(self):
        self.grants = {
            "wa": AccessGrant("demo", CustomerIdentity("whatsapp", "123")),
            "tg": AccessGrant("demo", CustomerIdentity("telegram", "123")),
            "other": AccessGrant("demo", CustomerIdentity("telegram", "456")),
            "admin": AccessGrant("demo", CustomerIdentity("operator", "admin"), role="admin"),
        }

    def authorize(self, context, action):
        if context.principal_ref not in self.grants:
            raise Refused("UNAUTHENTICATED")
        if action == "fulfill_order" and context.principal_ref != "admin":
            raise Refused("FORBIDDEN")
        return self.grants[context.principal_ref]


class CoreWorkflow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "journal.sqlite")
        self.now = 1000
        self.catalog = InMemoryCatalog((Product("tea", "Tea", "USD", 250, 2, 1),))
        self.authority = TestAuthority()
        self.engine = self.open_engine()
        self.serial = 0

    def open_engine(self):
        return Ordering("demo", self.catalog, self.authority, self.path, clock=lambda: self.now)

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def context(self, principal="wa", request=None):
        self.serial += 1
        return RequestContext("demo", request or "req" + str(self.serial), principal)

    def draft(self, principal="wa", request=None):
        return self.engine.create_draft_order(self.context(principal, request), [{"product_id": "tea", "quantity": 1}])

    def approve(self, draft, principal="wa"):
        self.authority.grants[principal] = replace(self.authority.grants[principal],
            approval=DraftApproval(draft["order_id"], draft["version"]))
        return self.context(principal)

    def test_products_and_check_stock_do_not_reserve(self):
        self.assertEqual(self.engine.list_products()[0]["available"], 1)
        self.assertTrue(self.engine.check_stock([{"product_id": "tea", "quantity": 1}])[0]["sufficient"])
        self.assertFalse(self.engine.check_stock([{"product_id": "tea", "quantity": 2}])[0]["sufficient"])
        draft = self.draft()
        self.assertEqual((draft["state"], draft["total_minor"], draft["currency"]), ("draft", 250, "USD"))
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_same_user_id_in_two_channels_is_two_customers(self):
        wa = self.draft("wa", "same-native-request-id")
        tg = self.draft("tg", "same-native-request-id")
        self.assertNotEqual(wa["customer_id"], tg["customer_id"])
        self.assertNotEqual(wa["order_id"], tg["order_id"])
        self.assertEqual(len(self.engine.my_orders(self.context("wa"))), 1)
        self.assertEqual(len(self.engine.my_orders(self.context("tg"))), 1)
        with self.assertRaisesRegex(Refused, "NOT_FOUND"):
            self.engine.order_status(self.context("tg"), wa["order_id"])

    def test_confirm_is_explicit_and_exact_version(self):
        draft = self.draft()
        with self.assertRaisesRegex(Refused, "EXPLICIT_APPROVAL_REQUIRED"):
            self.engine.confirm_order(self.context(), draft["order_id"], 1)
        context = self.approve(draft)
        with self.assertRaisesRegex(Refused, "STALE_DRAFT"):
            self.engine.confirm_order(context, draft["order_id"], 2)
        confirmed = self.engine.confirm_order(context, draft["order_id"], 1)
        self.assertEqual((confirmed["state"], confirmed["version"]), ("confirmed", 2))
        self.assertEqual(self.engine.list_products()[0]["available"], 0)

    def test_retry_and_restart_preserve_one_order_and_reservation(self):
        draft = self.draft(request="original")
        replay = self.engine.create_draft_order(self.context(request="original"),
                                                [{"quantity": 1, "product_id": "tea"}])
        self.assertEqual(draft, replay)
        context = self.approve(draft)
        confirmed = self.engine.confirm_order(context, draft["order_id"], 1)
        self.engine.close()
        self.engine = self.open_engine()
        self.assertEqual(self.engine.confirm_order(context, draft["order_id"], 1), confirmed)
        self.assertEqual(self.engine.list_products()[0]["available"], 0)
        self.assertEqual(len(self.engine.my_orders(self.context())), 1)

    def test_conflicting_replay_does_not_change_original(self):
        draft = self.draft(request="one")
        with self.assertRaisesRegex(Refused, "CONFLICTING_REPLAY"):
            self.engine.create_draft_order(self.context(request="one"),
                                          [{"product_id": "tea", "quantity": 2}])
        self.assertEqual(self.engine.order_status(self.context(), draft["order_id"])["total_minor"], 250)

    def test_two_connections_cannot_sell_last_unit_twice(self):
        first, second = self.draft("wa"), self.draft("tg")
        contexts = [self.approve(first, "wa"), self.approve(second, "tg")]
        other = self.open_engine()
        barrier = threading.Barrier(2)
        def confirm(pair):
            engine, context, draft = pair
            barrier.wait()
            try:
                return engine.confirm_order(context, draft["order_id"], 1)["state"]
            except Refused as error:
                return str(error)
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(confirm, [(self.engine, contexts[0], first), (other, contexts[1], second)]))
            self.assertCountEqual(results, ["confirmed", "INSUFFICIENT_STOCK"])
        finally:
            other.close()

    def test_cancellation_releases_and_stale_correction_refuses(self):
        draft = self.draft()
        confirmed = self.engine.confirm_order(self.approve(draft), draft["order_id"], 1)
        with self.assertRaisesRegex(Refused, "INVALID_TRANSITION"):
            self.engine.cancel_order(self.context(), draft["order_id"], 1)
        canceled = self.engine.cancel_order(self.context(), draft["order_id"], confirmed["version"])
        self.assertEqual(canceled["state"], "cancelled")
        self.assertEqual(self.engine.list_products()[0]["available"], 1)

    def test_fulfillment_consumes_stock_and_requires_admin(self):
        draft = self.draft()
        self.engine.confirm_order(self.approve(draft), draft["order_id"], 1)
        with self.assertRaisesRegex(Refused, "FORBIDDEN"):
            self.engine.fulfill_order(self.context(), draft["order_id"], 2)
        done = self.engine.fulfill_order(self.context("admin"), draft["order_id"], 2)
        self.assertEqual(done["state"], "fulfilled")
        self.assertEqual(self.engine.list_products()[0]["available"], 0)
        with self.assertRaisesRegex(Refused, "INVALID_TRANSITION"):
            self.engine.cancel_order(self.context(), draft["order_id"], 3)

    def test_price_change_and_expiry_need_a_new_draft(self):
        draft = self.draft()
        self.catalog.rows = (replace(self.catalog.rows[0], price_minor=300),)
        with self.assertRaisesRegex(Refused, "REQUOTE_REQUIRED"):
            self.engine.confirm_order(self.approve(draft), draft["order_id"], 1)
        self.now += 601
        with self.assertRaisesRegex(Refused, "DRAFT_EXPIRED"):
            self.engine.confirm_order(self.approve(draft), draft["order_id"], 1)

    def test_admin_inventory_cannot_hide_committed_stock(self):
        draft = self.draft()
        self.engine.confirm_order(self.approve(draft), draft["order_id"], 1)
        self.catalog.rows = (replace(self.catalog.rows[0], stock_total=0),)
        with self.assertRaisesRegex(Refused, "INVENTORY_BELOW_COMMITTED_STOCK"):
            self.engine.check_stock([{"product_id": "tea", "quantity": 1}])

    def test_currency_and_invalid_line_rules(self):
        self.catalog.rows += (Product("mug", "Mug", "EUR", 1000, 2, 2),)
        with self.assertRaisesRegex(Refused, "MIXED_CURRENCY_ORDER"):
            self.engine.create_draft_order(self.context(),
                [{"product_id": "tea", "quantity": 1}, {"product_id": "mug", "quantity": 1}])
        for lines in ([{"product_id": "tea", "quantity": True}],
                      [{"product_id": "tea", "quantity": 1}] * 2):
            with self.assertRaises(Refused):
                self.engine.check_stock(lines)

    def test_company_and_authority_are_not_actor_strings(self):
        with self.assertRaisesRegex(Refused, "INVALID_CONTEXT"):
            self.engine.my_orders(RequestContext("another-company", "r", "wa"))
        with self.assertRaisesRegex(Refused, "UNAUTHENTICATED"):
            self.engine.my_orders(self.context("arbitrary-actor"))
        with self.assertRaisesRegex(Refused, "WRONG_COMPANY_OR_SCHEMA"):
            Ordering("another-company", self.catalog, self.authority, self.path)

    def test_used_legacy_journal_is_not_silently_reinterpreted(self):
        path = str(Path(self.tmp.name) / "legacy.sqlite")
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE orders(id TEXT)")
        db.close()
        with self.assertRaisesRegex(Refused, "LEGACY_STORE_REQUIRES_EXPLICIT_MIGRATION"):
            Ordering("demo", self.catalog, self.authority, path)
