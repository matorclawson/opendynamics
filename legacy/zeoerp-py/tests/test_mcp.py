"""Actual SDK ClientSession -> Streamable HTTP ASGI -> Core adapter -> ERP fake."""
from contextlib import asynccontextmanager
import json
import unittest

import httpx2
from jsonschema import Draft202012Validator
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from zeoerp.mcp_demo import build_synthetic_service
from zeoerp.ports import DraftApproval


def native_fixture(method):
    async def run(self):
        async with self.native():
            await method(self)
    return run


class NativeMCP(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def native(self):
        self.service = build_synthetic_service()
        try:
            async with self.service.app.router.lifespan_context(self.service.app):
                async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.service.app),
                    base_url="http://erp.local", headers={"Origin": "https://erp.local"}, trust_env=False) as self.http:
                    async with streamable_http_client("http://erp.local/mcp",
                        http_client=self.http, terminate_on_close=False) as streams:
                        async with ClientSession(streams[0], streams[1]) as self.session:
                            await self.session.initialize()
                            listed = await self.session.list_tools()
                            self.tools = {tool.name: tool for tool in listed.tools}
                            yield
        finally:
            self.service.demo.engine.close()

    async def call(self, tool, arguments, request_id, *, user_id="customer", approval=None):
        self.service.bindings.issue(request_id, user_id=user_id, approval=approval)
        self.http.headers["X-ZeoERP-Request-ID"] = request_id
        result = await self.session.call_tool(tool, arguments)
        self.assertFalse(result.is_error)
        payload = result.structured_content
        Draft202012Validator(self.tools[tool].output_schema).validate(payload)
        return payload["data"]

    @native_fixture
    async def test_native_seven_tools_complete_fake_workflow_and_schema_validation(self):
        self.assertEqual(set(self.tools), {"list_products", "check_stock", "create_draft_order",
            "confirm_order", "order_status", "cancel_order", "my_orders"})
        from pathlib import Path
        frozen = json.loads((Path(__file__).resolve().parents[1] / "contracts/commerce-mcp-v1.json").read_text())
        for tool in self.tools.values():
            self.assertEqual(frozen["tools"][tool.name]["inputSchema"], tool.input_schema)
            self.assertEqual(frozen["tools"][tool.name]["outputSchema"], tool.output_schema)
            Draft202012Validator.check_schema(tool.input_schema)
            Draft202012Validator.check_schema(tool.output_schema)
            self.assertFalse(tool.input_schema["additionalProperties"])
        catalog = await self.call("list_products", {}, "catalog")
        self.assertEqual(catalog["data"][0]["available"], 12)
        stock = await self.call("check_stock", {"lines": [{"product_id": "tea", "quantity": 2}]}, "stock")
        self.assertTrue(stock["data"][0]["sufficient"])
        draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 2}]}, "draft")
        self.assertEqual(draft["state"], "completed")
        order = draft["data"]
        refused = await self.call("confirm_order", {"order_id": order["order_id"], "draft_version": 1}, "not-approved")
        self.assertEqual(refused["error"]["code"], "EXPLICIT_APPROVAL_REQUIRED")
        confirmed = await self.call("confirm_order", {"order_id": order["order_id"], "draft_version": 1},
            "confirm", approval=DraftApproval(order["order_id"], 1))
        self.assertEqual(confirmed["data"]["state"], "confirmed")
        self.assertEqual(self.service.demo.values.tables["Products"][1][7:11], [2, 0, 10, ""])
        status = await self.call("order_status", {"order_id": order["order_id"]}, "status")
        self.assertEqual(status["data"]["version"], 2)
        mine = await self.call("my_orders", {}, "mine")
        self.assertEqual(len(mine["data"]), 1)
        canceled = await self.call("cancel_order", {"order_id": order["order_id"], "expected_version": 2}, "cancel")
        self.assertEqual(canceled["data"]["state"], "cancelled")
        self.assertEqual(self.service.demo.values.tables["Products"][1][9], 12)

    @native_fixture
    async def test_model_arguments_cannot_supply_context_or_leak_validation_input(self):
        marker = "SYNTHETIC_PRIVATE_MARKER"
        bad = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": True}],
                            "principal_ref": marker}, "invalid")
        self.assertEqual(bad["error"]["code"], "INVALID_ARGUMENTS")
        self.assertNotIn(marker, json.dumps(bad))
        self.assertEqual(self.service.demo.engine.db.execute("SELECT count(*) FROM core_orders").fetchone()[0], 0)

    @native_fixture
    async def test_other_customer_reads_and_cancels_are_refused_without_order_leak(self):
        draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 1}]}, "draft")
        order_id = draft["data"]["order_id"]
        for name, args in (("order_status", {"order_id": order_id}),
                           ("cancel_order", {"order_id": order_id, "expected_version": 1})):
            result = await self.call(name, args, "other-"+name, user_id="other")
            self.assertEqual(result["error"]["code"], "NOT_FOUND")
            self.assertNotIn(order_id, json.dumps(result))

    @native_fixture
    async def test_unknown_projection_stays_pending_and_retry_does_not_append(self):
        self.service.demo.values.write_status = "ambiguous"
        result = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 1}]}, "draft")
        self.assertEqual((result["state"], result["projection"]), ("pending", "pending"))
        writes = [call for call in self.service.demo.values.calls if call[0] != "read"]
        replay = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 1}]}, "draft")
        self.assertEqual(result["operation_id"], replay["operation_id"])
        self.assertEqual(writes, [call for call in self.service.demo.values.calls if call[0] != "read"])
        self.assertEqual(self.service.demo.engine.db.execute("SELECT count(*) FROM core_orders").fetchone()[0], 1)

    @native_fixture
    async def test_status_does_not_confuse_old_projection_with_current_version(self):
        draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 1}]}, "draft")
        order_id = draft["data"]["order_id"]
        self.service.demo.values.tables["Orders"][0][0] = "wrong-header"
        confirmed = await self.call("confirm_order", {"order_id": order_id, "draft_version": 1},
            "confirm", approval=DraftApproval(order_id, 1))
        self.assertEqual(confirmed["state"], "pending")
        status = await self.call("order_status", {"order_id": order_id}, "status")
        self.assertEqual((status["data"]["version"], status["state"], status["projection"]),
                         (2, "pending", "pending"))

    @native_fixture
    async def test_status_keeps_hold_when_order_projected_but_inventory_is_unknown(self):
        from zeoerp.values import WriteResult
        draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 2}]}, "draft")
        order_id = draft["data"]["order_id"]
        original = self.service.demo.values.update_range
        def interrupted(range_, rows, *, key):
            if range_.startswith("Products!"):
                return WriteResult("ambiguous")
            return original(range_, rows, key=key)
        self.service.demo.values.update_range = interrupted
        result = await self.call("confirm_order", {"order_id": order_id, "draft_version": 1},
            "confirm", approval=DraftApproval(order_id, 1))
        self.assertEqual(result["projection"], "pending")
        self.assertEqual(self.service.demo.values.tables["Orders"][1][2], "confirmed")
        status = await self.call("order_status", {"order_id": order_id}, "status")
        self.assertEqual((status["state"], status["projection"]), ("pending", "pending"))

    @native_fixture
    async def test_missing_binding_host_and_origin_fail_closed(self):
        self.http.headers.pop("X-ZeoERP-Request-ID", None)
        result = await self.session.call_tool("my_orders", {})
        self.assertEqual(result.structured_content["data"]["error"]["code"], "CONTEXT_REQUIRED")
        response = await self.http.post("/mcp", headers={"Host": "other.local"}, json={})
        self.assertEqual(response.status_code, 403)
        response = await self.http.post("/mcp", headers={"Origin": "https://other.local"}, json={})
        self.assertEqual(response.status_code, 403)
        response = await self.http.get("/mcp")
        self.assertEqual(response.status_code, 405)


