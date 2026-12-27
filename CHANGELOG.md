# Changelog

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
