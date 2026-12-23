# Receipt evidence workflow

sow: zeoerp-SOW-02

## Current workflow and boundary

The library preserves original bytes and submission provenance, records versioned
reviewed fields and separate catalogue/duplicate dispositions, freezes an exact
PostgreSQL inventory, and assembles a private candidate accountant bundle.
Publication requests now survive process restarts as immutable database records.
The independently verified output/receipt and structured CLI integration are
still under implementation.

Original documents, proposed fields, review decisions, catalogue verification,
versioned exports and publication receipts are different records. Byte reuse
never establishes a unique economic expense. A changed business request refuses;
a second document with identical bytes remains separately attributable. Unsupported
documents and suspected duplicates need explicit resolution/exclusion. No bank
association, accounting posting, statutory completeness or tax approval follows.

Money uses exact minor units, explicit currency/scale/policy and separate currency
totals, with no implicit FX. Corrections preserve prior values/reasons. Snapshot
records retain the exact selected versions; later corrections create new current
records and cannot mutate an earlier frozen inventory.

## Host admission and database setup

Private operations require an injected `AuthorizationAdapter` with the admitted
Core verifier/decoder, current Runtime policy, server-owned company/action mapping
and read-only nonce lookup against the same company PG ledger used for effects.
Every call, including a business retry or result read, checks current authority.
Consumed or unavailable nonce state refuses. Caller/approver reference strings
are attribution, not authentication. No generic production host or issuer is
created by this library.

`PsqlStore` receives the controller-owned company database and exact installed
`psql` pin. Requests never choose DSN, role, database or original/export/restore
paths. Each call uses `-X`, `ON_ERROR_STOP`, one checked transaction, a bounded
controller budget and a constructed environment without ambient PG credentials.
Values enter fixed SQL through escaped COPY data.

Setup/migrations are explicit controller operations, never business-request side
effects. Schema1 initializes a new company; schemas2–4 add workflow/catalogue and
canonical frozen records. Schema5 adds pending publication requests. Apply each
pinned forward migration from its exact predecessor; no automatic history rewrite
or migration on a business request. This unmerged schema5 implementation was
corrected during fresh synthetic-fixture validation; the failed first fixture was
retained and never upgraded or reset.

## Pending publication requests

`PublicationProposal` binds company/publication identity, exact frozen snapshot
revision, retained-record SHA, proposed output/manifest/package-inventory digests,
independent-expectation and artifact pins, and a bounded output byte count. These
are proposed bytes awaiting independent publisher verification.

`PsqlStore.request_publication` requires action `bundle.publication.request`,
expected version0, matching publication ID and canonical `proposal.payload()`.
The transaction checks the frozen record's actual stored bytes/digest and artifact
pin, then claims authority and records the request, business result and audit
atomically. One request identity binds one frozen snapshot version. Same business
key/payload with fresh authority returns the original result; changed payload or
a competing request for that snapshot refuses.

The result contains `stage: requested`, `complete: false` and
`verification: pending_independent_publisher`. A committed request transaction is
not a committed output publication. The canonical request bytes and their digest
are retained, with database checks against every stored field. Attribution comes
from the admitted attempt. The table rejects update, delete and truncate.

`read_publication_request` requires fresh authority for
`bundle.publication.read`, expected version1, and canonical
`{"publication_revision":1}`. It checks stored bytes before decoding and returns
the pending record. A DB flag, proposed output hash or cached result cannot stand
in for actual output and a qualified protected receipt.

Future building/verification/publication/reconciliation must use the independent
publisher boundary: protected output and receipt capabilities outside product/PG
write roots, independently authored expected scope, still-current exact admission,
immutable commit and reopen/hash checks. The current request API has no receipt
writer, filesystem target or operation that marks a proposal complete.

## Validation and remaining acceptance

Component tests and real PG fixtures cover submission retries/concurrency,
review/catalogue history, seeded-hold resolution, frozen inventory and canonical
publication requests. A separate verifier imports no product modules and checks
a retained synthetic package against four independently authored permitted race
outcomes. Rehashed tampering refuses. A stopped-fixture replay demonstrated that
a later EUR13.00 correction leaves a prior EUR12.50 snapshot unchanged.

These are scoped synthetic component results. They do not establish actual Core
identity, host/UID isolation, protected publication, an authorized product restore,
full A1–A8 qualification, merge, installation or Dreamhuggers acceptance. The
versioned structured CLI, durable later publication stages, protected receipt
integration and product backup/restore remain unfinished. The ENG-UK fixture
results above are historical; use only the currently admitted Linux route. No
customer records or secrets are fixtures.

## Integration-draft execution note, November18,2026

The source above is preserved from receipt73f2. Historical ENG-UK-only fixture
wording is superseded by the operator's current Linux qualification route.
The commissioned production03 source gate does not by itself admit a real
PostgreSQL fixture, issuer/role profile, protected publisher or target migration.
Obtain those exact existing owner contracts before the controlled PG entries.
No product tests, builds or installs run on the Mac mini, and private GitHub CI
is not a qualifying route. This draft supplies no new execution authority.

## Controlled PG fixture pins are historical

The controlled entries do not qualify this integration head. In particular,
verify_retained_candidate.py retains historical source head1ae64f5a;
expected_pg_snapshot04.py retains historical artifact282358f5; and
pg_publication_request_entry.py retains historical inventory22fd8934 and
expectations e3b2ba31. Keep those immutable fixtures as history. A future PG
qualification needs an independently reviewed binding to its actual source,
artifact, oracle, target roles and admitted run; neither updated code nor the
source/component gate supplies that binding. No historical pin is replaced here.
