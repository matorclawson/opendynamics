"""Synthetic Sheets backend and custody-client boundary; no provider calls."""
import copy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest

from zeoerp.ordering import Ordering, Refused
from zeoerp.ports import AccessGrant, CustomerIdentity, DraftApproval, RequestContext
from zeoerp.sheets import SheetsBackend, PRODUCTS, ORDERS, CUSTOMERS
from zeoerp.values import BrokerValues, InMemoryValues, ValuesUnavailable


def tables():
    return {"Products": [PRODUCTS[:], ["tea", "Tea", "USD", "250", "2", "2", "TRUE"],
                         ["mug", "Mug", "USD", "1200", "2", "3", "TRUE"]],
            "Orders": [ORDERS[:]], "Customers": [CUSTOMERS[:]]}


class Authority:
    def authorize(self, context, action):
        admin = context.principal_ref == "admin"
        identity = CustomerIdentity("operator", "synthetic_admin") if admin else CustomerIdentity("telegram", "synthetic_user")
        return AccessGrant("demo", identity, getattr(self, "approval", None), role="admin" if admin else "customer")


class SheetsWorkflow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name)/"journal.sqlite")
        self.values = InMemoryValues(tables())
        self.backend = SheetsBackend(self.values, company_id="demo", cache_seconds=0)
        self.authority = Authority()
        self.engine = Ordering("demo", self.backend, self.authority, self.path)
        self.count = 0

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def context(self, role="customer"):
        self.count += 1
        return RequestContext("demo", "request"+str(self.count), role)

    def draft(self):
        return self.engine.create_draft_order(self.context(), [{"product_id": "tea", "quantity": 1}])

    def confirm(self, draft):
        self.authority.approval = DraftApproval(draft["order_id"], draft["version"])
        return self.engine.confirm_order(self.context(), draft["order_id"], draft["version"])

    def test_value_fake_projects_customers_orders_and_available_without_reserving_draft(self):
        draft = self.draft()
        self.assertTrue(all(item["state"] == "confirmed" for item in self.backend.sync(self.engine)))
        self.assertEqual(len(self.values.tables["Orders"]), 2)
        self.assertEqual(self.values.tables["Orders"][1][0], draft["order_id"])
        self.assertEqual(self.values.tables["Customers"][1][2], "***user")
        self.assertEqual(self.values.tables["Products"][1][7:11], [0, 0, 2, ""])
        self.confirm(draft)
        self.backend.sync(self.engine)
        self.assertEqual(self.values.tables["Products"][1][7:11], [1, 0, 1, ""])
        self.assertEqual(self.values.tables["Products"][1][5], "2")  # Admin capacity untouched.

    def test_status_is_admin_owned_and_row_found_again_by_id(self):
        first, second = self.draft(), self.draft()
        self.backend.sync(self.engine)
        self.values.tables["Orders"][1][-1] = "Shipped"
        self.values.tables["Orders"][1:] = list(reversed(self.values.tables["Orders"][1:]))
        self.confirm(first)
        self.backend.sync(self.engine)
        rows = {row[0]: row for row in self.values.tables["Orders"][1:]}
        self.assertEqual(rows[first["order_id"]][2], "confirmed")
        self.assertEqual(rows[first["order_id"]][-1], "Shipped")
        self.assertEqual(rows[second["order_id"]][2], "draft")

    def test_binding_failure_closes_new_connection(self):
        import sqlite3
        from unittest.mock import patch
        connect = sqlite3.connect
        opened = []
        def tracked(*args, **kwargs):
            connection = connect(*args, **kwargs)
            opened.append(connection)
            return connection
        with patch("zeoerp.ordering.sqlite3.connect", side_effect=tracked):
            with self.assertRaisesRegex(Refused, "WRONG_COMPANY_OR_SCHEMA"):
                from zeoerp.ports import InMemoryCatalog
                Ordering("another", InMemoryCatalog(()), self.authority, self.path)
        with self.assertRaises(sqlite3.ProgrammingError):
            opened[0].execute("SELECT 1")

    def test_sheet_backend_is_bound_to_one_company(self):
        with self.assertRaisesRegex(Refused, "WRONG_COMPANY_CATALOG"):
            Ordering("another", self.backend, self.authority)
        from zeoerp.ports import InMemoryCatalog
        other = Ordering("another", InMemoryCatalog(()), self.authority)
        try:
            before = len(self.values.calls)
            with self.assertRaisesRegex(Refused, "WRONG_COMPANY_BACKEND"):
                self.backend.sync(other)
            self.assertEqual(len(self.values.calls), before)
        finally:
            other.close()

    def test_sync_read_budget_does_not_grow_with_order_count(self):
        for _ in range(20):
            self.draft()
        self.values.calls.clear()
        results = self.backend.sync(self.engine)
        reads = [call for call in self.values.calls if call[0] == "read"]
        self.assertLessEqual(len(reads), 6)
        self.assertTrue(all(item["state"] == "confirmed" for item in results))
        self.assertEqual(len(self.values.tables["Orders"]), 21)
        self.values.calls.clear()
        self.backend.sync(self.engine)
        self.assertEqual(len([call for call in self.values.calls if call[0] == "read"]), 3)
        self.assertEqual([call for call in self.values.calls if call[0] != "read"], [])

    def test_cancellation_returning_to_old_available_is_a_new_intent(self):
        draft = self.draft()
        self.backend.sync(self.engine)
        confirmed = self.confirm(draft)
        self.backend.sync(self.engine)
        self.engine.cancel_order(self.context(), draft["order_id"], confirmed["version"])
        results = self.backend.sync(self.engine)
        self.assertTrue(all(item["state"] == "confirmed" for item in results))
        self.assertEqual(self.values.tables["Products"][1][7:11], [0, 0, 2, ""])
        keys = [row["id"] for row in self.engine.db.execute(
            "SELECT id FROM sheet_effects WHERE entity='Products:tea'")]
        self.assertEqual(len(keys), 3)
        self.assertEqual(len(set(keys)), 3)
        before = len([call for call in self.values.calls if call[0] != "read"])
        self.backend.sync(self.engine)
        self.assertEqual(before, len([call for call in self.values.calls if call[0] != "read"]))

    def test_duplicate_order_id_and_tampered_row_refuse(self):
        draft = self.draft()
        self.backend.sync(self.engine)
        self.values.tables["Orders"][1][6] = 999
        with self.assertRaisesRegex(ValuesUnavailable, "TAMPERED"):
            self.backend.sync(self.engine)
        self.values.tables["Orders"].append(copy.deepcopy(self.values.tables["Orders"][1]))
        with self.assertRaisesRegex(ValuesUnavailable, "DUPLICATE_BUSINESS_ID"):
            self.backend.sync(self.engine)

    def test_unknown_applied_append_reconciles_after_restart_without_resend(self):
        self.draft()
        self.values.write_status = "ambiguous_applied"
        self.assertTrue(any(x["state"] == "held" for x in self.backend.sync(self.engine)))
        writes = [x for x in self.values.calls if x[0] != "read"]
        self.engine.close()
        self.engine = Ordering("demo", self.backend, self.authority, self.path)
        self.values.write_status = "confirmed"
        result = self.backend.sync(self.engine)
        self.assertTrue(all(x["state"] == "confirmed" for x in result))
        self.assertEqual(writes, [x for x in self.values.calls if x[0] != "read"])
        self.assertEqual(len(self.values.tables["Orders"]), 2)

    def test_unknown_absent_write_stays_held_not_new_key_retry(self):
        self.draft()
        self.values.write_status = "ambiguous"
        self.backend.sync(self.engine)
        count = len([x for x in self.values.calls if x[0] != "read"])
        self.values.write_status = "confirmed"
        self.assertTrue(any(x["state"] == "held" for x in self.backend.sync(self.engine)))
        self.assertEqual(count, len([x for x in self.values.calls if x[0] != "read"]))

    def test_one_bad_product_does_not_close_whole_catalog_and_flags_admin(self):
        draft = self.draft()
        self.confirm(draft)
        self.values.tables["Products"][1][5] = "0"
        self.backend.invalidate()
        products = {x["product_id"]: x for x in self.engine.list_products()}
        self.assertEqual(products["tea"]["available"], 0)
        self.assertEqual(products["tea"]["exception"], "INVENTORY_BELOW_COMMITTED_STOCK")
        self.assertEqual(products["mug"]["available"], 3)
        self.backend.sync(self.engine)
        self.assertEqual(self.values.tables["Products"][1][10], "INVENTORY_BELOW_COMMITTED_STOCK")
        with self.assertRaisesRegex(Refused, "INVENTORY_BELOW_COMMITTED"):
            self.engine.check_stock([{"product_id": "tea", "quantity": 1}])

    def test_malformed_product_quarantined_not_used_with_fabricated_price(self):
        self.values.tables["Products"][1][3] = "not-a-price"
        result = self.engine.list_products()
        self.assertEqual([x["product_id"] for x in result], ["mug"])
        self.backend.sync(self.engine)
        self.assertEqual(self.values.tables["Products"][1][9:11], [0, "INVALID_PRODUCT"])

    def test_network_reads_and_writes_are_outside_sqlite_transaction(self):
        original_read = self.values.read_range
        original_update = self.values.update_range
        def read(range_):
            self.assertFalse(self.engine.db.in_transaction)
            return original_read(range_)
        def update(*args, **kwargs):
            self.assertFalse(self.engine.db.in_transaction)
            return original_update(*args, **kwargs)
        self.values.read_range = read
        self.values.update_range = update
        draft = self.draft()
        self.engine.list_products()
        self.engine.check_stock([{"product_id": "tea", "quantity": 1}])
        self.confirm(draft)
        self.backend.sync(self.engine)

    def test_admin_role_explicit_even_if_authority_port_allows_action(self):
        draft = self.draft()
        confirmed = self.confirm(draft)
        with self.assertRaisesRegex(Refused, "ADMIN_GRANT_REQUIRED"):
            self.engine.fulfill_order(self.context(), draft["order_id"], confirmed["version"])
        self.engine.fulfill_order(self.context("admin"), draft["order_id"], confirmed["version"])
        snapshot = self.engine.export_snapshot()
        self.assertEqual(len(snapshot["customers"]), 1)
        self.assertEqual(snapshot["inventory"][0]["fulfilled"], 1)


