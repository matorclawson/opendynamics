"""Posted expense views and a private accountant handoff export."""

import csv
import io
import json
import zipfile
from collections import defaultdict
from datetime import date

from .expenses import ExpenseBook, Review
from .exports import _text, write_trial_balance
from .service import _activity, _company, trial_balance_on
from .store import BooksError


def _csv(headers, rows) -> str:
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(headers)
    writer.writerows(rows)
    return output.getvalue()


def _expenses_on(connection, company: str, start: date, end: date):
    return connection.exec_driver_sql("""
        WITH RECURSIVE linked(company_id, entry_id, document_id) AS (
            SELECT company_id, entry_id, document_id FROM expense_posting WHERE company_id = ?
            UNION ALL
            SELECT entry.company_id, entry.id, linked.document_id
            FROM linked
            JOIN journal_entry AS entry
              ON entry.company_id = linked.company_id AND entry.reverses_id = linked.entry_id
        )
        SELECT linked.document_id, entry.id AS entry_id, entry.accounting_date, entry.sequence,
               line.account_id, account.name AS category, line.side, line.currency, line.scale,
               line.amount, line.base_amount, review.payload
        FROM linked
        JOIN journal_entry AS entry ON entry.company_id = linked.company_id AND entry.id = linked.entry_id
        JOIN journal_line AS line ON line.company_id = entry.company_id AND line.entry_id = entry.id
        JOIN account ON account.company_id = line.company_id AND account.id = line.account_id
        JOIN expense_posting AS posting
          ON posting.company_id = linked.company_id AND posting.document_id = linked.document_id
        JOIN expense_review AS review
          ON review.company_id = posting.company_id AND review.document_id = posting.document_id
         AND review.version = posting.version
        WHERE account.type = 'expense' AND entry.accounting_date BETWEEN ? AND ?
        ORDER BY entry.accounting_date, entry.sequence, line.number
    """, (company, start.isoformat(), end.isoformat())).mappings()


def _positions_on(connection, company: str, start: date, end: date) -> list[dict]:
    result = []
    for record in _expenses_on(connection, company, start, end):
        values = dict(record)
        review = Review.model_validate_json(values.pop("payload"))
        values["vendor"] = review.vendor
        values["invoice_number"] = review.invoice_number
        multiplier = 1 if values.pop("side") == "debit" else -1
        values["amount"] *= multiplier
        values["base_amount"] *= multiplier
        result.append(values)
    return result


def _dates(start: date, end: date) -> None:
    if end < start:
        raise BooksError("The end date must be on or after the start date")


def expense_report(book: ExpenseBook, company: str, start: date, end: date) -> dict:
    _dates(start, end)
    with book.store.transaction() as connection:
        selected = _company(connection, company)
        rows = _positions_on(connection, company, start, end)
        unresolved = [row for row in book._list_on(connection, company) if row["state"] in ("pending", "duplicate")]
    totals: defaultdict[tuple[str, str, str, str], int] = defaultdict(int)
    originals: defaultdict[tuple[str, str, str, str, str, int], int] = defaultdict(int)
    for row in rows:
        key = (row["account_id"], row["category"], row["vendor"], row["accounting_date"][:7])
        totals[key] += row["base_amount"]
        originals[(*key, row["currency"], row["scale"])] += row["amount"]
    return {"company": selected, "rows": rows, "base": dict(totals), "original": dict(originals), "pending": unresolved}


def expense_csv(report: dict) -> str:
    company = report["company"]
    rows = []
    for row in report["rows"]:
        rows.append((
            _text(company.id), row["accounting_date"], row["sequence"], row["entry_id"], row["document_id"],
            _text(row["account_id"]), _text(row["category"]), _text(row["vendor"]), _text(row["invoice_number"]),
            row["currency"], row["scale"], row["amount"], company.base_currency, company.base_scale, row["base_amount"],
        ))
    return _csv((
        "company_id", "accounting_date", "sequence", "entry_id", "document_id", "expense_account", "category",
        "vendor", "invoice_number", "currency", "scale", "expense_minor", "base_currency", "base_scale",
        "expense_base_minor",
    ), rows)


def _documents_csv(documents) -> str:
    return _csv((
        "document_id", "hash_sha256", "received_at", "state", "extraction_state", "review_version",
        "entry_id", "vendor", "invoice_number", "dismissal_reason",
    ), (
        (
            row["id"], row["sha256"], row["received_at"], row["state"], row["extraction"].state,
            row["version"] or "", row["entry_id"] or "", _text(row["review"].vendor) if row["review"] else "",
            _text(row["review"].invoice_number) if row["review"] else "", _text(row["dismissal_reason"] or ""),
        )
        for row in documents
    ))


def accountant_package(book: ExpenseBook, company: str, start: date, end: date) -> bytes:
    """Export a committed books snapshot, with explicit remaining handoff facts."""
    _dates(start, end)
    with book.store.transaction() as connection:
        balance = trial_balance_on(connection, company, end)
        documents = book._list_on(connection, company)
        expenses = _positions_on(connection, company, start, end)
        postings = _csv((
            "entry_id", "accounting_date", "sequence", "line", "account_id", "description", "reverses_id",
            "side", "currency", "scale", "amount_minor", "base_currency", "base_scale", "base_minor",
        ), (
            (
                _text(header["entry_id"]), header["accounting_date"], header["sequence"], line.number,
                _text(line.account_id), _text(header["description"]), _text(header["reverses_id"] or ""),
                line.side, line.currency, line.scale, line.amount, balance.company.base_currency,
                balance.company.base_scale, line.base_amount,
            )
            for header, line in _activity(connection, company, end)
            if header["accounting_date"] >= start.isoformat()
        ))
    trial = io.StringIO(newline="")
    write_trial_balance(balance, trial)
    checklist = {
        "schema": "zeoerp_accountant_handoff_v1",
        "company_id": company,
        "period_start": start.isoformat(),
        "period_end": end.isoformat(),
        "base_currency": balance.company.base_currency,
        "base_scale": balance.company.base_scale,
        "documents_pending": sum(row["state"] in ("pending", "duplicate") for row in documents),
        "status": "owner_and_accountant_review_required",
        "owner_to_supply_privately": [
            "Confirm official company identity, financial year end and filing calendar.",
            "Reconcile books to opening balances, statements and outstanding invoices.",
            "Provide relevant registers, prior filings and signed company approvals to the accountant.",
        ],
        "accountant_to_confirm": [
            "Review reconciliations, closing adjustments and final statements.",
            "Determine filing and audit requirements, exemptions and financial-statement format.",
        ],
        "filing": "An authorized officer handles any submission after review.",
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, mode="w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("checklist.json", json.dumps(checklist, ensure_ascii=False, indent=2) + "\n")
        archive.writestr("trial-balance.csv", trial.getvalue())
        archive.writestr("journal.csv", postings)
        archive.writestr("expense-activity.csv", expense_csv({"company": balance.company, "rows": expenses}))
        archive.writestr("document-register.csv", _documents_csv(documents))
    return output.getvalue()
