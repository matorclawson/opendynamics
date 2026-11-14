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

Step 1 is domain only. After it merges, step 2 supplies the Google Sheets
backend behind ports; step 3 supplies seven MCP tools; step 4 supplies the
admin Status poller and notices through a channel port. No provider access,
host deployment, payments, or real customer acceptance is claimed here.

Run the full synthetic suite with make verify on the authorized execution
route. Tests never call providers. The old unaccepted WhatsApp-specific
journal format is refused instead of silently reinterpreted; a real migration
needs its own accepted data contract. The preserved itam-ordering-v1 branch
retains that prototype and its original commits.
