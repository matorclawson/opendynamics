"""Actual Core request/client types against pinned Broker request schemas.

The authorized transport is synthetic. No Broker or provider is contacted.
"""
import json
from pathlib import Path
import unittest

from jsonschema import Draft202012Validator
from zeo_core.integrations.hosted.client import (
    HostedConnectionClient, HostedExpectedBinding, HostedOperationRequest,
    HostedOperationResponse,
)
from zeo_core.contracts.connections import NormalizedError, NormalizedErrorCode

from zeoerp.values import BrokerValues, ValuesUnavailable


CONTRACT = json.loads((Path(__file__).parent / "fixtures/broker-sheets-c4d9410e.json").read_text())
SHEET = "synthetic_sheet_00000001"


class BrokerSDKCompatibility(unittest.TestCase):
    def setUp(self):
        outer = self
        self.calls = []
        self.response = {"status": "confirmed", "execution_id": "synthetic-read",
                         "result": {"range": "Products!A1:C1", "values": [["tea", True, None]]}}
        class AuthorizedTransport:
            def invoke(self, request):
                if not isinstance(request, HostedOperationRequest):
                    raise TypeError("Typed Core request required")
                Draft202012Validator(CONTRACT["operations"][request.operation_id]).validate(request.arguments)
                outer.calls.append(request.model_dump(mode="json", exclude_none=True))
                if isinstance(outer.response, Exception):
                    raise outer.response
                return HostedOperationResponse.model_validate(outer.response)
        self.values = BrokerValues(HostedConnectionClient(transport=AuthorizedTransport()),
            HostedOperationRequest, connection_id="synthetic-connection", spreadsheet_id=SHEET,
            expect=HostedExpectedBinding(connection_revision="1", external_identity="synthetic-account"))

    def confirmed_write(self):
        self.response = {"status": "confirmed", "execution_id": "synthetic-write",
                         "result": {"confirmation_digest": "a" * 64},
                         "receipt": {"result_digest": "a" * 64}}

    def test_actual_sdk_read_preserves_boolean_and_empty_cells(self):
        self.assertEqual(self.values.read_range("Products!A1:C1"), [["tea", True, None]])
        self.assertEqual(self.calls[0]["arguments"], {"spreadsheet_id": SHEET, "range": "Products!A1:C1"})
        self.assertEqual(self.calls[0]["expect"]["connection_revision"], "1")

    def test_explicit_spreadsheet_is_required_by_pinned_broker_schema(self):
        schema = CONTRACT["operations"]["sheets.read_range"]
        self.assertIn("spreadsheet_id", schema["required"])
        self.assertFalse(Draft202012Validator(schema).is_valid({"range": "Products!A1:C1"}))

    def test_actual_sdk_writes_keep_only_closed_raw_arguments_and_original_key(self):
        self.confirmed_write()
        result = self.values.append_rows("Orders!A1:K400", [["=literal"]], key="original")
        self.assertEqual((result.status, result.receipt), ("confirmed", "a" * 64))
        self.assertEqual(self.calls[-1]["arguments"], {"spreadsheet_id": SHEET,
                         "range": "Orders!A1:K400", "rows": [["=literal"]]})
        self.values.update_range("Products!H2:K2", [[2, 0, 10, ""]], key="inventory-original")
        self.assertEqual(self.calls[-1]["idempotency_key"], "inventory-original")
        self.assertEqual(set(self.calls[-1]["arguments"]), {"spreadsheet_id", "range", "values"})

    def test_write_cell_and_shape_limits_refuse_before_transport(self):
        for rows, range_ in (([], "Orders!A1:K400"), ([[]], "Orders!A1:K400"),
                             ([["x" * 2001]], "Orders!A1:K400"),
                             ([[1] * 21], "Orders!A1:U1")):
            with self.subTest(rows_shape=[len(row) for row in rows]):
                with self.assertRaises(ValuesUnavailable):
                    self.values.update_range(range_, rows, key="must-not-dispatch")
        self.assertEqual(self.calls, [])

    def test_single_cell_at_contract_limit_is_allowed(self):
        self.confirmed_write()
        self.values.append_rows("Customers!A1:C100", [["x" * 2000]], key="bounded")
        self.assertEqual(len(self.calls), 1)

    def test_exact_fifty_rows_and_twenty_columns_are_accepted(self):
        self.confirmed_write()
        rows = [[1] * 20 for _ in range(50)]
        self.values.update_range("Orders!A1:T50", rows, key="full-bounds")
        self.assertEqual(self.calls[0]["arguments"]["values"], rows)

    def test_exact_five_thousand_read_cells_and_smaller_quoted_extent(self):
        self.response["result"]["range"] = "'Products'!A1:C1"
        self.assertEqual(self.values.read_range("Products!A1:T250"), [["tea", True, None]])
        before = len(self.calls)
        with self.assertRaisesRegex(ValuesUnavailable, "READ_TOO_LARGE"):
            self.values.read_range("Products!A1:T251")
        self.assertEqual(len(self.calls), before)

    def test_known_broker_result_size_refusal_has_stable_error(self):
        self.response = {"status": "failed_safe", "execution_id": "synthetic-size-refusal",
                         "normalized_error": NormalizedError(code=NormalizedErrorCode.REQUEST_REFUSED,
                                                             message="sheets_result_too_large")}
        with self.assertRaisesRegex(ValuesUnavailable, "BROKER_RESULT_TOO_LARGE"):
            self.values.read_range("Products!A1:C1")
        self.assertEqual(len(self.calls), 1)

    def test_invalid_spreadsheet_refuses_before_transport(self):
        for spreadsheet in ("short", "https://example.invalid/sheet", "x" * 101):
            with self.assertRaises(ValuesUnavailable):
                BrokerValues(None, HostedOperationRequest, connection_id="connection",
                    spreadsheet_id=spreadsheet, expect={"connection_revision": "1", "external_identity": "account"})

    def test_read_result_byte_cap_is_enforced(self):
        self.response["result"] = {"range": "Products!A1:C1", "values": [["x" * (256 * 1024 + 1)]]}
        with self.assertRaises(ValuesUnavailable):
            self.values.read_range("Products!A1:C1")
        self.assertEqual(len(self.calls), 1)

    def test_ambiguous_and_failed_safe_never_trigger_automatic_retry(self):
        for status in ("ambiguous", "failed_safe", "refused"):
            self.response = {"status": status, "execution_id": "synthetic-outcome"}
            before = len(self.calls)
            self.assertEqual(self.values.update_range("Products!H2:K2", [[1, 0, 11, ""]],
                             key="one-original-" + status).status, status)
            self.assertEqual(len(self.calls), before + 1)
        self.response = TimeoutError("Synthetic lost response")
        before = len(self.calls)
        self.assertEqual(self.values.append_rows("Orders!A1:K400", [["order"]], key="unknown").status, "ambiguous")
        self.assertEqual(len(self.calls), before + 1)
