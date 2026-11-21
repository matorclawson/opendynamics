"""Immutable expense reviews and their atomic connection to company journals."""

from datetime import date
from hashlib import sha256
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import Field, model_validator
from sqlalchemy.exc import IntegrityError

from .expense_pdf import MAX_DOCUMENT_BYTES, Extraction, extract, media_type
from .models import AccountingDate, Currency, EntryRequest, Identifier, JournalEntry, Label, LedgerModel
from .models import MAX_MINOR, MinorAmount, Scale
from .service import _account, _company, _entry, _now, post_in_transaction
from .store import BooksError, LedgerStore

NonnegativeAmount = Annotated[int, Field(strict=True, ge=0, le=MAX_MINOR)]


class ReviewedLine(LedgerModel):
    description: Label
    quantity: Label | None = None
    net: NonnegativeAmount | None = None


class Review(LedgerModel):
    extraction_version: int = Field(ge=1, strict=True)
    kind: Literal["invoice", "credit"] = "invoice"
    vendor: Label
    invoice_number: Label
    accounting_date: AccountingDate
    currency: Currency
    scale: Scale
    net: NonnegativeAmount | None = None
    tax: NonnegativeAmount | None = None
    total: MinorAmount
    lines: tuple[ReviewedLine, ...] = Field(default=(), max_length=250)
    expense_account: Identifier
    counter_account: Identifier
    original_invoice: Label | None = None
    base_total: MinorAmount | None = None
    valuation_note: Label | None = None
    review_note: Label | None = None

    @model_validator(mode="after")
    def validate_review(self) -> "Review":
        if self.kind == "credit" and self.original_invoice is None:
            raise ValueError("A credit note needs the original invoice number")
        if self.kind == "invoice" and self.original_invoice is not None:
            raise ValueError("Only a credit note can link an original invoice")
        if self.net is not None and self.tax is not None and self.net + self.tax != self.total:
            raise ValueError("Reviewed net plus tax must equal total")
        if self.expense_account == self.counter_account:
            raise ValueError("Select two different accounts")
        if self.net is not None and self.lines and all(line.net is not None for line in self.lines):
            if sum(line.net for line in self.lines if line.net is not None) != self.net:
                raise ValueError("Reviewed line totals must match net")
        return self


def _key(value: str) -> str:
    return " ".join(value.casefold().split())


def _one(connection, sql: str, *params):
    return connection.exec_driver_sql(sql, params).mappings().first()


def _document(connection, company: str, document: str, *, include_content: bool = False):
    columns = "*, length(content) AS size" if include_content else (
        "company_id, id, sha256, media_type, received_at, length(content) AS size"
    )
    row = _one(connection, f"SELECT {columns} FROM expense_document WHERE company_id = ? AND id = ?", company, document)
    if row is None:
        raise BooksError("Unknown expense document in this company")
    return row


def _latest(connection, table: Literal["expense_extraction", "expense_review"], company: str, document: str):
    return _one(connection, f"""
        SELECT * FROM {table} WHERE company_id = ? AND document_id = ?
        ORDER BY version DESC LIMIT 1
    """, company, document)


def _posting(connection, company: str, document: str):
    return _one(connection, "SELECT * FROM expense_posting WHERE company_id = ? AND document_id = ?", company, document)


def _dismissal(connection, company: str, document: str):
    return _one(connection, "SELECT * FROM expense_dismissal WHERE company_id = ? AND document_id = ?", company, document)


def _ensure_pending(connection, company: str, document: str) -> None:
    if _posting(connection, company, document) or _dismissal(connection, company, document):
        raise BooksError("This document already has a recorded outcome")


def _business_key(connection, company: str, kind: str, vendor: str, number: str):
    return _one(connection, """
        SELECT * FROM expense_posting
        WHERE company_id = ? AND kind = ? AND vendor_key = ? AND number_key = ?
    """, company, kind, _key(vendor), _key(number))


def _add_extraction(connection, company: str, document: str, result: Extraction) -> None:
    previous = _latest(connection, "expense_extraction", company, document)
    version = 1 if previous is None else previous["version"] + 1
    connection.exec_driver_sql(
        "INSERT INTO expense_extraction VALUES (?, ?, ?, ?, ?)",
        (company, document, version, result.model_dump_json(), _now()),
    )


