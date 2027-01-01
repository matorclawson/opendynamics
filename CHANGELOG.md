# Changelog

All notable changes to this project are listed here, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
format. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Native cutover review

- Compile all browser modules from strict TypeScript. Add isolated Rust loopback and passkey contract checks.
- Pin version reads to one snapshot and index bearer sessions and document references.
- Require one pack v2 signature. Coordinate host and client rollout. Non-pack responses retain their existing protocol.
- Stream complete settlement review v4 as NDJSON. This changes the preview output contract. Reject ambiguous large posting integers.
- Preserve unknown fees for PENDING and REVERTED rows and reject other missing fees. Cache verified fee evidence and batch bank history reads.
- Separate socket handling from export staging and the SQLite writer in the native fixture. Batch durable nonce claims, lock credentials and recover unfinished resets at startup.
- Defer server imports on the source CLI refusal and reset paths. Add the native route checklist, crash tests and Linux isolation harness.
- Validate accounting responses in the browser and preserve large revision counters.
- Exercise persistent credential counters, recovery, signed posting, CSV import, receipt replay and pack export in a disposable Rust fixture. Keep the compatibility server as default.
- Rehearse watermark triggers and receipt consolidation on synthetic databases only.

### Changed

- Release backup locks after paired snapshots and cache unchanged book and bank versions.
- Distinguish recurring settlement candidates by date and reject competing edges in review v2.
- Isolate protected challenges, check strict JSON across runtimes and bound concurrent native exports.
- Sign pack length independently of HTTP framing. Upgrade the host before the CLI.


### Bank, export and transport changes

- Add a bank-specific import precondition, a read-only settlement review sourced from SQLite, and a resumable batch transaction experiment.
- Stream ledger CSVs into the ZIP using two ordered cursors and remove per-account file descriptors.
- Require a stopped managed service for backup. Distinguish unsigned gateway failures, bind response metadata to the request payload and authenticate the expected pack digest before writing.


### Agent reliability

- Persist and pin the host signing identity, verify signed CLI responses, and compare host and device fingerprints at pairing. Revoke and re-pair profiles from the earlier preview.
- Replace the server wrapper with the compatibility process under the same PID, verify embedded assets and exclude simultaneous launches for one book.
- Add scoped document and entry preconditions, upload tokens, per-transaction durability checks, paired snapshot fences and required-receipt markers.
- Stage accountant CSV rows on disk. Add offline FX allocation and deterministic fee previews and an isolated monthly projection test.


### Added

- One OpenDynamics Rust entrypoint for host and remote agent commands, machine-readable discovery, device pairing, roles, signed requests, revocation and versioned bookkeeping receipts.
- Owner device screens, offline recovery codes and a fixture-only OpenPassword integration with live SSO disabled.
- ZEO platform manifests, signed bundle dry runs, web update checks, recovery history, Linux and macOS service templates and a gated Nonlinear handoff.
- Regression checks for deployment naming, enrollment, updates, accounting and isolated batching, settlement and retrieval experiments.

### Changed

- Rust exports stage originals on disk. Backups and failed-upgrade recovery include the agent receipt database. Legacy-only books need migration before writable startup.


- Accountant exports now reuse one ledger query and one bank snapshot. Navigation and search now compile from TypeScript.
- Added an offline Rust compatibility build for checking copies of books, backups and accountant exports, with tests for posting, replay and recovery. Node remains the installed engine.
- Corrected the signed installation instructions and made ownership tests portable to user namespaces.

### Added

- A bank payment of money you already owed when the books started can be recorded: on the Bank page press “Pays opening amount owed” on its row. Several payments can pay it down, never beyond it, and each can be undone. Opening balances with payments against them are reversed only after those are undone.
- The accountant pack includes a balance sheet, `balance-sheet.csv`: assets, liabilities and equity per currency as of the end of the period.
- The accountant pack includes a general ledger, `general-ledger.csv`: for each account, the balance brought forward and every line in the period with a running balance.

## [0.1.0-alpha.6] - 2026-12-30

### Added

- Reports → Trial balance has an Opening balances card: enter what the bank held and what you owed suppliers before these books start, per currency, and reverse an entry to correct it.

### Changed

- Settings → Security shows passkeys and your username as rows. Adding or renaming a passkey and editing the username each open a dialog of their own.

### Fixed

- The release build script writes its files when it is run through a symlinked path, such as a macOS temporary folder. It used to exit successfully having written nothing.

