# Local company books

From the repository root after setup, run the ledger CLI with `PYTHONPATH=src .venv/bin/python -m zeoerp.ledger`. Every command requires `--books PATH` before the subcommand. Choose a new SQLite file for books and keep it outside the repository. `init` runs the ledger Alembic migration and is safe to repeat against an initialized books file. SQLite 3.37 or newer is required. Existing commerce and receipt databases have independent formats.

Examples with fictional data follow. Substitute the CLI invocation and selected books path for `ledger`.

```text
ledger init
ledger company-create sample "Sample Company" SGD 2
ledger account-create sample cash 1000 "Cash" asset
ledger account-create sample capital 3000 "Owner capital" equity
ledger post sample opening.json
ledger trial-balance sample --through 2026-11-21
ledger account-ledger sample cash --through 2026-11-21 --format csv
ledger reverse sample ENTRY_ID undo-opening 2026-11-21 "Reverse opening balance"
```

Use `account-rename COMPANY ACCOUNT NAME` to rename an account and `account-archive COMPANY ACCOUNT` to close it to ordinary postings. Archived accounts stay in the reports. Supported types are asset, liability, equity, income, and expense.

Example `opening.json`:

```json
{
  "request_key": "opening",
  "accounting_date": "2026-11-20",
  "description": "Opening balance",
  "currency": "SGD",
  "scale": 2,
  "lines": [
    {"account_id": "cash", "side": "debit", "currency": "SGD", "scale": 2, "amount": 500},
    {"account_id": "capital", "side": "credit", "currency": "SGD", "scale": 2, "amount": 500}
  ]
}
```

Amounts are positive integer minor units. An amount of 500 at scale 2 is 5.00. An entry has between 2 and 1,000 lines, each using the journal currency and scale. Base-currency lines use the same transaction and base amount. Foreign-currency lines require a base amount on every line and a `valuation_note` on the entry. The transaction amounts balance in the journal currency, and the base amounts balance in the company currency. The company base currency and scale are fixed after posting.

A company request key identifies one typed request. Retrying it returns the original entry and sequence. A different payload or operation under that key is a conflict. A reversal has its own request key and copies the original amounts, accounts, and currency units with the opposite sides. It can use accounts archived since the original posting. Give a corrected replacement its own request key.

The database serializes writers before looking up the request key or assigning the next company sequence. Lines use a deferred foreign key to the header, and a trigger checks the lines when the header is inserted. Posted headers and lines are immutable through the database. A failed posting rolls back the entire transaction. Direct SQLite clients must enable foreign key enforcement on each connection.

Trial balance shows cumulative base debits and credits through the inclusive date, with balances expressed as debit minus credit. Account ledger shows dated movements ordered by accounting date, posting sequence, and line number. It displays original debit and credit amounts beside the consolidated base amounts and running base balance. Both reports support JSON and UTF-8 CSV on standard output. CSV uses fixed version 1 headers and integer minor units with currency and scale columns. Text that spreadsheet software could interpret as a formula is escaped with a leading apostrophe.

## Runtime additions

The existing Python 3.12 runtime pins stay in place. The locked ledger additions are [SQLAlchemy 2.1.9](https://pypi.org/project/SQLAlchemy/2.1.9/) and [Alembic 1.20.1](https://pypi.org/project/alembic/1.20.1/), both MIT, plus [Mako 1.4.3](https://pypi.org/project/Mako/1.4.3/) (MIT) and [MarkupSafe 3.0.4](https://pypi.org/project/MarkupSafe/3.0.4/) (BSD-3-Clause). Alembic depends on Mako, which depends on MarkupSafe. Both SQLAlchemy and Alembic use the existing `typing-extensions==4.16.0`. Greenlet belongs to SQLAlchemy's optional async extra, and the ledger uses the synchronous SQLite driver. The lock lists SHA-256 hashes for the published universal or Python 3.12 wheels for these additions.

The expense workspace extends this books schema. See [local expense intake](EXPENSE-INTAKE.md) for setup and reviewed posting, and the [accountant handoff](ACCOUNTANT-HANDOFF.md) for private exports.
