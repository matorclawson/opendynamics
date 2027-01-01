# OpenDynamics

Local-first accounting and solopreneur OS. AGPL-3.0. Successor to `zeoerp`.

Status: early M2. A local expense-invoice intake works end to end (add a PDF or image, type and review the values, post, reverse) on a SQLite ledger whose invariants are enforced by the database. Revolut CSV import (column names not yet verified against a real export), confirmed expense categories, and a per-currency expense report with ledger CSV export and a checksummed accountant pack (ZIP with ledger, trial balance, balance sheet, general ledger, originals and unresolved items). Posted invoices can be matched one to one to a bank payment you confirm (same currency, exact amount, no fee). Opening balances (bank and payables, per currency) are entered and reversed under Reports → Trial balance; whole bank outflows can be recorded as paying an opening payable, never more than it. No automatic extraction (the Layer-2 hook has no live runner), bank API, FX, or GST treatment yet. `packages/vault` is a placeholder.

## ZEO client and host candidate

The product is ac.zeo.opendynamics. One Rust executable exposes both agent and host operations. See [engine/README.md](engine/README.md) for the pairing flow, test commands and transition limits. See [deploy/README.md](deploy/README.md) for release and host ownership.

## Run from source
`npm start` (Node >= 24, no dependencies), then open http://localhost:4173. The first start prints a setup code in the terminal: enter it to create the passkey that signs you in from then on. Settings → Security lists the passkeys, where you can add, rename and remove them, change your username, and sign out. If none can be used any more, open `/login/reset` and confirm the code it shows with `npm run opendynamics -- auth reset <code>` on this computer. Uploaded originals are previewed from a second loopback port (4174, `OPENDYNAMICS_PREVIEW_PORT`) so they cannot reach the API. Data goes to `~/Library/Application Support/ac.zeo.opendynamics` on macOS and `~/.local/share/ac.zeo/opendynamics` on Linux (override with `OPENDYNAMICS_DATA`). Books still in `~/.opendynamics` can be backed up in place. Before starting a writable service, run `npm run opendynamics -- migrate-paths`, which backs them up and moves them; originals are stored **unencrypted**. Single user. It answers on loopback only; to serve it from a server behind a proxy, see [deploy/README.md](deploy/README.md).

## Back up
`npm run opendynamics -- backup <new-dir>` copies the database and originals with checksums and verifies the result after stopping the managed service. Keep the service stopped until verification completes. `npm run opendynamics -- verify <dir>` rechecks it; `npm run opendynamics -- restore <dir> <new-data-dir>` restores into an empty folder. Backups are **unencrypted**; keep them somewhere private.

The predecessor Python code is preserved unchanged under `legacy/zeoerp-py/` (MIT-derived; see its docs).

## Test
`npm test` (Node >= 24, no dependencies; runs TypeScript via native type stripping). Rules and pitfalls for contributors are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
