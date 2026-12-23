# OpenDynamics

Local-first accounting and solopreneur OS. AGPL-3.0. Successor to `zeoerp`.

Status: early M1. A local expense-invoice intake works end to end (add a PDF or image, type and review the values, post, reverse) on a SQLite ledger whose invariants are enforced by the database. No automatic extraction, bank connection, FX, credit notes or authentication yet. `packages/vault` and `packages/connectors` are placeholders.

## Run
`npm start` (Node >= 24, no dependencies), then open http://127.0.0.1:4173. Uploaded originals are previewed from a second loopback port (4174, `OPENDYNAMICS_PREVIEW_PORT`) so they cannot reach the API. Data goes to `~/.opendynamics` (override with `OPENDYNAMICS_DATA`); originals are stored **unencrypted**. Single user, loopback only.

The predecessor Python code is preserved unchanged under `legacy/zeoerp-py/` (MIT-derived; see its docs).

## Test
`npm test` (Node >= 24, no dependencies; runs TypeScript via native type stripping).