## [0.1.0-alpha.5] - 2026-12-29

### Added

- One command, `opendynamics <command>`: `server`, `upgrade`, `migrate-paths`, `auth reset`, `reset-passkeys`, `backup`, `verify` and `restore`. `npm run books` is now `npm run opendynamics`.
- On an installed server, Settings → Updates can install the newest release, after your passkey, and shows the history of upgrades. It needs the two `ac.zeo.opendynamics-upgrade` units in `deploy/`.
- On a server, one command upgrades to the newest verified release, keeps a backup and a history, and puts the old version and books back if the new one does not answer. It works among the books as the service's user, so a link the app plants there reaches nothing of root's, and the backups are root's, out of the app's reach.
- Lost passkeys can be recovered without email at `/login/reset`: confirm the code shown there with `npm run opendynamics -- auth reset <code>` on the machine holding the books (`opendynamics auth reset <code>` on a server), then create a new passkey. It replaces the old ones.
- Settings has a Security page, `/settings/security`: passkeys move there and can be renamed, and you can change the name shown for you. Each change asks for your passkey and is recorded with the passkeys, including which passkey allowed it.

### Changed

- Local books now go under `ac.zeo` (`~/Library/Application Support/ac.zeo.opendynamics` on macOS, `~/.local/share/ac.zeo/opendynamics` on Linux). Books in `~/.opendynamics` are still used, with a notice, until `opendynamics migrate-paths` moves them after a verified backup. It moves nothing while OpenDynamics is running on them.
- The server install names no domain of its own: it installs under the `ac.zeo` layout as `ac.zeo.opendynamics`, your addresses go in `/etc/ac.zeo/opendynamics/env`, and `deploy/README.md` shows how.

## [0.1.0-alpha.4] - not released

### Added

- The books can be served from a server at a public `https` address behind a proxy: set `OPENDYNAMICS_URL` and `OPENDYNAMICS_PREVIEW_URL`, and see `deploy/README.md` for the service, proxy, install and backup steps. Local use is unchanged.
- Sign-in attempts are rate limited when the books are served that way.
- Updates have their own page, `/settings/updates`; `/settings?tab=` addresses lead to the matching page.
- `ROUTES.md` maps every address to the code behind it, and a test keeps the two in step.
- Groundwork for upgrading in place: a verified release can be unpacked beside the installed one. Nothing in the app does this yet.

### Fixed

- The start page shows no old list while it loads or after it fails to, and offers to try again.
- The update check reads every page of releases, so the newest is not missed.
- An answer that is not the server's is reported by its status, not as a parsing error.

## [0.1.0-alpha.3] - not released

### Added

- `/activity` is the start page: what waits for you, also readable as `zeo.activity/v1`.
- Settings lists, adds and removes passkeys, and signs out.
- Settings → Updates checks the latest release's signed manifest and installs nothing. No release key is pinned yet, so it reports that and asks nothing.
- `scripts/build-release.ts` builds a signed source archive and `MANIFEST.json` for whoever holds the release key.

### Changed

- **Sign-in is now required.** The first start prints a setup code in the terminal to create a passkey; open `http://localhost:4173`. This applies to `npm run demo` too. `npm start -- reset-passkeys` if the passkey is lost.

## [0.1.0-alpha.2] - 2026-12-27

### Changed

- ZEO v1.2 interface: shared shell, rail and switches; Inbox opens on what is left to do.
- Posting saves what is on screen, then confirms and posts.
- A known supplier brings currency and category; bank wording brings its category, with one confirmation for all suggestions.
- A bank row offers the invoice it pays; "Paid in advance" is an action on the row; an advance is applied with one button.
- A credit note's invoice is found by typing.
- The original can be zoomed in place.
- Long lists draw a page at a time.
- `npm run demo` starts on 1,000 synthetic invoices.

## [0.1.0-alpha.1] - 2026-12-26

First versioned pre-release. A local, single-owner app.

### Added

- Upload a supplier invoice (PDF or image), review its fields, post it to a double-entry ledger, reverse it.
- Import a Revolut Business CSV export, set expense categories, match payments to invoices.
- Supplier credit notes and supplier advances.
- Opening balances, trial balance and expense report, per currency.
- Backup and restore.
- ZEO v1.2 colour and type tokens, with a token linter.
- `GET /health`, on both the app and the preview port, reports status, version, commit and release time.
