"""Core OperationRegistry + Core MCP adapter, with public SDK middleware.

Factory only: no server process, socket, credentials, or channel is started.
"""
import asyncio
from contextvars import ContextVar
import inspect
import json

from mcp_types import CallToolResult, ListToolsResult, TextContent, Tool, ToolAnnotations
from pydantic import ValidationError
from starlette.responses import JSONResponse
from mcp.server.transport_security import TransportSecuritySettings
from zeo_core.adapters.mcp.server import create_server
from zeo_core.core.registry import OperationRegistry

from .mcp_models import INPUTS, OUTPUTS, Refusal, Error
from .ordering import Refused, _digest
from .ports import RequestContext

_CURRENT = ContextVar("erp_verified_request", default=None)
MUTATIONS = frozenset({"create_draft_order", "confirm_order", "cancel_order"})
SAFE_CODES = frozenset({
    "INVALID_CONTEXT", "INVALID_AUTHORITY_GRANT", "UNAUTHENTICATED", "FORBIDDEN",
    "INVALID_LINES", "DUPLICATE_PRODUCT", "PRODUCT_UNAVAILABLE", "INVALID_CATALOG",
    "INVENTORY_BELOW_COMMITTED_STOCK", "NOT_FOUND", "CONFLICTING_REPLAY",
    "MIXED_CURRENCY_ORDER", "STALE_DRAFT", "EXPLICIT_APPROVAL_REQUIRED",
    "DRAFT_EXPIRED", "REQUOTE_REQUIRED", "INSUFFICIENT_STOCK", "INVALID_TRANSITION",
    "ADMIN_GRANT_REQUIRED", "CONTEXT_REQUIRED", "INVALID_ARGUMENTS",
    "UNKNOWN_TOOL", "OPERATION_UNAVAILABLE",
})


def refusal(code):
    if code not in SAFE_CODES:
        code = "OPERATION_UNAVAILABLE"
    return {"success": True, "data": Refusal(error=Error(code=code)).model_dump(mode="json")}


def tool_result(payload):
    return CallToolResult(content=[TextContent(type="text", text=json.dumps(payload, separators=(",", ":")))],
                          structured_content=payload, is_error=False)


class StrictHTTPBoundary:
    """Exact fixed Host/Origin, JSON POST only; no public authority from headers."""
    def __init__(self, app, *, hosts, origins, allow_missing_origin=False):
        self.app, self.hosts, self.origins = app, frozenset(hosts), frozenset(origins)
        self.allow_missing_origin = allow_missing_origin

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            raw_headers = scope.get("headers", [])
            if sum(name.lower() == b"origin" for name, _ in raw_headers) > 1:
                return await JSONResponse({"error": "transport_refused"}, status_code=403)(scope, receive, send)
            headers = dict(raw_headers)
            host = headers.get(b"host", b"").decode("latin1")
            origin = headers.get(b"origin")
            allowed_origin = (self.allow_missing_origin if origin is None else
                              origin.decode("latin1") in self.origins)
            if host not in self.hosts or not allowed_origin:
                return await JSONResponse({"error": "transport_refused"}, status_code=403)(scope, receive, send)
            if scope["method"] != "POST":
                return await JSONResponse({"error": "method_refused"}, status_code=405)(scope, receive, send)
        await self.app(scope, receive, send)


