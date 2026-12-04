"""Credit limits for expense-linked journal events in the current books transaction."""

from dataclasses import dataclass
from datetime import date

from .store import BooksError


@dataclass(frozen=True)
class Position:
    document_id: str
    amount: int
    active: bool
    last_date: date


def invoice_positions(connection, company: str, document: str) -> tuple[Position, tuple[Position, ...]]:
    rows = connection.exec_driver_sql("""
        WITH RECURSIVE roots AS (
            SELECT document_id, entry_id, kind FROM expense_posting
            WHERE company_id = ? AND (document_id = ? OR original_document_id = ?)
        ), events(document_id, entry_id, depth, event_date) AS (
            SELECT roots.document_id, roots.entry_id, 0, entry.accounting_date
            FROM roots
            JOIN journal_entry AS entry ON entry.company_id = ? AND entry.id = roots.entry_id
            UNION ALL
            SELECT events.document_id, entry.id, events.depth + 1, entry.accounting_date
            FROM events
            JOIN journal_entry AS entry ON entry.company_id = ? AND entry.reverses_id = events.entry_id
        )
        SELECT roots.document_id, roots.kind, line.amount,
               max(events.depth) % 2 AS reversed, max(events.event_date) AS last_date
        FROM roots
        JOIN journal_line AS line ON line.company_id = ? AND line.entry_id = roots.entry_id AND line.number = 1
        JOIN events ON events.document_id = roots.document_id
        GROUP BY roots.document_id, roots.kind, line.amount
    """, (company, document, document, company, company, company)).mappings()
    positions = {
        row["document_id"]: Position(
            row["document_id"], row["amount"], not row["reversed"], date.fromisoformat(row["last_date"]),
        )
        for row in rows
    }
    invoice = positions.pop(document)
    return invoice, tuple(positions.values())


def _check_date(invoice: Position, credits: tuple[Position, ...], event_date: date) -> None:
    if event_date < max(position.last_date for position in (invoice, *credits)):
        raise BooksError("Use a date on or after the latest journal event for this invoice and its credits")


def check_new_credit(connection, company: str, document: str, amount: int, event_date: date) -> None:
    invoice, credits = invoice_positions(connection, company, document)
    _check_date(invoice, credits, event_date)
    if not invoice.active:
        raise BooksError("The original invoice is currently reversed")
    if sum(credit.amount for credit in credits if credit.active) + amount > invoice.amount:
        raise BooksError("Active credit notes cannot exceed the original invoice amount")


def check_expense_reversal(connection, company: str, entry: str, event_date: date) -> None:
    posting = connection.exec_driver_sql("""
        WITH RECURSIVE ancestors(id, reverses_id) AS (
            SELECT id, reverses_id FROM journal_entry WHERE company_id = ? AND id = ?
            UNION ALL
            SELECT parent.id, parent.reverses_id
            FROM journal_entry AS parent
            JOIN ancestors ON parent.id = ancestors.reverses_id
            WHERE parent.company_id = ?
        )
        SELECT posting.document_id, posting.original_document_id
        FROM ancestors
        JOIN expense_posting AS posting ON posting.company_id = ? AND posting.entry_id = ancestors.id
    """, (company, entry, company, company)).mappings().first()
    if posting is None:
        return
    document = posting["document_id"]
    original = posting["original_document_id"]
    invoice, credits = invoice_positions(connection, company, original or document)
    _check_date(invoice, credits, event_date)
    active_total = sum(credit.amount for credit in credits if credit.active)
    if original is None:
        if invoice.active and active_total:
            raise BooksError("Reverse the active credit notes before reversing the invoice")
        return
    credit = next(position for position in credits if position.document_id == document)
    if not credit.active and (not invoice.active or active_total + credit.amount > invoice.amount):
        raise BooksError("Reactivating this credit would exceed the effective invoice balance")
