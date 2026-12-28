# Changelog

## [Unreleased]

### Added

- Lost passkeys can be recovered without email at `/login/reset`: confirm the code shown there with `npm start -- auth reset <code>` on the machine holding the books, then create a new passkey. It replaces the old ones.
- Settings has a Security page, `/settings/security`: passkeys move there and can be renamed, and you can change the name shown for you. Each change asks for your passkey and is recorded with the passkeys, including which passkey allowed it.

## 0.1.0-alpha.3

- **Sign-in is now required.** The first start prints a setup code in the terminal to create a passkey; open `http://localhost:4173`. This applies to `npm run demo` too. `npm start -- reset-passkeys` if the passkey is lost.
- Settings lists, adds and removes passkeys, and signs out.
- `/activity` is the start page: what waits for you, also readable as `zeo.activity/v1`.
- Settings → Updates checks the latest release's signed manifest and installs nothing. No release key is pinned yet, so it reports that and asks nothing.
- `scripts/build-release.ts` builds a signed source archive and `MANIFEST.json` for whoever holds the release key.

## 0.1.0-alpha.2

- ZEO v1.2 interface: shared shell, rail and switches; Inbox opens on what is left to do.
- Posting saves what is on screen, then confirms and posts.
- A known supplier brings currency and category; bank wording brings its category, with one confirmation for all suggestions.
- A bank row offers the invoice it pays; "Paid in advance" is an action on the row; an advance is applied with one button.
- A credit note's invoice is found by typing.
- The original can be zoomed in place.
- Long lists draw a page at a time.
- `npm run demo` starts on 1,000 synthetic invoices.

## 0.1.0-alpha.1

First versioned pre-release. A local, single-owner app.

- Upload a supplier invoice (PDF or image), review its fields, post it to a double-entry ledger, reverse it.
- Import a Revolut Business CSV export, set expense categories, match payments to invoices.
- Supplier credit notes and supplier advances.
- Opening balances, trial balance and expense report, per currency.
- Backup and restore.
- ZEO v1.2 colour and type tokens, with a token linter.
- `GET /health`, on both the app and the preview port, reports status, version, commit and release time.
