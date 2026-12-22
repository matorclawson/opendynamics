# Executable predecessor schema reference

`0001_books.sql` and `0002_expenses.sql` expand the `upgrade()` operations, including generated triggers, from the corresponding `src/zeoerp/ledger/migrations/versions/` files at preserved zeoerp head `e6b2a09`. They are a reference for the port, not OpenDynamics migrations. Apply them in order to an empty SQLite database with foreign keys enabled; the files do not manage migration versions or connection settings. The original Alembic migrations remain the provenance source.

SHA-256 of these exact SQL files:

- `0001_books.sql`: `0d3057231d31deb6039ac31c6bb1656858a97786fba0084a3edd2d8c817a9e7f`
- `0002_expenses.sql`: `e6c4f7b55e19f39b578deeb58844a3925b14438143fdf2acbd6a8f2af17d80b7`

These are file fingerprints, not a canonical fingerprint of the resulting SQLite schema. A smoke check on SQLite 3.53.4 applied both files, posted a balanced two-line journal, rejected a direct update to a posted line, and passed `foreign_key_check` and `integrity_check`. This is not a full equivalence or security test.

Run `python3 -m unittest discover -s tests -v` from the repository root for repeatable direct-SQL checks of large integer amounts, rollback on invalid balance, deferred references, company isolation, history immutability, account archival and reversals. These exercise the reference SQL using Python's SQLite library; they do not test a TypeScript port or replace the required full predecessor conformance suite.

The suite also characterizes a **known defect**, not desired behavior: with `recursive_triggers=OFF`, an `INSERT OR REPLACE` on an otherwise unreferenced `expense_document` can replace its immutable contents because SQLite does not invoke the implicit delete trigger. Foreign keys are enabled in this reproduction. OpenDynamics must reject conflicting replacement at the database boundary for every immutable table and every unique key, including when recursive triggers are off; test direct `INSERT OR REPLACE` and `UPDATE OR REPLACE` against referenced and unreferenced rows. Do not fix the reference files: they record the predecessor as found.

`0003_candidate_expense_no_replace.sql` is a separate, executable hardening candidate for that predecessor expense schema. Apply it only after the two reference files in an isolated test database. Its insert guards reject conflicts on the six expense tables' primary and alternate unique keys before SQLite can perform a replacement; existing update guards reject `UPDATE OR REPLACE`. The test suite checks those conflicts with recursive triggers off and verifies integrity afterward. It deliberately also aborts conflicting `INSERT OR IGNORE` and UPSERT attempts: application-level idempotency must inspect the existing row and compare the intended operation rather than depend on a silent conflict. This candidate does not implement the new OpenDynamics schema, prove all possible database bypasses, or replace migration and concurrency testing.

Another characterization test inserts a balanced 100-unit invoice journal and a balanced 150-unit credit journal, then links both through expense postings with foreign keys enabled. The predecessor SQL accepts the over-credit: the service-layer family balance check has been bypassed. The candidate replacement guards above do not fix this. The new schema's acceptance suite must reject this transaction and leave neither its journal nor its evidence link committed; it must also cover reversal chains and competing concurrent credits as specified in the architecture.

The reference stores expense bytes in SQLite and has none of the proposed bank revision, allocation, period lock, outbox, or vault tables. Its expense triggers do not implement all credit and reversal invariants stated in the architecture; service logic and the full predecessor tests must also be studied. Implement and test the complete OpenDynamics schema, migration versioning, fingerprint and direct-SQL protections before treating the M0 gate as met.