class ERPServer:
    def __init__(self, engine, sheets, context_factory):
        if not callable(context_factory):
            raise ValueError("CONTEXT_FACTORY_REQUIRED")
        self.engine, self.sheets, self.context_factory = engine, sheets, context_factory
        registry = OperationRegistry()
        for name, request_model in INPUTS.items():
            registry.register(name, self._operation(name), request_model, description=name.replace("_", " "))
        self.server = create_server(registry, name="zeoerp", version="0.1.0")
        self.server.middleware.append(self._boundary)

    def schemas(self):
        return {name: {"inputSchema": model.model_json_schema(),
                       "outputSchema": OUTPUTS[name].model_json_schema()} for name, model in INPUTS.items()}

    def _operation(self, name):
        async def invoke(request):
            context = _CURRENT.get()
            if context is None:
                return refusal("CONTEXT_REQUIRED")["data"]
            try:
                # Authenticate even public catalog calls at this MCP boundary.
                await asyncio.to_thread(self.engine._grant, context, name)
                arguments = request.model_dump(mode="json")
                method = getattr(self.engine, name)
                if name in ("list_products", "check_stock"):
                    result = await asyncio.to_thread(method, **arguments)
                else:
                    result = await asyncio.to_thread(method, context, **arguments)
                projection = "not_requested"
                if name in MUTATIONS:
                    try:
                        statuses = await asyncio.to_thread(self.sheets.sync, self.engine)
                        relevant = self._relevant_statuses(result, statuses)
                        projection = "confirmed" if relevant and all(s["state"] == "confirmed" for s in relevant) else "pending"
                    except Exception:
                        # The domain commit is durable; do not manufacture rollback.
                        projection = "pending"
                elif name == "order_status":
                    projection = await asyncio.to_thread(self._projection_state, result)
                return {"ok": True, "state": "pending" if projection == "pending" else "completed",
                        "data": result, "projection": projection,
                        "operation_id": result.get("operation_id") if isinstance(result, dict) else None}
            except Refused as exc:
                return refusal(str(exc))["data"]
            except Exception:
                return refusal("OPERATION_UNAVAILABLE")["data"]
        return invoke

    @staticmethod
    def _relevant_statuses(order, statuses):
        entities = {"Orders:"+order["order_id"], "Customers:"+order["customer_id"]}
        entities.update("Products:"+line["product_id"] for line in order["lines"])
        return [item for item in statuses if item["entity"] in entities]

    def _projection_state(self, order):
        # Status is evidence for the complete related business projection, not
        # merely the Orders row. A caller may reconcile a hold from this answer.
        try:
            snapshot = self.engine.export_snapshot()
            customer = next(c for c in snapshot["customers"] if c["customer_id"] == order["customer_id"])
            expected = {"Customers:" + customer["customer_id"]:
                        [[customer["customer_id"], customer["channel"], customer["user_display"]]]}
            products = {line["product_id"] for line in order["lines"]}
            stock = {item["product_id"]: item for item in snapshot["inventory"]}
            for product in products:
                item = stock[product]
                expected["Products:" + product] = [[item["reserved"], item["fulfilled"],
                                                   item["available"], item["exception"] or ""]]
            entity = "Orders:" + order["order_id"]
            with self.engine._transaction():
                present = self.engine.db.execute(
                    "SELECT name FROM sqlite_master WHERE name='sheet_effects'").fetchone()
                if not present:
                    return "pending"
                for name in (*expected, entity):
                    rows = self.engine.db.execute(
                        "SELECT state,payload FROM sheet_effects WHERE entity=? ORDER BY rowid", (name,)).fetchall()
                    if not rows or any(row["state"] != "confirmed" for row in rows):
                        return "pending"
                    latest = json.loads(rows[-1]["payload"])
                    if name == entity:
                        if latest[0][9] != _digest(order):
                            return "pending"
                    elif latest != expected[name]:
                        return "pending"
            return "confirmed"
        except Exception:
            return "pending"

    async def _boundary(self, ctx, call_next):
        if ctx.method == "tools/list":
            await call_next(ctx)
            return ListToolsResult(tools=[Tool(name=name, description=name.replace("_", " "),
                input_schema=model.model_json_schema(), output_schema=OUTPUTS[name].model_json_schema(),
                annotations=ToolAnnotations(read_only_hint=name not in MUTATIONS,
                                            idempotent_hint=name not in MUTATIONS, destructive_hint=name in MUTATIONS,
                                            open_world_hint=False))
                for name, model in INPUTS.items()])
        if ctx.method != "tools/call":
            return await call_next(ctx)
        params = ctx.params or {}
        name = params.get("name")
        if name not in INPUTS:
            return tool_result(refusal("UNKNOWN_TOOL"))
        try:
            arguments = params.get("arguments", {})
            INPUTS[name].model_validate(arguments, strict=True)
        except (ValidationError, TypeError, ValueError):
            return tool_result(refusal("INVALID_ARGUMENTS"))
        try:
            context = self.context_factory(ctx, name)
            if inspect.isawaitable(context):
                context = await context
            if not isinstance(context, RequestContext):
                raise Refused("CONTEXT_REQUIRED")
        except Exception:
            return tool_result(refusal("CONTEXT_REQUIRED"))
        token = _CURRENT.set(context)
        try:
            result = await call_next(ctx)
            # The SDK middleware contract returns serialized wire dictionaries.
            if isinstance(result, dict):
                result = CallToolResult.model_validate(result)
            payload = result.structured_content
            # Core's adapter returns its JSON envelope as a text block when the
            # SDK cannot infer a structured output type from the dynamic fn.
            # Convert at the public middleware boundary, then validate our exact
            # advertised output schema; never forward Core's raw error details.
            if payload is None and len(result.content) == 1 and isinstance(result.content[0], TextContent):
                payload = json.loads(result.content[0].text)
            validated = OUTPUTS[name].model_validate(payload, strict=True)
            return tool_result(validated.model_dump(mode="json"))
        except Exception:
            return tool_result(refusal("OPERATION_UNAVAILABLE"))
        finally:
            _CURRENT.reset(token)

    def app(self, *, hosts, origins, allow_missing_origin=False):
        if (type(allow_missing_origin) is not bool or not hosts or not origins or
                any(not item or "*" in item for item in (*hosts, *origins))):
            raise ValueError("EXACT_HOST_ORIGIN_REQUIRED")
        app = self.server.streamable_http_app(json_response=True, stateless_http=True,
            max_request_body_size=16384,
            transport_security=TransportSecuritySettings(allowed_hosts=list(hosts), allowed_origins=list(origins)))
        app.add_middleware(StrictHTTPBoundary, hosts=hosts, origins=origins,
                           allow_missing_origin=allow_missing_origin)
        return app