def _report_row(connection, document):
    company, identifier = document["company_id"], document["id"]
    extraction = _latest(connection, "expense_extraction", company, identifier)
    saved = _latest(connection, "expense_review", company, identifier)
    review = Review.model_validate_json(saved["payload"]) if saved else None
    posting = _posting(connection, company, identifier)
    dismissed = _dismissal(connection, company, identifier)
    state = "pending"
    if posting:
        state = "posted"
    elif dismissed:
        state = "dismissed"
    elif review and _business_key(connection, company, review.kind, review.vendor, review.invoice_number):
        state = "duplicate"
    sources = connection.exec_driver_sql(
        "SELECT label, received_at FROM expense_source WHERE company_id = ? AND document_id = ? ORDER BY received_at, id",
        (company, identifier),
    ).mappings()
    return {
        **dict(document), "state": state, "sources": [dict(source) for source in sources],
        "extraction": Extraction.model_validate_json(extraction["result"]) if extraction else None,
        "extraction_version": extraction["version"] if extraction else None,
        "extracted_at": extraction["extracted_at"] if extraction else None,
        "review": review, "version": saved["version"] if saved else None,
        "reviewed_at": saved["reviewed_at"] if saved else None,
        "entry_id": posting["entry_id"] if posting else None,
        "dismissal_reason": dismissed["reason"] if dismissed else None,
    }


def _journal(connection, company: str, entry_id: str) -> JournalEntry:
    return _entry(connection, _one(
        connection, "SELECT * FROM journal_entry WHERE company_id = ? AND id = ?", company, entry_id,
    ))


