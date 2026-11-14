# Commerce MCP v1 (step 3)

ERPServer(engine, sheets, context_factory) in zeoerp.mcp_server registers a
private Core OperationRegistry and reuses zeocore's MCP adapter. The public SDK
middleware publishes and enforces the closed input/output schemas in
contracts/commerce-mcp-v1.json. It converts the Core adapter's JSON text
envelope to validated structuredContent. No Core or SDK source is patched.

Exactly seven tools: list_products, check_stock, create_draft_order,
confirm_order, order_status, cancel_order, my_orders. Fulfillment remains an
admin domain operation, not a model tool. All input objects reject extra
fields and coercion; money remains integer minor units. Stored terminal state
is the existing identifier 'cancelled'; English prose uses canceled.

## Caller and approval contract

The composition supplies context_factory(sdk_request_context, tool_name),
returning (or awaiting) RequestContext(company_id, request_id, principal_ref).
The injected AuthorityPort independently authorizes that context/action and
returns channel-neutral identity and any exact DraftApproval. Model arguments
cannot provide caller, company, role, or approval. Context correlation strings
and HTTP headers are not authentication.

The production factory must authenticate its actual paired caller and verify
approval through the owning channel/custody boundary. This PR defines that
injection seam, not a deployed production authenticator. DraftApproval must
refer to the exact order/version. Nothing derives approval from merely calling
confirm_order.

build_synthetic_service() in zeoerp.mcp_demo supplies an actual fake composition
and native ASGI app. Its bindings.issue(request_id, user_id="customer",
approval=None) is a Python fixture API, not an HTTP endpoint or model tool.
It issues immutable synthetic request grants; X-ZeoERP-Request-ID selects
those preissued bindings. A missing/unissued binding refuses. This is not
production authentication or consent.

## Wire results and uncertainty

Core's outer success=true reports an adapter envelope; the business result is
inside data. Inspect data.ok and data.state and data.projection, not just
success or MCP isError. Refusals have ok=false/state=refused and a sanitized
error with no IDs, revisions, provider text, or rejected input values.

Successful reads complete with projection=not_requested, except order_status
also reports whether that exact current version is projected. Mutations that
commit in the domain but fail or hold their projection return state=pending,
projection=pending and the original operation_id and record. There is no
fictional rollback. A prior confirmed draft projection never proves a newer
confirmation/cancellation reached Sheets. my_orders is a scoped record read,
not a claim of external delivery.

Native requests with the same business request_id retain the domain replay
identity; changed payload refuses. Mutating tools do not advertise generic
idempotent hints because a new business request is a new intent. No response advertises a new mutation key
as a way around an unknown outcome. Read order_status for the current record;
the named ERP maintainer owns projection triage (DEMO-RUNBOOK.md). No eighth
operation_status or recovery tool is exposed.

## Transport and reproduction

server.app(hosts=[...], origins=[...]) builds a stateless JSON StreamableHTTP
ASGI application. Hosts and Origins are exact allowlists with no wildcard.
The HTTP boundary requires POST and the pinned Origin by default, rejects other methods,
and bounds request bodies to16KiB. This factory starts no socket or process.
Live inherited-FD/UID/ACL/control-unit proof remains Runtime's install path.

make setup creates Python3.12.13 .venv and installs the already-approved
45-package requirements.lock with hashes and binary wheels. make verify runs
domain, backend and actual native MCP ClientSession/ASGI/Core-adapter tests;
no provider calls or listening service occur. python-dotenv is transitive in
the approved lock, but no .env may be loaded; the fresh-process import guard
runs over all ERP modules and actual Core/SDK imports.

PYTHONPATH=src .venv/bin/python -B examples/mcp_demo.py runs all seven tools,
draft/approval/confirmation/read/cancellation, and shows available12→10→12.
Native client/transport/session lifespan is entered and closed in the same
async task. Consumer SDK1.28/Mantle qualification is still Rasa's own step;
this producer gate uses actual MCP2.3.0 and Core0.53.5.

No MCP host deployment, authenticated live Broker/Google call, model route,
Telegram/WhatsApp session, or real customer acceptance is claimed here.

An authenticated server composition may explicitly set allow_missing_origin=True.
Only an absent header is then accepted; empty or unlisted present Origin values
still refuse, as do wrong Hosts. The default is False. This switch supplies no
caller authority and does not replace the authenticated context factory.

Dependency admission: operator decision relayed in Architect primary
msg-architect-arch-zeoerp-lock-b-approved-20261114 approves only lock B,
SHA256 bc8b485512ac65812b245056716fb9b688e242ae8c2b5a60353fe0af5ac3bebe.
It contains 45 packages with nine older third-party pins. The former A lock
e1faf1d3 is not approved. Install and qualify B in a fresh environment; do not
reuse A's test receipt as proof for B. Source gates still do not grant live
provider, credential or host deployment authority.

Duplicate Origin headers are always refused with HTTP403, including identical
values and either ordering of allowed/unlisted values. They are never collapsed
into an implicit selection. Native SDK tests exercise absent Origin through the
full opted-in app and its SDK TransportSecuritySettings, plus duplicate refusal.

order_status confirms projection only when the exact current Orders version,
its customer row, and each referenced product inventory payload have matching
confirmed journal evidence. A projected Orders row alone cannot release a
caller hold while inventory or customer projection is unresolved. Missing or
stale related evidence remains pending; this read never resends a write.

Liveness limit: product evidence is compared with current global stock across
all orders. A different order changing a shared product can therefore keep
this order status pending until the next successful sync confirms the current
inventory payload. This conservative pending state does not mean this order
was rolled back or authorize another mutation; the reconciler owns the next sync.
