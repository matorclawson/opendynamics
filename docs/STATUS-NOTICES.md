# Shipping notices

sow: zeoerp-SOW-03

`ShippingNoticePoller.poll(engine, admin_context)` reads one bounded Orders
window through the existing company-bound SheetsBackend. The admin changes only
Status to `shipped` (case insensitive, surrounding spaces ignored). The poller
requires an independently authenticated admin context authorized for
`fulfill_order`; a string claiming to be an admin is not authority.

The entire ERP-owned A:J row must match the current confirmed order and its
projection digest. Malformed rows report a held reason instead of disappearing. Duplicate IDs, changed customers, stale versions, unconfirmed
orders, unknown customers and channel mismatches refuse dispatch. Routing comes
only from the authenticated customer journal, never the editable/masked sheet.
The channel is an explicit `NoticeRoute` configuration value, not hard coded.

The poller atomically marks the physically shipped order fulfilled and records a
company/order/shipped claim and the normal fulfillment core_operations evidence
in SQLite, then invokes the channel outside the
transaction. The existing projection sync can subsequently update the sheet's
ERP-owned fields and stock while preserving Status. Notice success is not
required to record the admin's physical fulfillment.

Repeated polls, status toggling, sheet reordering, process restart and concurrent
pollers sharing that same journal cannot claim a second shipping send. Exactly
one dispatch occurs on the successful path. This is **at-most-once dispatch**,
not guaranteed exactly-once delivery: a crash after claiming but before sending
can lose the notification. An interrupted, refused, ambiguous or unreadable
outcome remains held; it never causes a resend, new key or journal reset.

## Current Telegram composition

Architect correction `msg-architect-arch-zeoerp-telegram-not-whatsapp-20261115`
specifies Telegram now and reports migration120000 live. That is an operator
report, not an independently performed deployment or grant check here.
Reuse the application's existing admitted values client, Ordering journal and
HostedConnectionClient. No new interpreter, daemon, credentials or environment
lookup is needed:

```python
from zeo_core.integrations.hosted.client import HostedOperationRequest
from zeoerp.notices import BrokerNotices, NoticeRoute, ShippingNoticePoller

route = NoticeRoute(
    channel="telegram",
    operation="telegram.message.send",
    recipient_field="chat_id",
    recipient_pattern=r"[1-9][0-9]{0,14}",
    recipient_integer=True,
    arguments={"text": "Your order {order_id} has shipped."},
)
channel = BrokerNotices(
    hosted_client, HostedOperationRequest,
    connection_id=admitted_telegram_connection,
    expect=expected_telegram_binding,
    route=route,
)
poller = ShippingNoticePoller(sheet_backend, channel, reviewed_mapping_authority)
result = poller.poll(engine, authenticated_admin_context)
# Repeat from the owning application's existing bounded poll schedule.
# Do not print customer/order payloads into public logs.
```

The authenticated customer identity must carry channel `telegram` and the
canonical positive decimal **private chat ID**, not an opaque tracker ID or an
unverified sender/user ID in a group. The configured integer route refuses
negative group IDs, signs, leading zeros and values beyond the pinned Broker
chat bound. The inbound adapter must establish this binding; the poller cannot
authenticate a raw sheet number. Connection, bot/chat allowlists and operation
caps remain owning Broker/operator controls.

## Future WhatsApp configuration

The identical adapter and poller can use a different explicit route; tests prove
this without a code change:

```python
route = NoticeRoute(
    channel="whatsapp",
    operation="twilio.whatsapp_send_template",
    recipient_field="to",
    recipient_pattern=r"whatsapp:\+[1-9][0-9]{6,14}",
    arguments={
        "content_sid": operator_approved_sandbox_content_sid,
        "variables": operator_approved_variables,
    },
)
```

Only the literal `{order_id}` placeholder is substituted in configured string
values. A template may use it in an approved variable; do not invent template
text or variable meanings. Templates can be used in all windows, including
outside24hours. Sender/template, sandbox join, enrollment and allowlist/cap
approval are separate prerequisites. Nothing falls back to guessed free text.

## Broker boundary and acceptance

Source contract: rodriveracom/zeoconnect commit
`c4d9410efb757c5dec88206bbf513be57a25ce63`. Telegram source
`app/connectors/telegram_bot.py` SHA256
`479dc40fa2153e78762a58bc748410a404cd1b11600b2490039f314860c8077e`;
Twilio source `app/connectors/twilio_whatsapp.py` SHA256
`9b0011b4c7bd1406ff9680969c4a6056469367b0b30122ebab563384effff08d`.
Pinned test schemas extract the unchanged request-model class ASTs, without
importing the connectors or making provider calls. Only their model prefix is
parsed because later source uses Python3.14 syntax.

Broker `confirmed` plus the receipt result digest records provider acceptance,
not customer delivery. UNKNOWN stays unresolved. No automatic reconciliation or
retry is implemented here. The journal retains held claims and receipts for the
owning reconciliation path. Changing channel, template or connection never
creates a second shipping intent for a claimed order.

The gate exercises actual Core request/response/client types with a synthetic
transport and the pinned Broker schemas. It proves Telegram repeated polls and
restart send once, concurrent claims, crash-held uncertainty, safe failures,
row tamper/duplicate refusal, admin/company isolation, invalid routing and a
WhatsApp template using only configuration changes. It does not prove a live
Sheet poll, provider delivery, enrollment or production scheduling. Those require
separately authorized consumer acceptance and actual authenticated chat binding.
PostgreSQL/Alembic adoption remains after Monday; the class SQLite path stays in
place under the explicit increment instruction.

## Class binding expiry and authority tests

Architect ruling RULING-itam-telegram-customer-binding-class-fixture-2026-11-15
authorizes a reviewed fixture map only until November17 23:59UTC. Rasa owns the
caller and mapping file, both readers then Architect approval. Values must come
from an actual persisted message update, not be typed. ERP does not create or
approve that mapping. The shipped Status is approval for the notice, not a
replacement for customer identity or exact draft confirmation.

Composition must inject NoticeAuthority.authorize_notice(company_id,
customer_id,channel,user_id,now), returning a strict NoticePermit only after the
owner verifies an exact approved mapping. Missing/mismatched/expired permits
refuse before claim or fulfillment. The permit is retained with the claim, and
its expiry is checked again immediately before dispatch. Expiry after claim
leaves it held without send. No verifier I/O occurs in a database transaction.
The tests use an explicitly synthetic grant fixture; they are not production
authentication or approved mapping evidence. Tests cover mismatched customer,
expiry before claim and expiry after claim. Consumed inbound update_id replay
refusal belongs to Rasa's sole adapter; ERP will contribute authority contract
cases against that owning implementation, not consume updates in this outbound
poller. No duplicate inbound authentication or update store is introduced.
