# ZEOERP

Reusable ordering logic for the ITAM operator demo: catalog, drafts, explicit
confirmation, stock reservations, cancellation, and journaled notifications.
The customer uses WhatsApp; Google Sheets is the admin backend. Rasa Mantle
orchestrates through MCP and can be replaced without changing the domain.

The current increment is a Python standard-library domain and durable SQLite
operation/outbox journal with synthetic ports and tests. MCP transport, live
Broker adapters, sheet setup, hosting, and real phone qualification are still
in progress. No production or real customer acceptance is claimed.

Drafts never reserve stock. Confirmation checks the exact draft revision and
the first affirmative Broker-verified inbound after ERP's prompt. MessageSid
replays return the original operation; conflicting payloads refuse. Fulfilled
units remain consumed. Ambiguous external effects are held, never resent under
a new key.

`make check-domain` runs the current synthetic domain controls on the admitted
source-test venue. `make verify` includes that increment; the final MCP/SDK and
Broker contract qualification must be added and pass before the complete
ordering workflow is submitted. Tests never call live providers.

The demo seed is in `examples/demo_seed.json`. It has no phone numbers or keys.
Full operator phone numbers belong only in the admitted private journal and
ZEOconnect custody, never in Sheets, source, logs, or `.env` files. Only masked
views may appear in the demo or recording. No payments or card data are in scope.