class OriginConfiguration(unittest.IsolatedAsyncioTestCase):
    async def test_absent_origin_requires_explicit_opt_in_and_never_allows_bad_present_origin(self):
        from zeoerp.mcp_server import StrictHTTPBoundary
        async def accepted(scope, receive, send):
            from starlette.responses import Response
            await Response(status_code=204)(scope, receive, send)
        for allow_missing in (False, True):
            app = StrictHTTPBoundary(accepted, hosts=["erp.local"],
                origins=["https://erp.local"], allow_missing_origin=allow_missing)
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app),
                    base_url="http://erp.local", trust_env=False) as client:
                self.assertEqual((await client.post("/mcp")).status_code,
                                 204 if allow_missing else 403)
                for origin in ("", "https://evil.local"):
                    self.assertEqual((await client.post("/mcp", headers={"Origin": origin})).status_code, 403)
                self.assertEqual((await client.post("/mcp", headers={"Origin": "https://erp.local"})).status_code, 204)
                self.assertEqual((await client.post("/mcp", headers={"Host": "evil.local"})).status_code, 403)

    async def test_factory_rejects_empty_origin_allowlist_entries(self):
        service = build_synthetic_service()
        try:
            with self.assertRaises(ValueError):
                service.server.app(hosts=["erp.local"], origins=[""])
            with self.assertRaises(ValueError):
                service.server.app(hosts=["erp.local"], origins=["https://erp.local"], allow_missing_origin=1)
        finally:
            service.demo.engine.close()


class MissingOriginSDK(unittest.IsolatedAsyncioTestCase):
    async def test_actual_sdk_app_missing_origin_opt_in_and_duplicate_refusal(self):
        service = build_synthetic_service()
        app = service.server.app(hosts=["erp.local"], origins=["https://erp.local"],
                                 allow_missing_origin=True)
        try:
            async with app.router.lifespan_context(app):
                async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app),
                        base_url="http://erp.local", trust_env=False) as http:
                    for origins in (("https://erp.local", "https://evil.local"),
                                    ("https://evil.local", "https://erp.local"),
                                    ("https://erp.local", "https://erp.local")):
                        response = await http.post("/mcp", headers=[("Origin", value) for value in origins], json={})
                        self.assertEqual(response.status_code, 403)
                    async with streamable_http_client("http://erp.local/mcp", http_client=http,
                                                       terminate_on_close=False) as streams:
                        async with ClientSession(streams[0], streams[1]) as session:
                            await session.initialize()
                            self.assertEqual(len((await session.list_tools()).tools), 7)
                            service.bindings.issue("no-origin-read")
                            http.headers["X-ZeoERP-Request-ID"] = "no-origin-read"
                            result = await session.call_tool("list_products", {})
                            self.assertTrue(result.structured_content["data"]["ok"])
                            self.assertNotIn("Origin", http.headers)
        finally:
            service.demo.engine.close()
