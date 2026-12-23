# Verified-call producer authority

sow: zeoerp-SOW-03

`zeoerp.producer_authority.ProducerAuthority` implements the receiving half of
Rasa's verified-call resolver v1. The trusted owner composition injects one
instance as both `authority` and `context_factory` in `build_hosted_service`:

```python
verifier = ProducerAuthority(
    company_id=admitted_company, run_id=admitted_run,
    fixture_map_sha256=approved_map_digest, not_after_epoch=run_expiry,
    resolver=reviewed_read_only_resolver,
)
```

These names represent owner-supplied admitted values, not defaults. This adapter
issues no selectors and provides no claim store, approval issuer, admin authority,
credential discovery, listener or synthetic fallback. A header, typed claim, map
hash or configuration string alone is not authentication.

## Resolver and argument binding

The synchronous injected resolver implements:

```python
resolve_verified_call(selector, action, arguments_sha256, *, now_epoch)
```

It returns a strict `VerifiedCallClaim` (or equivalent mapping/model). The owner
backer must verify persisted admitted Broker observation provenance, approved
operator private-chat map, original request, frozen action and arguments, finite
run/turn lifetime, and any exact approval. It must not accept model-created claims.
Repeated resolution is read-only: it never consumes inbound messages or dispatches
an effect. The context callback and domain authorization can run on different
worker threads; use a separate bounded, thread-safe read-only reader rather than
sharing a thread-bound caller writer connection.

Exactly one `X-ZeoERP-Request-ID` header selects the claim. The actual tool name
and closed input schema are checked before resolution. The digest covers the
validated original wire dictionary, with no inserted defaults: JSON sorted keys,
comma/colon separators, `allow_nan=False`, `ensure_ascii=True`, UTF-8, SHA256.
Rasa's argument-freezing wrapper must bind that same dictionary before sending
it through its native session. Model arguments never choose company or identity.

The producer independently checks selector, company, run, map, action, digest and
expiry against its configured bounds. Every domain grant resolves again and must
match the original complete claim fingerprint. A fresh clock check after lookup
prevents resolver latency from extending validity. Invalid or changed proofs fail
closed with a fixed refusal; selectors are excluded from context representation.
Only customer grants for the seven public tools can be issued. Admin fulfillment
and polling require the separately authenticated owner admin composition.

## Exact confirmation

Only `confirm_order` accepts an approval, and requires one. It binds the actual
order and draft version, a canonical prompt digest and confirmed send receipt,
the current reply observation digest, and a prompt-confirmed time no later than
the current time. Approval expiry must be current and no later than grant expiry.
The owner issuer must establish that the separate first affirmative reply followed
the exact observed priced draft and confirmed prompt send; this module does not
infer human approval from those strings or render the human prompt. Other tools
refuse claims carrying an approval.

## Qualification limits

Unit tests use an explicitly synthetic resolver. Native tests exercise the real
SDK ClientSession, in-process ASGI transport, Core adapter and ERP journal with
synthetic Sheets and claims. They cover changed arguments before writes, exact
confirmation and business replay, invalid approval and expiry. They neither bind
a listener nor call a provider. Passing them does not establish an admitted caller
backer, real fixture map, live credentials, confirmed Telegram delivery or a
completed operator rehearsal. Those remain separate owner acceptance evidence.
