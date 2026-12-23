"""Actual MCP SDK client/server roundtrip, entirely in process and synthetic."""
import asyncio
import json
import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from zeoerp.mcp_demo import build_synthetic_service
from zeoerp.ports import DraftApproval


async def run():
    service = build_synthetic_service()
    try:
        async with service.app.router.lifespan_context(service.app):
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service.app),
                headers={"Origin": "https://erp.local"}, trust_env=False) as client:
                async with streamable_http_client("http://erp.local/mcp", http_client=client,
                    terminate_on_close=False) as streams:
                    async with ClientSession(streams[0], streams[1]) as session:
                        await session.initialize()
                        tools = await session.list_tools()
                        async def call(name, args, request_id, approval=None):
                            service.bindings.issue(request_id, approval=approval)
                            client.headers["X-ZeoERP-Request-ID"] = request_id
                            result = await session.call_tool(name, args)
                            payload = result.structured_content
                            if payload["success"] is not True or payload["data"]["ok"] is not True:
                                raise RuntimeError("SYNTHETIC_WORKFLOW_REFUSED")
                            return payload["data"]
                        catalog = await call("list_products", {}, "catalog")
                        await call("check_stock", {"lines": [{"product_id": "tea", "quantity": 2}]}, "stock")
                        draft = await call("create_draft_order", {"lines": [{"product_id": "tea", "quantity": 2}]}, "draft")
                        order_id = draft["data"]["order_id"]
                        confirmed = await call("confirm_order", {"order_id": order_id, "draft_version": 1},
                                               "confirm", DraftApproval(order_id, 1))
                        available_after_confirm = service.demo.values.tables["Products"][1][9]
                        status = await call("order_status", {"order_id": order_id}, "status")
                        mine = await call("my_orders", {}, "mine")
                        canceled = await call("cancel_order", {"order_id": order_id, "expected_version": 2}, "cancel")
                        return {"mode": "synthetic-native-sdk-no-listener", "tools": [tool.name for tool in tools.tools],
                                "catalog_available": catalog["data"][0]["available"],
                                "order_id": order_id, "confirmed": confirmed["data"]["state"],
                                "available_after_confirm": available_after_confirm,
                                "status_version": status["data"]["version"], "my_order_count": len(mine["data"]),
                                "canceled": canceled["data"]["state"],
                                "available_after_cancel": service.demo.values.tables["Products"][1][9]}
    finally:
        service.demo.engine.close()


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run()), indent=2))
