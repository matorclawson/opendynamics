# ZEOERP

Channel-neutral ERP logic for products, inventory, customers, and orders.
A customer is identified by company, channel, and user ID. WhatsApp, Telegram,
CLI, or another channel can use the same domain through an authenticated
authority adapter; no channel or Rasa package is imported here.

This first increment supplies a catalog port and in-memory catalog, a durable
company-bound SQLite journal, customer-scoped orders, and atomic stock
transitions. Drafts reserve nothing. Explicit approval of the current draft
reserves stock; fulfillment consumes it, and cancellation releases it. Money
uses integer minor units and explicit currencies. Separate currencies cannot
be combined into one order.

The calling adapter implements AuthorityPort: it verifies identity, action
permission, and explicit approval before returning a grant. A RequestContext
or actor string alone is not authentication. The included test authority is
synthetic and must not be exposed as a production authentication mechanism.

The Sheets backend provides a plain value port, fake, and custody-Broker
adapter. The seven-tool MCP server now reuses the real Core registry/adapter
and official SDK, with closed schemas and an injected verified-context factory.
See docs/MCP-CONTRACT.md and docs/DEMO-RUNBOOK.md.

make setup installs the approved hash lock into Python3.12.13 .venv.
make verify includes actual in-process SDK client/server roundtrips.
PYTHONPATH=src .venv/bin/python -B examples/mcp_demo.py demonstrates all seven
tools with the in-memory ERP/Sheets composition and explicit synthetic approval.
The hosted composition includes the admin Status poller and channel-neutral
shipping notices, exercised with synthetic transport in the component suite.
It requires an independently authenticated admin context, an approved notice
authority and explicit channel bindings. Live authentication, provider and
host admission, and real customer acceptance remain separate qualification.

Run the full synthetic suite with make verify on the authorized execution
route. Tests never call providers. The old unaccepted WhatsApp-specific
journal format is refused instead of silently reinterpreted; a real migration
needs its own accepted data contract. The preserved itam-ordering-v1 branch
retains that prototype and its original commits.

## Receipt library integration

The preserved receipt-evidence library from receipt-workflow-complete-v1 at
73f2f3ee79284ba60855ca2f7b3cda4dfb76ce0f is added alongside commerce, with its
existing import paths. Receipt originals, versioned review/catalogue decisions,
frozen inventories and pending publication requests are distinct records.
Receipt persistence uses PostgreSQL 17 per company. The local accounting ledger
described below uses its own SQLite books file.

make verify now explicitly discovers receipt library component tests as well
as the existing commerce/SDK suite. check-receipts selects those components.
A component PASS is not the full SOW02 A1-A8 receipt-product qualification.
The controlled PostgreSQL entries under tests/receipt_bundle require their
actual admitted host, roles and private synthetic object boundaries; they are
not invoked implicitly by a unit-only command.

This integration provides receipt components. A
versioned structured CLI, independent protected publisher/receipt, product
backup/restore, standard SQLAlchemy/Alembic adoption and current consumer
acceptance remain unfinished. The five numbered SQL files are preserved
historical source; they are not permission to initialize or migrate a target.
See docs/receipt-workflow.md and docs/authorization-contract.md.

The product does not infer entity ownership, GST/FX policy, reporting year or
accountant import compatibility. No real data, payments, filings, deployment
or live provider action is authorized by this integration.

## Local accounting ledger

Use the [ledger CLI](docs/LEDGER.md) to manage company accounts, post and reverse journals, and export dated reports from a dedicated SQLite books file.

The [local expense workspace](docs/EXPENSE-INTAKE.md) provides reviewed PDF and image intake, a ledger and reports, and a private [accountant handoff](docs/ACCOUNTANT-HANDOFF.md).

On Ubuntu ARM64, install the reviewed archive with `sudo make install-linux LINUX_ARTIFACT=path/to/archive LINUX_SHA256=sha256`. See [Linux ARM64 installation](docs/INSTALL-LINUX-ARM64.md).

## Developer entry points

Start with `make help`, then `make help-all` for the complete target list.
`make doctor` checks prerequisites without changing files or loading `.env`.
See [the development guide](docs/DEVELOPMENT.md) for the pinned toolchain,
full gate, lightweight main-push guard, synthetic demo and release boundaries.
