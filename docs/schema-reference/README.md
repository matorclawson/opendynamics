# Executable predecessor schema reference

`0001_books.sql` and `0002_expenses.sql` expand the `upgrade()` operations, including generated triggers, from the corresponding `src/zeoerp/ledger/migrations/versions/` files at preserved zeoerp head `e6b2a09`. They are a reference for the port, not OpenDynamics migrations. Apply them in order to an empty SQLite database with foreign keys enabled; the files do not manage migration versions or connection settings. The original Alembic migrations remain the provenance source.

SHA-256 of these exact SQL files:

- `0001_books.sql`: `0d3057231d31deb6039ac31c6bb1656858a97786fba0084a3edd2d8c817a9e7f`
- `0002_expenses.sql`: `e6c4f7b55e19f39b578deeb58844a3925b14438143fdf2acbd6a8f2af17d80b7`

These are file fingerprints, not a canonical fingerprint of the resulting SQLite schema. A smoke check on SQLite 3.53.4 applied both files, posted a balanced two-line journal, rejected a direct update to a posted line, and passed `foreign_key_check` and `integrity_check`. This is not a full equivalence or security test.

Run `python3 -m unittest discover -s tests -v` from the repository root for repeatable direct-SQL checks of large integer amounts, rollback on invalid balance, deferred references, company isolation, history immutability, account archival and reversals. These exercise the reference SQL using Python's SQLite library; they do not test a TypeScript port or replace the required full predecessor conformance suite.

The reference stores expense bytes in SQLite and has none of the proposed bank revision, allocation, period lock, outbox, or vault tables. Its expense triggers do not implement all credit and reversal invariants stated in the architecture; service logic and the full predecessor tests must also be studied. Implement and test the complete OpenDynamics schema, migration versioning, fingerprint and direct-SQL protections before treating the M0 gate as met.
