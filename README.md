# OpenDynamics

Local-first accounting and solopreneur OS. AGPL-3.0. Successor to `zeoerp`.

Status: Milestone 0 scaffold. Only `packages/ledger` (integer minor-unit money, balanced journals) and the `packages/extractor` runner interface contain code. `apps/*`, `packages/vault` and `packages/connectors` are placeholders; storage, schema and migration gates are specified in the architecture PR, not implemented here.

The predecessor Python code is preserved unchanged under `legacy/zeoerp-py/` (MIT-derived; see its docs).

## Test
`npm test` (Node >= 24, no dependencies; runs TypeScript via native type stripping).
