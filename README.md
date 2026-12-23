# OpenDynamics

Local-first accounting and solopreneur OS. AGPL-3.0. Successor to `zeoerp`.

Status: early M2. A local expense-invoice intake works end to end (add a PDF or image, type and review the values, post, reverse) on a SQLite ledger whose invariants are enforced by the database. Revolut CSV import (column names not yet verified against a real export), confirmed expense categories, and a per-currency expense report with ledger CSV export and a checksummed accountant pack (ZIP with ledger, trial balance, originals and unresolved items). Posted invoices can be matched one to one to a bank payment you confirm (same currency, exact amount, no fee). No automatic extraction (the Layer-2 hook has no live runner), bank API, FX, GST treatment, credit notes or authentication yet. `packages/vault` is a placeholder.

## Run
`npm start` (Node >= 24, no dependencies), then open http://127.0.0.1:4173. Uploaded originals are previewed from a second loopback port (4174, `OPENDYNAMICS_PREVIEW_PORT`) so they cannot reach the API. Data goes to `~/.opendynamics` (override with `OPENDYNAMICS_DATA`); originals are stored **unencrypted**. Single user, loopback only.

The predecessor Python code is preserved unchanged under `legacy/zeoerp-py/` (MIT-derived; see its docs).

## Test
`npm test` (Node >= 24, no dependencies; runs TypeScript via native type stripping).