class ExpenseBook:
    def __init__(self, store: LedgerStore):
        self.store = store

    def import_document(self, company: str, label: Label, content: bytes) -> tuple[str, bool]:
        if not 1 <= len(content) <= MAX_DOCUMENT_BYTES:
            raise BooksError("Upload between 1 byte and 8 MiB")
        with self.store.transaction() as connection:
            _company(connection, company)
        media = media_type(content)
        digest = sha256(content).hexdigest()
        # Compute proposals before taking the write lock. The second lookup
        # in the locked transaction decides which import owns the original.
        with self.store.transaction() as connection:
            existing = _one(
                connection, "SELECT id FROM expense_document WHERE company_id = ? AND sha256 = ?", company, digest,
            )
        result = None if existing else extract(content, media)
        with self.store.transaction(write=True) as connection:
            row = _one(
                connection, "SELECT id FROM expense_document WHERE company_id = ? AND sha256 = ?", company, digest,
            )
            received = _now()
            document = row["id"] if row else uuid4().hex
            if row is None:
                connection.exec_driver_sql("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                           (company, document, digest, media, content, received))
                assert result is not None
                _add_extraction(connection, company, document, result)
            connection.exec_driver_sql("INSERT INTO expense_source VALUES (?, ?, ?, ?, ?)",
                                       (company, document, uuid4().hex, label, received))
            return document, row is not None

    def inspect(self, company: str, document: str) -> dict:
        with self.store.transaction() as connection:
            return _report_row(connection, _document(connection, company, document))

    def original(self, company: str, document: str) -> tuple[str, bytes]:
        with self.store.transaction() as connection:
            row = _document(connection, company, document, include_content=True)
            return row["media_type"], row["content"]

    def list(self, company: str) -> list[dict]:
        with self.store.transaction() as connection:
            _company(connection, company)
            return self._list_on(connection, company)

    @staticmethod
    def _list_on(connection, company: str) -> list[dict]:
        rows = connection.exec_driver_sql("""
            SELECT company_id, id, sha256, media_type, received_at, length(content) AS size
            FROM expense_document WHERE company_id = ? ORDER BY received_at DESC, id
        """, (company,)).mappings()
        return [_report_row(connection, row) for row in rows]

    def retry_extraction(self, company: str, document: str) -> None:
        media, original = self.original(company, document)
        result = extract(original, media)
        with self.store.transaction(write=True) as connection:
            _ensure_pending(connection, company, document)
            _add_extraction(connection, company, document, result)

    def save_review(self, company: str, document: str, previous: int, review: Review) -> int:
        with self.store.transaction(write=True) as connection:
            _document(connection, company, document)
            _ensure_pending(connection, company, document)
            extraction = _latest(connection, "expense_extraction", company, document)
            saved = _latest(connection, "expense_review", company, document)
            version = saved["version"] if saved else 0
            if review.extraction_version != extraction["version"] or version != previous:
                raise BooksError("The review or extraction changed. Reload and review again.")
            proposed = Extraction.model_validate_json(extraction["result"])
            if proposed.issues and not review.review_note:
                raise BooksError("Explain how you resolved the extraction issues")
            _account(connection, company, review.expense_account)
            _account(connection, company, review.counter_account)
            connection.exec_driver_sql("INSERT INTO expense_review VALUES (?, ?, ?, ?, ?, ?)", (
                company, document, version + 1, review.extraction_version, review.model_dump_json(), _now(),
            ))
            return version + 1

    def dismiss(self, company: str, document: str, reason: Label) -> None:
        with self.store.transaction(write=True) as connection:
            _document(connection, company, document)
            _ensure_pending(connection, company, document)
            connection.exec_driver_sql("INSERT INTO expense_dismissal VALUES (?, ?, ?, ?)",
                                       (company, document, reason, _now()))

    def confirm(self, company: str, document: str, version: int, original_hash: str) -> JournalEntry:
        try:
            with self.store.transaction(write=True) as connection:
                original = _document(connection, company, document)
                if original["sha256"] != original_hash:
                    raise BooksError("The confirmed original hash does not match")
                if posted := _posting(connection, company, document):
                    if posted["version"] != version:
                        raise BooksError("This document already posted from a different review")
                    return _journal(connection, company, posted["entry_id"])
                _ensure_pending(connection, company, document)
                saved = _latest(connection, "expense_review", company, document)
                if saved is None or saved["version"] != version:
                    raise BooksError("Confirm the latest exact review version")
                extraction = _latest(connection, "expense_extraction", company, document)
                if saved["extraction_version"] != extraction["version"]:
                    raise BooksError("The extraction changed. Save a new review before confirming.")
                review = Review.model_validate_json(saved["payload"])
                journal, credited_document = self._post_review(connection, company, document, version, review)
                connection.exec_driver_sql("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", (
                    company, document, original_hash, version, journal.id, review.kind,
                    _key(review.vendor), _key(review.invoice_number), credited_document,
                ))
                return journal
        except IntegrityError as error:
            raise BooksError(str(error.orig)) from error

    @staticmethod
    def _post_review(connection, company: str, document: str, version: int, review: Review):
        if _business_key(connection, company, review.kind, review.vendor, review.invoice_number):
            raise BooksError("Duplicate vendor and document number. Keep the original and dismiss this duplicate.")
        expense = _account(connection, company, review.expense_account)
        counter = _account(connection, company, review.counter_account)
        if expense.type != "expense" or counter.type not in ("asset", "liability"):
            raise BooksError("Select an expense account and an asset or liability counter-account")
        credit = review.kind == "credit"
        reference = _credit_reference(connection, company, review) if credit else None
        key = f"expense.{document}"
        if _one(connection, "SELECT id FROM journal_entry WHERE company_id = ? AND request_key = ?", company, key):
            raise BooksError("A journal already uses this expense request key")
        debit, credit_account = (counter.id, expense.id) if credit else (expense.id, counter.id)
        common = dict(currency=review.currency, scale=review.scale, amount=review.total, base_amount=review.base_total)
        request = EntryRequest(
            request_key=key, accounting_date=review.accounting_date,
            description=f"{'Credit' if credit else 'Expense'} {review.invoice_number[:200]} — {review.vendor[:200]} (review {version})",
            currency=review.currency, scale=review.scale, valuation_note=review.valuation_note,
            lines=(
                {"account_id": debit, "side": "debit", **common},
                {"account_id": credit_account, "side": "credit", **common},
            ),
        )
        return post_in_transaction(connection, company, request), reference


def _credit_reference(connection, company: str, review: Review) -> str:
    assert review.original_invoice is not None
    original = _business_key(connection, company, "invoice", review.vendor, review.original_invoice)
    if original is None:
        raise BooksError("Credit note must identify a posted invoice from this vendor")
    prior = _journal(connection, company, original["entry_id"])
    if (prior.currency, prior.scale, prior.lines[0].account_id, prior.lines[1].account_id) != (
        review.currency, review.scale, review.expense_account, review.counter_account,
    ) or review.accounting_date < prior.accounting_date:
        raise BooksError("The credit must match the invoice accounts and currency and cannot predate it")
    if _one(connection, "SELECT id FROM journal_entry WHERE company_id = ? AND reverses_id = ?", company, prior.id):
        raise BooksError("The original invoice was reversed")
    credited = connection.exec_driver_sql("""
        SELECT line.amount
        FROM expense_posting AS posting
        JOIN journal_line AS line ON line.company_id = posting.company_id AND line.entry_id = posting.entry_id
        WHERE posting.company_id = ? AND posting.original_document_id = ? AND line.number = 1
    """, (company, original["document_id"])).scalars()
    if sum(credited) + review.total > prior.lines[0].amount:
        raise BooksError("Credit notes cannot exceed the original invoice amount")
    return original["document_id"]
