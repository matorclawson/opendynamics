# Host-local operator admin receiving adapter

sow: zeoerp-SOW-03

The ITAM admin-capability ruling assigns the issuer and launcher to Rasa and the
AuthorityPort receiver to ERP. `zeoerp.admin_authority` implements that receiving
half. It does not create a capability or launcher, expose an admin MCP tool, read
credentials or authorize a model/customer to fulfill an order.

The reviewed admitted launcher injects the actual `operator_admin` capability
class and issuer verifier in the same process:

```python
admin = OperatorAdminAuthority(
    capability_type=OperatorAdminCapability,
    verifier=admitted_issuer,
    launcher_identity=reviewed_launcher_sha256_identity,
    company_id=admitted_company, run_id=admitted_run,
    not_after_epoch=run_expiry,
)
combined = CustomerAndAdminAuthority(customer=customer_verifier, admin=admin)
# build_hosted_service(... authority=combined, context_factory=customer_verifier)
# The owning launcher alone obtains the single capability from its issuer.
admin_context = admin.admin_context_for(original_capability, poll_request_id)
# HostedPollRun(create_service(), admin_context) or service.poll_once(admin_context)
```

These are explicit trusted composition inputs, not defaults or evidence that a
real admitted launcher currently exists. The service must use the same admin
receiver instance that created its private context. A standalone poll factory
constructs the receiver, issuer and context in its own process; it cannot import
or deserialize a capability minted in another process. The existing hosted CLI
safe-path and trusted-module rules still apply.

## Exact contract and trust boundary

The owner verifier implements synchronous, bounded, read-only, thread-safe
`verify_admin_capability(capability, *, launcher_identity, company_id, action,
run_id, now_epoch)`. Only its one retained original object of the exact injected
class is valid. The issuer must compare object identity and all bindings on each
lookup; closing it revokes that object. A same-class clone, string, serialized
value, customer selector or typed metadata object is not equivalent. ERP checks
exact type before invoking that verifier. Python object construction and a
metadata DTO are never proofs by themselves.

The verifier returns strict frozen metadata: launcher identity `sha256:` plus
64 lowercase hex characters, exact ERP company, action `fulfill_order`, printable
ASCII run reference, and positive finite expiry. ERP validates the complete
return independently on context creation and every admin grant, rereads the
clock after lookup, checks expiry within its configured run and the fixed
November 16, 2026, 23:59:59 UTC class-day bound, and compares the original complete
metadata fingerprint. Changed metadata cannot silently upgrade a retained
context. The private context retains the capability without displaying it.
Refusals have fixed reasons without issuer exception details.

`CustomerAndAdminAuthority` dispatches by private ERP context types only. Admin
contexts can receive only `fulfill_order`; verified customer contexts can receive
only the existing seven public tool grants from ProducerAuthority. Plain
RequestContext strings and unknown types refuse. Neither side falls back to the
other after a refusal, and configured company/run must match. An admin grant's
internal customer identity uses channel `admin` and the bound run reference for
fulfillment journal correlation; it does not create a Telegram customer or
supply notice routing. NoticeAuthority and its independently approved customer
map remain required.

This is a bounded same-process class fixture, not a security boundary against
arbitrary Python execution or another actor with the same OS account. The
reviewed owner launcher source admission, mint/close lifetime and actual
operator authorization remain the owner's duties. Never send the object through
HTTP, MCP, a model prompt, a journal, pickle or a subprocess. No SyntheticBindings
or principal-string admin shortcut is provided.

## Qualification

Receiving tests use an explicitly synthetic issuer. They cover exact object/type,
clones and subclasses, strings/metadata/unknown contexts, every binding, expiry,
revocation after context creation, changed metadata, lookup latency, invalid
clocks and cross-privilege refusal. A composed hosted poll uses real Core request
models with synthetic transport: one notice across repeated polls, fulfillment
projection, and revoked admin refusal before any subsequent transport. These
tests establish source behavior, not actual issuer admission, live provider
access, real Telegram delivery or a completed operator rehearsal.
