# Sheets backend (step 2)

The provider boundary is the ZEOconnect Broker, as adopted in Architect
ans_f11666a3f7a27458. ERP never imports GoogleSheetsService, discovers OAuth,
opens a provider credential file, or calls Google directly.

ValuesPort supplies read_range, append_rows, and update_range, returning plain
cells and a small write outcome. InMemoryValues is the synthetic implementation.
BrokerValues delegates exactly sheets.read_range, sheets.append_rows, and
sheets.update_range to an already-admitted HostedConnectionClient. Its
request_factory is the existing Core HostedOperationRequest type; connection,
spreadsheet, and expected enrollment binding are injected by the owning
composition. Adapter tests use recording request/client types. Actual Core SDK,
device pairing, live Broker and Google consent are not qualified by those tests.
SheetsBackend is bound to one explicit company and refuses another company's
journal. Derive the expected enrollment binding from the admitted connection,
not a spreadsheet name invented by the caller.

## Three existing tabs

The header rows must match exactly. This backend neither creates nor clears a
spreadsheet. Rows are bounded (399 business Orders rows, 999 Customers rows);
a full read window refuses instead of treating unseen rows as absent.

Products combines the product and inventory view. Its columns are:
ProductId, Name, Currency, UnitPriceMinor, CurrencyScale, CapacityTotal,
Active, Reserved, Fulfilled, Available, Exception.

The admin owns A:G. Before live use the operator protects the ERP-owned
derived columns; this source does not install Google Sheet protection.
CapacityTotal means cumulative capacity, NOT units currently
on hand after shipping. ERP writes H:K only: confirmed reservations, fulfilled
consumption, derived Available, and a stable exception code. Available is the
customer-facing stock count. A capacity below committed quantities marks only
that product unavailable; other valid products remain usable. Malformed rows
are quarantined and flagged, without inventing prices or capacity.

Orders columns A:J are ERP-owned: OrderId, CustomerId, State, Version, Currency,
CurrencyScale, TotalMinor, LinesJson, ExpiresAtEpoch, ProjectionKey. Status is
last (K) and admin-owned. A projection looks up the row freshly by OrderId,
writes only A:J on an update, and reads back the business record and digest.
Duplicate IDs, same-version tampering, or a newer Sheet version refuse.
The admin uses filter views, never sorting/inserting/deleting rows during ERP
activity. Pause capacity edits during checkout. Sheets offers no compare-and-
swap or cross-tab transaction; fresh lookup/readback does not create one.

Customers contains CustomerId, Channel, UserDisplay. UserDisplay is masked;
the raw channel user ID remains in the private journal. Admin principals are
not inserted as customers merely for fulfilling an order.

## Journal and failure behavior

Orders/reservations remain authoritative in the local company journal.
SheetsBackend.sync projects one consistent local snapshot; it is not the later
admin Status poller. Catalog reads happen outside SQLite transactions and use
at most a ten-second cache. Each sync reads the three tabs once into a bounded
request snapshot, then reads each written tab once for batch readback: at most
six reads regardless of order count (three on an unchanged sync). No result is
marked confirmed from an optimistic local write cache. No network write occurs
under the journal lock.

Each projection has a stable logical identity and persistent sheet_effects
claim, committed before the external write. A new state transition that returns
to an earlier value (such as cancellation restoring original Available) gets a
new chained intent key; a retry of the latest intent retains its original key. Unknown/inflight writes are held;
they are never appended again or silently assigned a new key. After restart,
an exact positive readback of the uniquely identified original projection can
reconcile it. Absence does not prove no effect. A later version cannot jump
past an unresolved earlier projection of the same entity. Failed-safe and
approval-required outcomes also remain explicit rather than invoking automatic
retry/approval behavior. Original provider status and receipt are retained.

A readback error after a confirmed provider response retains the known response
metadata while holding the projection. Header/capacity/tamper errors remain
visible exceptions. Required rows are not deleted to manufacture a clean state.

## Reproduce without providers

Run make verify on the authorized full-local route. Then:
PYTHONPATH=src python3 -B examples/sheets_demo.py

The demonstration creates a draft, projects it, approves its exact version,
confirms, and shows Reserved=2 and Available=10 for tea with CapacityTotal=12.
build_demo is the actual in-memory composition, with explicitly synthetic
authority. It is not production authentication and starts no server.

Step 3 adds the seven-tool MCP server only after this step merges. Step 4 adds
admin Status polling and channel-port notices; this increment claims neither.
No installed Broker, provider write, real user, or consumer acceptance is
inferred from synthetic tests.
