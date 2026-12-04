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
The later admin Status poller and channel notices are not implemented here.
Live authentication, provider, host, and real customer acceptance remain
separate qualification.

Run the full synthetic suite with make verify on the authorized execution
route. Tests never call providers. The old unaccepted WhatsApp-specific
journal format is refused instead of silently reinterpreted; a real migration
needs its own accepted data contract. The preserved itam-ordering-v1 branch
retains that prototype and its original commits.

## Local accounting ledger

Use the [ledger CLI](docs/LEDGER.md) to manage company accounts, post and reverse journals, and export dated reports from a dedicated SQLite books file.

The [local expense workspace](docs/EXPENSE-INTAKE.md) provides reviewed PDF and image intake, a ledger and reports, and a private [accountant handoff](docs/ACCOUNTANT-HANDOFF.md).

On Ubuntu ARM64, install the reviewed archive with `sudo make install-linux LINUX_ARTIFACT=path/to/archive LINUX_SHA256=sha256`. See [Linux ARM64 installation](docs/INSTALL-LINUX-ARM64.md).

## Developer entry points

Start with `make help`, then `make help-all` for the complete target list.
`make doctor` checks prerequisites without changing files or loading `.env`.
See [the development guide](docs/DEVELOPMENT.md) for the pinned toolchain,
full gate, lightweight main-push guard, synthetic demo and release boundaries.