class BrokerContract(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.response = SimpleNamespace(status="confirmed", result={"range": "Products!A1:B2",
                                        "values": [["x", "y"]]}, receipt={"result_digest": "digest"})
        outer = self
        class Client:
            def invoke(self, request):
                outer.requests.append(request)
                if isinstance(outer.response, Exception):
                    raise outer.response
                return outer.response
        self.values = BrokerValues(Client(), lambda **fields: fields,
            connection_id="connection", spreadsheet_id="synthetic_sheet_00000001", expect={"connection_revision": "1", "external_identity": "sheet"})

    def test_closed_operations_payloads_and_bound_resource_only(self):
        self.assertEqual(self.values.read_range("Products!A1:B2"), [["x", "y"]])
        request = self.requests[-1]
        self.assertEqual(request["operation_id"], "sheets.read_range")
        self.assertEqual(request["arguments"], {"spreadsheet_id": "synthetic_sheet_00000001", "range": "Products!A1:B2"})
        self.assertEqual(request["expect"]["connection_revision"], "1")
        self.values.append_rows("Orders!A1:K400", [["order"]], key="original")
        self.assertEqual(self.requests[-1]["arguments"]["rows"], [["order"]])
        self.values.update_range("Products!H2:K2", [[1, 0, 1, ""]], key="inventory")
        self.assertEqual(self.requests[-1]["operation_id"], "sheets.update_range")
        self.assertEqual(self.requests[-1]["arguments"]["values"], [[1, 0, 1, ""]])

    def test_formula_prefix_is_passed_as_raw_cell_data_not_an_input_option(self):
        formula = "=SUM(1,2)"
        self.values.append_rows("Customers!A1:C100", [["synthetic-id", "demo", formula]], key="literal")
        self.assertEqual(self.requests[-1]["arguments"]["rows"][0][2], formula)
        self.assertEqual(set(self.requests[-1]["arguments"]), {"spreadsheet_id", "range", "rows"})
        memory = InMemoryValues(tables())
        memory.append_rows("Customers!A1:C100", [["synthetic-id", "demo", formula]], key="literal")
        self.assertEqual(memory.tables["Customers"][-1][2], formula)

    def test_unknown_write_never_retried_inside_adapter(self):
        self.response = TimeoutError("synthetic")
        self.assertEqual(self.values.append_rows("Orders!A1:K400", [["order"]], key="original").status, "ambiguous")
        self.assertEqual(len(self.requests), 1)

    def test_unconfirmed_or_mismatched_read_refuses(self):
        self.response.status = "failed_safe"
        with self.assertRaises(ValuesUnavailable):
            self.values.read_range("Products!A1:B2")
        self.response.status = "confirmed"
        self.response.result["range"] = "Customers!A1:B2"
        with self.assertRaisesRegex(ValuesUnavailable, "READ_RANGE_MISMATCH"):
            self.values.read_range("Products!A1:B2")

    def test_port_bounds_block_invalid_ranges_and_large_writes(self):
        with self.assertRaises(ValuesUnavailable):
            self.values.read_range("Other!A1:B2")
        with self.assertRaises(ValuesUnavailable):
            self.values.update_range("Orders!A1:K100", [[1]]*51, key="too-many")
        self.assertEqual(self.requests, [])
