"""Native MCP synthetic composition; no live authentication or service start."""
from dataclasses import dataclass

from .demo import build_demo
from .mcp_server import ERPServer
from .ordering import Refused
from .ports import AccessGrant, CustomerIdentity, RequestContext


class SyntheticBindings:
    """Fixture-only grants issued in Python, never an HTTP approval endpoint.

    A production context factory must authenticate its actual caller and approval.
    Knowing a fixture request ID is not production authorization.
    """
    def __init__(self):
        self.grants = {}

    def issue(self, request_id, *, user_id="customer", approval=None):
        grant = AccessGrant("demo", CustomerIdentity("demo", user_id), approval)
        if request_id in self.grants and self.grants[request_id] != grant:
            raise ValueError("BINDING_ALREADY_ISSUED")
        self.grants[request_id] = grant

    def __call__(self, ctx, tool_name):
        request_id = ctx.request.headers.get("X-ZeoERP-Request-ID") if ctx.request is not None else None
        if request_id not in self.grants:
            raise Refused("CONTEXT_REQUIRED")
        return RequestContext("demo", request_id, "bound:"+request_id)

    def authorize(self, context, action):
        if context.principal_ref != "bound:"+context.request_id or context.request_id not in self.grants:
            raise Refused("UNAUTHENTICATED")
        return self.grants[context.request_id]


@dataclass
class SyntheticService:
    demo: object
    bindings: SyntheticBindings
    server: ERPServer
    app: object


def build_synthetic_service(database=":memory:"):
    demo = build_demo(database)
    bindings = SyntheticBindings()
    demo.engine.authority = bindings
    server = ERPServer(demo.engine, demo.sheets, bindings)
    return SyntheticService(demo, bindings, server,
                            server.app(hosts=["erp.local"], origins=["https://erp.local"]))
