# Authorization adapter contract — authored, not operationally admitted

sow: zeoerp-SOW-02

`AuthorizationAdapter` structurally delegates to the inspected
`zeroemployeeorg/zeocore@9fb88881434a99c4455939dbbc3f5cafe9a99570`
`ExactAuthorizationVerifier.verify` interface. No Core implementation, Pydantic
model, issuer, key material or new dependency is copied into this repository.
The trusted controller injects its actual admitted Core verifier, wire decoder,
current Runtime identity/approval/revocation policy, server clock, company
expectations and durable nonce ledger. Without these dependencies no operation
is admitted. Unit doubles are explicitly synthetic, not cryptographic or
real-human identity evidence.

The public request supplies a company/resource/action/version/business key and
canonical payload bytes. Their exact scope and payload-byte digest are bound
into the expected request digest. Expected organization/connection/revision and
allowed callers/approvers come from independently controlled server mapping,
not the caller or token's asserted tenant alone. The map loader is not yet
implemented or admitted. It must use the read-only descriptor/expected-digest
boundary from S1; constructing `CompanyAuthority` is not a replacement.

Opaque authority must arrive only through stdin or an explicitly inherited FD,
not argv, environment, shell text or logs. This module accepts bytes from that
future trusted transport; it does not select a decoder from request paths or
load caller-supplied code. Core checks the exact mechanics/signature/audience/
issuer/expiry; the Runtime policy callback must independently bind the current
caller/runtime/packet/attempt, approval and revocation state. A caller agent is
separate from the approving human or named delegate. Review/catalogue actions
require the server's admitted approver set and a matching signed approval ref.
Neither an actor string nor another agent's agreement authenticates a human.

The Core nonce lookup wrapper supplies the actual company and signed issuer to
`PsqlStore.authorization_nonce_seen`, which queries the same PG effect-claim
ledger. A dependency failure, unknown result, wrong company or missing controller
time budget refuses; no separate nonce set/cache or default-false fallback is
used. Current policy and expiry are checked for every attempt, including a
business retry. An old allowed result is not a cached bearer authorization.

`AuthorizedAttempt` records ephemeral verified bindings only. It neither
consumes authority nor applies a business effect. The future product operation
must atomically claim `(company, admitted issuer, nonce)` with the exact business
operation and transaction outcome, enforce current expected versions and expiry,
and preserve failed/ambiguous outcomes. Two read-only preflight successes do
not authorize two effects. Failed/uncertain consumption must not be reset or
automatically retried. Fresh exact authority may recover an existing business
result under its own authorization without a second effect.

No background publication continuation is implemented here. Its protected owner
must recheck the same operation's still-current authority without turning an
external used-nonce replay into an authorized cached read. Publication and its
trusted receipt require the separately admitted S2 boundary. Sensitive Council
source review, actual Runtime/controller admission and real PG race/refusal
proof remain required before A2/A3/A4/A6/A7 or product acceptance can be claimed.

## Integration-draft execution note, November18,2026

The source above is preserved from receipt73f2. Historical ENG-UK-only fixture
wording is superseded by the operator's current Linux qualification route.
The commissioned production03 source gate does not by itself admit a real
PostgreSQL fixture, issuer/role profile, protected publisher or target migration.
Obtain those exact existing owner contracts before the controlled PG entries.
No product tests, builds or installs run on the Mac mini, and private GitHub CI
is not a qualifying route. This draft supplies no new execution authority.
