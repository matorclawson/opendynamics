"""Actual SDK -> producer verifier -> ERP with synthetic resolver/Sheets only."""
from contextlib import asynccontextmanager
import json
import unittest

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from zeoerp.mcp_demo import build_synthetic_service
from zeoerp.producer_authority import ProducerAuthority
from test_producer_authority import ResolverFixture, claim, approval, NOW, MAP


class ProducerNativeMCP(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def native(self):
        self.service = build_synthetic_service()
        self.resolver = ResolverFixture()
        self.authority = ProducerAuthority(company_id="demo", run_id="synthetic-run", fixture_map_sha256=MAP,
            not_after_epoch=NOW+120, resolver=self.resolver, clock=lambda: NOW)
        self.service.demo.engine.authority = self.authority
        self.service.demo.engine.clock = lambda: NOW
        self.service.server.context_factory = self.authority
        try:
            async with self.service.app.router.lifespan_context(self.service.app):
                async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.service.app),
                    base_url="http://erp.local", headers={"Origin": "https://erp.local"}, trust_env=False) as self.http:
                    async with streamable_http_client("http://erp.local/mcp", http_client=self.http,
                                                     terminate_on_close=False) as streams:
                        async with ClientSession(streams[0], streams[1]) as self.session:
                            await self.session.initialize()
                            yield
        finally:
            self.service.demo.engine.close()

    async def call(self, tool, arguments, request_id, *, approval_record=None, claim_arguments=None):
        selector = "synthetic-" + str(len(self.resolver.rows))
        self.resolver.rows[selector] = claim(tool, arguments if claim_arguments is None else claim_arguments,
            selector=selector, request_id=request_id, approval=approval_record)
        self.http.headers["X-ZeoERP-Request-ID"] = selector
        result = await self.session.call_tool(tool, arguments)
        self.assertFalse(result.is_error)
        return result.structured_content["data"]

    async def test_wire_argument_tampering_refuses_before_any_domain_write(self):
        async with self.native():
            result = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 2}]},
                "original", claim_arguments={"lines": [{"product_id": "tea", "quantity": 1}]})
            self.assertFalse(result["ok"])
            self.assertEqual(result["error"]["code"], "CONTEXT_REQUIRED")
            self.assertEqual(self.service.demo.engine.db.execute("SELECT count(*) FROM core_orders").fetchone()[0], 0)

    async def test_native_draft_exact_confirmation_and_business_replay(self):
        async with self.native():
            draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 2}]}, "draft")
            self.assertTrue(draft["ok"])
            order = draft["data"]
            args = {"order_id": order["order_id"], "draft_version": order["version"]}
            proof = approval(order_id=order["order_id"], draft_version=order["version"])
            first = await self.call("confirm_order", args, "confirm", approval_record=proof)
            replay = await self.call("confirm_order", args, "confirm", approval_record=proof)
            self.assertEqual(first, replay)
            self.assertEqual(first["data"]["state"], "confirmed")
            self.assertEqual(self.service.demo.values.tables["Products"][1][7:11], [2, 0, 10, ""])
            self.assertEqual(self.service.demo.engine.db.execute("SELECT count(*) FROM core_operations").fetchone()[0], 2)

    async def test_wrong_approval_or_expired_claim_refuses_without_confirmation(self):
        async with self.native():
            draft = await self.call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 1}]}, "draft")
            order = draft["data"]
            args = {"order_id": order["order_id"], "draft_version": order["version"]}
            refused = await self.call("confirm_order", args, "confirm",
                approval_record=approval(order_id="other"))
            self.assertFalse(refused["ok"])
            selector = "synthetic-expired"
            self.resolver.rows[selector] = claim("confirm_order", args, selector=selector, request_id="confirm",
                approval=approval(order_id=order["order_id"]), grant_expires_at_epoch=NOW)
            self.http.headers["X-ZeoERP-Request-ID"] = selector
            result = await self.session.call_tool("confirm_order", args)
            self.assertFalse(result.structured_content["data"]["ok"])
            self.assertEqual(self.service.demo.engine.db.execute("SELECT state FROM core_orders").fetchone()[0], "draft")
            self.assertEqual(self.service.demo.engine.db.execute("SELECT count(*) FROM core_operations").fetchone()[0], 1)
            self.assertNotIn(selector, json.dumps(result.structured_content))


if __name__ == "__main__":
    unittest.main()
