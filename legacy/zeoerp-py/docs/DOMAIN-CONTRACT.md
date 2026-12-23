# Ordering domain contract

This describes the channel-neutral domain delivered in step 1. Step 2 composes
it with the value-port Sheets backend documented in SHEETS-BACKEND.md. There is
still no MCP server, channel adapter, notifier, or status poller.

CatalogPort supplies Product records: ID, name, explicit currency, integer
minor-unit price, currency scale, total capacity, and active flag. The included
InMemoryCatalog is usable for synthetic compositions. The SheetsBackend implementation in step 2 supplies that port.

AuthorityPort resolves an authenticated principal and action permission.
RequestContext contains company_id, request_id, and principal_ref; none of
these strings proves authentication. Its AccessGrant supplies a channel-neutral
CustomerIdentity(channel, user_id). The same native user ID in two channels is
two customers. A company-bound journal rejects a different company.

Customers and orders are durable. create_draft_order snapshots prices and
quantities but reserves nothing. confirm_order requires the current draft
version and DraftApproval supplied by the authority adapter for that exact
order and version. A transport may obtain approval from an explicit reply or
an approved operator action; provider-message interpretation is outside this
domain. Requote and expiry refuse rather than silently changing a quote.

Stock availability is total capacity minus confirmed and fulfilled quantities.
BEGIN IMMEDIATE serializes checks and reservations across connections.
Cancellation releases confirmed reservations. Fulfillment consumes capacity;
it does not restock. A catalog total below committed quantities refuses.
Mixed-currency orders refuse; integer totals are never floating-point sums.

The seven customer operations are list_products, check_stock,
create_draft_order, confirm_order, order_status, cancel_order, and my_orders.
fulfill_order requires both action authorization and an explicit admin-role
grant in the domain; it is not an eighth
customer MCP tool. The later Sheet status poller invokes an approved admin
operation; customer contexts cannot gain that permission by naming the method.

Mutations are journaled by company, channel, and native request_id. An exact
action/payload replay returns its original result. Conflicting action, customer,
or payload refuses. A restart preserves orders, reserved stock, and replay
results. This is local transactional consistency, not a provider exactly-once
delivery claim.

The schema is a new unaccepted core journal version. A used earlier prototype
journal is refused before creating core tables; automatic migration of real
records is out of scope. Authority and catalog implementations are injected,
not loaded from environment variables. Source import must never load .env.

Acceptance demonstration in tests/test_core.py covers stock/no draft
reservation, two channel identities, exact explicit approval, replay/restart,
conflicting payloads, last-unit contention across SQLite connections,
cancellation, fulfillment permission, quote/expiry, committed-stock mismatch,
currencies, invalid lines, and company/authority boundaries. make verify runs
these plus the fresh-process no-dotenv guard on the authorized gate route.
