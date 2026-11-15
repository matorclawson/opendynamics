# Shipping notices

sow: zeoerp-SOW-03

`ShippingNoticePoller.poll(engine, admin_context)` reads one bounded Orders
window through the existing company-bound SheetsBackend. The admin changes only
Status to `shipped` (case insensitive, surrounding spaces ignored). The poller
requires an independently authenticated admin context authorized for
`fulfill_order`; a string claiming to be an admin is not authority.

The entire ERP-owned A:J row must match the current confirmed order and its
projection digest. Duplicate IDs, changed customers, stale versions, unconfirmed
orders, unknown customers and unsupported channels refuse dispatch. The phone is
read from the authenticated customer journal, never the editable/masked sheet.
The current adapter requires channel `whatsapp` and user_id `whatsapp:+E164`.
Caller normalization must match this contract; no guessing or stripping occurs.

The poller atomically marks the physically shipped order fulfilled and records a
company/order/shipped claim in SQLite, then invokes the channel outside the
transaction. The existing projection sync can subsequently update the sheet's
ERP-owned fields and stock while preserving Status. Customer send success is not
required to record the admin's physical fulfillment.

Repeated polls, status toggling, sheet reordering, process restart and concurrent
pollers sharing that same journal cannot claim a second shipping send. Exactly
one dispatch occurs on the successful path. This is **at-most-once dispatch**,
not guaranteed exactly-once delivery: a crash after claiming but before sending
can lose the notification. An interrupted, refused, ambiguous or unreadable
outcome remains held; it never causes a resend, new key or journal reset.

## Composition

Reuse the application's existing admitted values client, Ordering journal and
HostedConnectionClient. No new interpreter, daemon, credentials or environment
lookup is needed:

```python
from zeo_core.integrations.hosted.client import HostedOperationRequest
from zeoerp.notices import BrokerWhatsAppNotices, ShippingNoticePoller, Template

channel = BrokerWhatsAppNotices(
    hosted_client, HostedOperationRequest,
    connection_id=admitted_twilio_connection,
    expect=expected_twilio_binding,
    template=Template(
        content_sid=operator_approved_sandbox_content_sid,
        variables=operator_approved_fixed_variables,
        order_variable=approved_order_variable_or_none,
    ),
)
poller = ShippingNoticePoller(sheet_backend, channel)
result = poller.poll(engine, authenticated_admin_context)
# Repeat from the owning application's existing bounded poll schedule.
# Do not print customer/order payloads into public logs.
```

Templates are used in **all** windows, including outside the 24-hour window.
There is no fallback to free text or a guessed template. `order_variable` is
optional; when configured it replaces only that approved variable with the order
ID. Other approved variables are supplied explicitly. No text claims a template
is a shipping template without operator approval.

## Broker boundary and acceptance

The adapter calls only `twilio.whatsapp_send_template` with `to`, `content_sid`
and `variables`, the stable claim key and the expected connection binding.
Contract source: rodriveracom/zeoconnect commit
`c4d9410efb757c5dec88206bbf513be57a25ce63`,
`app/connectors/twilio_whatsapp.py`, SHA256
`9b0011b4c7bd1406ff9680969c4a6056469367b0b30122ebab563384effff08d`.
The test schema extracts its two unchanged request-model class ASTs, without
importing the connector or making provider calls. Later source uses Python 3.14
syntax; only the model prefix is parsed by the approved Python 3.12 interpreter.

Broker `confirmed` plus the receipt result digest records provider acceptance,
not customer delivery. The digest identifies the provider message SID, which is
not returned by sends. UNKNOWN is unresolved; outbound observations alone do not
justify resending. No automatic reconciliation or retry is implemented here.
The journal retains held claims and receipts for the owning reconciliation path.

Connect's receiving reply `ans_d0afb9c39013d784` confirms the operation schema,
kernel key semantics and no overlapping implementation. The approved sandbox
ContentSid, sender, enrolled connection, device/operation allowlists, daily caps
and sandbox join remain operator-owned prerequisites, **not verified live**.
This increment neither enrolls nor starts a live sender. Missing configuration
must be resolved through the owning Broker/operator path before composition.

The gate exercises actual Core request/response/client types with a synthetic
transport and the pinned Broker request schema. It proves repeated polls and
restart send once, concurrent claims, crash-held uncertainty, safe failures,
row tamper/duplicate refusal, admin isolation and template boundaries. It does
not prove a live Sheet poll, Twilio send, customer delivery, enrollment or
production scheduling. Those require separately authorized consumer acceptance.
PostgreSQL/Alembic adoption remains after Monday; the class SQLite path stays in
place under the explicit increment instruction.
