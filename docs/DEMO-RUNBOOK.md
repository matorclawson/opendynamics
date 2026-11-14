# Commerce demo operation and exceptions

The ERP maintainer is the first responder for held Sheet effects. The operator
owns human approval and the demonstration; Connect's maintainer/ops owns
Broker deployment and its provider-receipt interpretation. No source test
grants a seat access to a service UID or credential.

For the reproducible synthetic run, use make setup, make verify, then:
PYTHONPATH=src .venv/bin/python -B examples/mcp_demo.py

The expected summary lists seven tools and one order: stock12 before draft,
10 after confirming quantity2, and12 after cancellation. An explicit Python
fixture grant supplies approval, separately from the model arguments. This
in-process SDK roundtrip opens no listening port and calls no provider.

Before any live trial, the owning operator route must establish Broker install,
connection/resource grant, pairing, exact Sheet headers and protection, and the
reviewed context factory/Runtime installation. Products CapacityTotal is
cumulative capacity, not units on hand. ERP owns derived H:K. Admin edits
Orders Status only (K), uses filter views, and does not sort/insert/delete rows
or change capacity during checkout. The status poller/channel notices are a
later step and are not part of this PR.

## Held effects: owner and how

1. Pause further operations on the affected record. ERP inspects the retained
   local effect ID/entity, provider status and receipt, and the domain order
   version through the admitted service/control route; no raw customer values
   or credential contents belong in a report.
2. Connect's owner supplies any missing authoritative Broker outcome evidence.
   Exact positive readback of stable ID, version and ProjectionKey can resolve
   the original projection. Absence, a partial read, or merely similar cell
   totals does not prove that nothing was written.
3. In the synthetic fixture the ERP maintainer may invoke
   service.demo.sheets.sync(service.demo.engine) to read back and reconcile an
   already-applied original; tests prove restart does not append it again.
   A live equivalent requires the reviewed service/control entrypoint. This
   PR does not provide a live maintenance endpoint or permission to become a
   service user from a shell.
4. If proof is missing, leave the effect held and show the exception/pending
   result. Never delete/reset its journal, resend an ambiguous effect, mint
   a replacement key, or declare the order fully projected. Failed-safe
   outcomes require authoritative no-write proof and a separately authorized
   new attempt; no automatic caller retry is implemented.

A fresh, legitimate transition is different from replay: cancellation may
restore an earlier Available value and creates a new chained projection
intent. An exact retry of that latest intent keeps its original key.

## RAW cells

The admitted Broker Sheets gateway at merge499491dde3aedd70a9cbe914d128b07e0aa2ca87
uses valueInputOption=RAW for both append and update
(app/connectors/google_sheets.py). The ERP adapter exposes only those closed
operations and cannot select USER_ENTERED. A regression passes a literal
'=SUM(1,2)' unchanged as cell data through the adapter and in-memory port.
That test and static source read do not prove an installed provider version:
the actual Broker release must retain RAW before live text is projected.

After OPERATION_UNAVAILABLE or a lost response, check order_status through the
authorized caller before repeating a mutation. If the original order ID or
outcome is unknown, use the owning control/recovery path and leave it unresolved
until evidence is available; do not create a new mutation to discover its effect.
Drafts reserve no stock. Exact request replay uses the authenticated context
request_id, not a model-provided idempotency key; a new request is a new intent.
