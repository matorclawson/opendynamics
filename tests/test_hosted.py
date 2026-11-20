"""Explicit hosted composition with real Core types and synthetic transport."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from zeo_core.integrations.hosted.client import (HostedConnectionClient,
    HostedExpectedBinding, HostedOperationResponse)
from zeoerp.hosted import HostedConfig, HostedPollRun, build_hosted_service, main
from zeoerp.notices import NoticeRoute
from zeoerp.ports import DraftApproval, RequestContext
from zeoerp.values import InMemoryValues
from test_notices import Authority, SyntheticNoticeAuthority, NOTICE_NOW
from test_sheets import tables


class HostedComposition(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name)/"journal.sqlite")
        self.values = InMemoryValues(tables())
        self.calls = []
        self.service = None
        self.auth = Authority()
        self.permit = SyntheticNoticeAuthority()
        self.admin = RequestContext("demo", "poll", "admin")
        self.config = HostedConfig(company_id="demo", database=self.path,
            sheets_connection_id="synthetic-sheets", spreadsheet_id="synthetic_sheet_00000001",
            notice_connection_id="synthetic-telegram",
            notice_route=NoticeRoute(channel="telegram", operation="telegram.message.send",
                recipient_field="chat_id", recipient_pattern=r"[1-9][0-9]{0,14}",
                recipient_integer=True, arguments={"text": "Order {order_id} shipped."}),
            hosts=("erp.local",), origins=("https://erp.local",))
        outer = self
        class Transport:
            def invoke(self, request):
                outer.assertIsNotNone(outer.service, "Factory must perform no network I/O")
                outer.assertFalse(outer.service.engine.db.in_transaction)
                outer.calls.append(request)
                a = request.arguments
                if request.operation_id == "sheets.read_range":
                    result = {"range": a["range"], "values": outer.values.read_range(a["range"])}
                elif request.operation_id in ("sheets.append_rows", "sheets.update_range"):
                    append = request.operation_id.endswith("append_rows")
                    method = outer.values.append_rows if append else outer.values.update_range
                    method(a["range"], a["rows" if append else "values"], key=request.idempotency_key)
                    result = {"confirmation_digest": "a"*64}
                elif request.operation_id == "telegram.message.send":
                    outer.assertEqual(request.connection_id, "synthetic-telegram")
                    result = {"confirmation_digest": "b"*64}
                else:
                    raise AssertionError("Unexpected operation")
                return HostedOperationResponse.model_validate({"status": "confirmed",
                    "execution_id": "synthetic-hosted", "result": result,
                    "receipt": {"result_digest": "b"*64}})
        self.client = HostedConnectionClient(transport=Transport())
        self.expect = HostedExpectedBinding(connection_revision="1", external_identity="synthetic-identity")

    def tearDown(self):
        if self.service is not None:
            try:
                self.service.close()
            except Exception:
                pass
        self.tmp.cleanup()

    def build(self, **changes):
        args = dict(sheets_client=self.client, sheets_expect=self.expect,
            notice_client=self.client, notice_expect=self.expect, authority=self.auth,
            context_factory=lambda ctx, name: RequestContext("demo", "bound", "customer"),
            notice_authority=self.permit)
        args.update(changes)
        service = build_hosted_service(self.config, **args)
        # Fixture permits and the order journal share one synthetic clock.
        service.engine.clock = lambda: NOTICE_NOW
        return service

    def prepare(self):
        self.service = self.build()
        e = self.service.engine
        draft = e.create_draft_order(RequestContext("demo", "draft", "customer"),
                                     [{"product_id": "tea", "quantity": 1}])
        self.auth.approval = DraftApproval(draft["order_id"], draft["version"])
        e.confirm_order(RequestContext("demo", "confirm", "customer"), draft["order_id"], draft["version"])
        self.service.sheets.sync(e)
        self.values.tables["Orders"][1][10] = "shipped"

    def test_factory_has_no_network_and_exposes_seven_tool_app(self):
        self.service = self.build()
        self.assertEqual(self.calls, [])
        self.assertEqual(len(self.service.server.schemas()), 7)
        self.assertIsNotNone(self.service.app)

    def test_one_composed_poll_dispatches_and_reads_back_fulfillment_once(self):
        self.prepare()
        result = self.service.poll_once(self.admin)
        self.assertTrue(all(row["state"] == "confirmed" for rows in result.values() for row in rows))
        self.service.poll_once(self.admin)
        sends = [r for r in self.calls if r.operation_id == "telegram.message.send"]
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0].arguments["chat_id"], 15550000001)
        self.assertEqual(self.values.tables["Orders"][1][2], "fulfilled")
        self.assertEqual(self.values.tables["Products"][1][7:10], [0, 1, 1])

    def test_missing_verifiers_and_bindings_refuse_before_database_creation(self):
        for changes in ({"notice_authority": None}, {"context_factory": None},
                        {"authority": None}, {"sheets_expect": None}, {"notice_expect": None}):
            with self.subTest(changes=list(changes)), self.assertRaises(ValueError):
                self.build(**changes)
            self.assertFalse(Path(self.path).exists())
        self.assertEqual(self.calls, [])

    def test_cli_uses_explicit_factory_masks_payload_and_closes_service(self):
        self.prepare()
        out = io.StringIO()
        class OwnerModule:
            @staticmethod
            def create_run():
                return HostedPollRun(self.service, self.admin)
        with patch("zeoerp.hosted.importlib.import_module", return_value=OwnerModule):
            with redirect_stdout(out):
                result = main(["--factory", "approved_owner:create_run"])
        self.assertEqual(result, 0)
        data = json.loads(out.getvalue())
        self.assertEqual((data["state"], data["notice_count"]), ("confirmed", 1))
        self.assertNotIn("15550000001", out.getvalue())
        with self.assertRaises(Exception):
            self.service.engine.db.execute("SELECT 1")

    def test_bad_hosts_and_origins_refuse(self):
        for update in ({"hosts": ()}, {"hosts": ("*",)}, {"origins": ()},
                       {"origins": ("",)}, {"origins": ("https://*.local",)}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                HostedConfig.model_validate({**self.config.model_dump(), **update})
        self.assertFalse(Path(self.path).exists())

    def test_invalid_factory_returns_held_without_import_or_database(self):
        out = io.StringIO()
        with patch("zeoerp.hosted.importlib.import_module") as imported, redirect_stdout(out):
            result = main(["--factory", "not-valid:create_run"])
        self.assertEqual(result, 2)
        imported.assert_not_called()
        self.assertEqual(json.loads(out.getvalue())["reason"], "HOSTED_POLL_UNAVAILABLE")
        self.assertFalse(Path(self.path).exists())

    def test_wrong_factory_return_type_returns_held(self):
        out = io.StringIO()
        class OwnerModule:
            @staticmethod
            def create_run():
                return "not-a-hosted-run"
        with patch("zeoerp.hosted.importlib.import_module", return_value=OwnerModule), redirect_stdout(out):
            result = main(["--factory", "approved_owner:create_run"])
        self.assertEqual(result, 2)
        self.assertEqual(self.calls, [])
        self.assertFalse(Path(self.path).exists())

    def test_projection_failure_preserves_confirmed_notice_and_cli_exits_held(self):
        self.prepare()
        out = io.StringIO()
        class OwnerModule:
            @staticmethod
            def create_run():
                return HostedPollRun(self.service, self.admin)
        with patch("zeoerp.hosted.importlib.import_module", return_value=OwnerModule), \
                patch.object(self.service.sheets, "sync", side_effect=RuntimeError("synthetic-readback")), \
                redirect_stdout(out):
            result = main(["--factory", "approved_owner:create_run"])
        data = json.loads(out.getvalue())
        self.assertEqual(result, 2)
        self.assertEqual(data["notice_states"], ["confirmed"])
        self.assertEqual(data["projection_states"], ["held"])
        self.assertEqual(len([r for r in self.calls if r.operation_id == "telegram.message.send"]), 1)
        self.assertNotIn("15550000001", out.getvalue())

    def test_cli_never_invents_a_default_composition(self):
        with self.assertRaises(SystemExit):
            main([])
        self.assertEqual(self.calls, [])
        self.assertFalse(Path(self.path).exists())


if __name__ == "__main__":
    unittest.main()
