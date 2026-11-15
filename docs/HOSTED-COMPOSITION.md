# Hosted ERP composition for the class

sow: zeoerp-SOW-03

`zeoerp.hosted.build_hosted_service` joins the merged Ordering, SheetsBackend,
ERPServer and ShippingNoticePoller contracts. It opens the explicit class journal
and constructs an ASGI app, but does not start a listener, poll, discover
credentials, load dotenv files or make a network request. No synthetic authority
or fallback data is installed by this factory.

The owning admitted launcher supplies:

- `HostedConfig`: company, explicit journal path, pinned spreadsheet ID, Sheets
  and notice connection IDs, NoticeRoute, exact Host/Origin allowlists and the
  explicit missing-Origin policy needed by the actual consumer.
- Admitted Core HostedConnectionClient instances and expected bindings for
  Sheets and the configured notice route. IDs/expected strings alone are not
  proof of the actual Broker connection or its authority.
- `AuthorityPort` and MCP `context_factory`, implementing the actual independent
  caller/principal and exact draft/version approval verification.
- `NoticeAuthority`, normally Rasa's reviewed class-map lookup composed with
  `permit_factory=zeoerp.notices.NoticePermit`. The actual map must have both
  reader clearances and Architect approval; a synthetic map does not qualify.

A trusted Python composition module can call:

```python
from zeoerp.hosted import HostedConfig, HostedPollRun, build_hosted_service

def create_service():
    return build_hosted_service(
        reviewed_config,
        sheets_client=admitted_sheets_client, sheets_expect=expected_sheet_binding,
        notice_client=admitted_notice_client, notice_expect=expected_bot_binding,
        authority=verified_authority, context_factory=verified_context_factory,
        notice_authority=reviewed_map_authority,
    )

# The existing admitted ASGI launcher can own its separate service/lifespan.
# server_service = create_service()
# app = server_service.app

def create_run():
    # Each one-poll invocation opens its own service on the bound journal.
    return HostedPollRun(create_service(), authenticated_admin_context)
```

Do not use the same service concurrently with the standalone CLI, which closes
it on completion. A server's existing bounded scheduler can instead call
`service.poll_once(authenticated_admin_context)` and close the service during its
own shutdown. The poller records fulfillment/notice authority and dispatches;
then Sheets sync projects and reads back ERP-owned order/customer/stock fields,
leaving the admin Status column unchanged. A held notice remains held while the
actual physical fulfillment can still be projected. A successful projection is
not proof the person received a message.

## One bounded poll command

Once an owner-reviewed local module returns `HostedPollRun`, the source entry is:

```sh
PYTHONPATH=/absolute/reviewed/erp/src:/absolute/reviewed/owner /path/to/approved/python -P -B -m zeoerp.hosted --factory reviewed_owner_module:create_run
```

This is the entry syntax, **not an assertion that such a reviewed owner module,
configuration or installed service currently exists**. The factory name is a
trusted launch-time code choice, never model/tool input. All source and owner
module directories must be reviewed and trusted. Plain `-m` prepends the current
directory to sys.path; use the shown safe-path `-P` and explicit absolute
PYTHONPATH, or a trusted launch directory. Never launch from a downloaded-data or
customer-controlled directory, and never inherit an unreviewed module search path. No default module,
credential search or automatic admission is provided. An absent/invalid factory
or failed composition returns a fixed held reason. Output contains only outcome
and counts, without recipients, order IDs, connection bindings or payloads.
Notice and projection states are reported separately. A post-dispatch sync
failure reports the known notice states and held projection without losing the
notice outcome or implying a rollback. Exit0 means the observed poll/projection
rows confirmed; exit2 is held/unavailable.
Zero notices means no qualifying shipping action, not a customer delivery.
Never auto-retry a command after an uncertain external outcome; reopen the
original journal and follow the existing held/reconciliation policy.

The ASGI app is factory-composed for the existing admitted launcher. This change
adds no server dependency or service installation. The previous in-memory demo
remains fixture-only and is never selected here. SQLite remains the bounded class
journal; receipt PostgreSQL/Alembic work stays after Monday.

## Rehearsal evidence

Bind exact source and approved B lock, caller/Broker source versions, company,
expected connection/bot identities, approved class-map hash/expiry, sheet ID,
journal namespace, explicit admin authority, model-route decision and finite run
window in a private manifest. Actual connection, map, issuer and model gaps must
remain NOT_READY until the owning paths provide them. Do not print private maps
or full journal rows into a classroom recording.

Show one approved order, verify the complete related projection, change only its
Status to shipped, execute one admitted poll, retain fulfillment/core_operations/
notice permit and Broker receipt evidence, read back the projected row/stock,
and independently observe the one customer-chat message. Do not recreate a
failed order or send again to clean up the recording. Stop only the processes
created by that run and preserve held outcomes and exit/listener evidence.

The factory/CLI tests use real Core request/response models with a synthetic
transport. They exercise one composed poll, one dispatch across repeated polls,
fulfillment stock/readback, missing authority/expected binding refusal before
journal creation, masked CLI output and service closure. The fresh-process
poisoned-dotenv test imports this module too. None establishes a live provider,
actual mapping or end-to-end class acceptance.
