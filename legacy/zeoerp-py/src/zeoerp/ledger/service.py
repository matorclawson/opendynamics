"""Account management and atomic journal posting for company books."""

import hashlib
import json
from collections import defaultdict
from datetime import UTC, date, datetime
from pathlib import Path
from uuid import uuid4

from sqlalchemy import and_, func, select
from sqlalchemy.exc import IntegrityError

from .expense_balance import check_expense_reversal
from .models import (
    Account, AccountDraft, AccountLedger, AccountMovement, AccountTotal, Company, EntryRequest,
    JournalEntry, JournalLine, ReversalRequest, Side, TrialBalance,
)
from .store import BooksError, LedgerStore, accounts, companies, entries, lines


class PostingConflict(BooksError):
    """A request key or original entry has already been used."""


def _digest(kind: str, request: EntryRequest | ReversalRequest) -> str:
    payload = {"operation": kind, "request": request.model_dump(mode="json")}
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds")


def _company(connection, company_id: str) -> Company:
    row = connection.execute(select(companies).where(companies.c.id == company_id)).mappings().first()
    if row is None:
        raise BooksError("Unknown company")
    return Company.model_validate(dict(row))


def _account(connection, company_id: str, account_id: str) -> Account:
    row = connection.execute(select(accounts).where(
        accounts.c.company_id == company_id, accounts.c.id == account_id,
    )).mappings().first()
    if row is None:
        raise BooksError("Unknown account in this company")
    return Account.model_validate(dict(row))


def _entry(connection, header) -> JournalEntry:
    saved = connection.execute(select(
        lines.c.number, lines.c.account_id, lines.c.currency, lines.c.scale,
        lines.c.side, lines.c.amount, lines.c.base_amount,
    ).where(
        lines.c.company_id == header["company_id"], lines.c.entry_id == header["id"],
    ).order_by(lines.c.number)).mappings()
    return JournalEntry.model_validate({**header, "lines": [dict(row) for row in saved]})


def _retry(connection, company_id: str, key: str, digest: str) -> JournalEntry | None:
    header = connection.execute(select(entries).where(
        entries.c.company_id == company_id, entries.c.request_key == key,
    )).mappings().first()
    if header is None:
        return None
    if header["payload_digest"] != digest:
        raise PostingConflict("Request key is already bound to a different operation or payload")
    return _entry(connection, header)


def _insert_entry(connection, header: dict, journal_lines: tuple[JournalLine, ...]) -> JournalEntry:
    company_id = header["company_id"]
    header["id"] = uuid4().hex
    header["posted_at"] = _now()
    header["sequence"] = connection.scalar(select(
        func.coalesce(func.max(entries.c.sequence), 0),
    ).where(entries.c.company_id == company_id)) + 1
    connection.execute(lines.insert(), [
        {**line.model_dump(mode="json"), "company_id": company_id, "entry_id": header["id"]}
        for line in journal_lines
    ])
    connection.execute(entries.insert().values(**header))
    return JournalEntry.model_validate({**header, "lines": journal_lines})


def _balanced_lines(company: Company, request: EntryRequest) -> tuple[JournalLine, ...]:
    same_currency = request.currency == company.base_currency
    if same_currency and (request.scale != company.base_scale or request.valuation_note is not None):
        raise BooksError("Base-currency entries use the company scale and require no valuation note")
    if not same_currency and request.valuation_note is None:
        raise BooksError("Foreign-currency entries require a valuation note")
    totals: defaultdict[Side, int] = defaultdict(int)
    base_totals: defaultdict[Side, int] = defaultdict(int)
    journal_lines = []
    for number, draft in enumerate(request.lines, start=1):
        if (draft.currency, draft.scale) != (request.currency, request.scale):
            raise BooksError("Every line must use the journal currency and scale")
        base = draft.base_amount
        if same_currency:
            if base is not None and base != draft.amount:
                raise BooksError("Base-currency amounts must match the transaction amounts")
            base = draft.amount
        elif base is None:
            raise BooksError("Every foreign-currency line requires an explicit base amount")
        journal_lines.append(JournalLine(**draft.model_dump(exclude={"base_amount"}), number=number, base_amount=base))
        totals[draft.side] += draft.amount
        base_totals[draft.side] += base
    if totals[Side.DEBIT] != totals[Side.CREDIT] or base_totals[Side.DEBIT] != base_totals[Side.CREDIT]:
        raise BooksError("Journal debit and credit totals must balance in both units")
    return tuple(journal_lines)


def post_in_transaction(connection, company_id: str, request: EntryRequest) -> JournalEntry:
    """Post using a caller-owned, already locked books transaction."""
    digest = _digest("post", request)
    if previous := _retry(connection, company_id, request.request_key, digest):
        return previous
    company = _company(connection, company_id)
    journal_lines = _balanced_lines(company, request)
    return _insert_entry(connection, {
        **request.model_dump(mode="json", exclude={"lines"}),
        "company_id": company.id, "payload_digest": digest, "reverses_id": None,
        "base_currency": company.base_currency, "base_scale": company.base_scale,
    }, journal_lines)


class Ledger:
    def __init__(self, path: str | Path):
        self.store = LedgerStore(path)

    def initialize(self) -> None:
        self.store.initialize()

    def create_company(self, company: Company) -> Company:
        try:
            with self.store.transaction(write=True) as connection:
                connection.execute(companies.insert().values(**company.model_dump()))
        except IntegrityError as error:
            raise BooksError(str(error.orig)) from error
        return company

    def create_account(self, company_id: str, draft: AccountDraft) -> Account:
        account = Account(**draft.model_dump(), company_id=company_id)
        try:
            with self.store.transaction(write=True) as connection:
                _company(connection, company_id)
                connection.execute(accounts.insert().values(**account.model_dump(mode="json")))
        except IntegrityError as error:
            raise BooksError(str(error.orig)) from error
        return account

    def rename_account(self, company_id: str, account_id: str, name: str) -> Account:
        with self.store.transaction(write=True) as connection:
            current = _account(connection, company_id, account_id)
            renamed = Account.model_validate({**current.model_dump(), "name": name})
            connection.execute(accounts.update().where(
                accounts.c.company_id == company_id, accounts.c.id == account_id,
            ).values(name=renamed.name))
            return renamed

    def archive_account(self, company_id: str, account_id: str) -> Account:
        with self.store.transaction(write=True) as connection:
            current = _account(connection, company_id, account_id)
            if current.archived_at is None:
                connection.execute(accounts.update().where(
                    accounts.c.company_id == company_id, accounts.c.id == account_id,
                ).values(archived_at=_now()))
                return _account(connection, company_id, account_id)
            return current

    def post(self, company_id: str, request: EntryRequest) -> JournalEntry:
        try:
            with self.store.transaction(write=True) as connection:
                return post_in_transaction(connection, company_id, request)
        except IntegrityError as error:
            raise BooksError(str(error.orig)) from error

    def reverse(self, company_id: str, request: ReversalRequest) -> JournalEntry:
        digest = _digest("reverse", request)
        with self.store.transaction(write=True) as connection:
            if previous := _retry(connection, company_id, request.request_key, digest):
                return previous
            original = connection.execute(select(entries).where(
                entries.c.company_id == company_id, entries.c.id == request.original_id,
            )).mappings().first()
            if original is None:
                raise BooksError("Unknown original entry in this company")
            if request.accounting_date < date.fromisoformat(original["accounting_date"]):
                raise BooksError("A reversal cannot predate its original")
            if connection.scalar(select(entries.c.id).where(
                entries.c.company_id == company_id, entries.c.reverses_id == request.original_id,
            )) is not None:
                raise PostingConflict("Original entry already has a reversal")
            check_expense_reversal(connection, company_id, request.original_id, request.accounting_date)
            journal_lines = tuple(
                line.model_copy(update={"side": line.side.opposite()}) for line in _entry(connection, original).lines
            )
            return _insert_entry(connection, {
                **request.model_dump(mode="json", exclude={"original_id"}),
                "company_id": company_id, "payload_digest": digest, "reverses_id": request.original_id,
                **{key: original[key] for key in ("currency", "scale", "base_currency", "base_scale", "valuation_note")},
            }, journal_lines)

    def trial_balance(self, company_id: str, through: date) -> TrialBalance:
        with self.store.transaction() as connection:
            return trial_balance_on(connection, company_id, through)

    def account_ledger(self, company_id: str, account_id: str, through: date) -> AccountLedger:
        with self.store.transaction() as connection:
            company = _company(connection, company_id)
            account = _account(connection, company_id, account_id)
            running = 0
            movements = []
            for header, line in _activity(connection, company_id, through, account_id):
                running += line.base_amount if line.side == Side.DEBIT else -line.base_amount
                movements.append(AccountMovement(**header, line=line, running_base=running))
            return AccountLedger(company=company, account=account, through=through, movements=tuple(movements))


def trial_balance_on(connection, company_id: str, through: date) -> TrialBalance:
    company = _company(connection, company_id)
    totals: defaultdict[tuple[str, Side], int] = defaultdict(int)
    for _, line in _activity(connection, company_id, through):
        totals[line.account_id, line.side] += line.base_amount
    report = []
    rows = connection.execute(select(accounts).where(
        accounts.c.company_id == company_id,
    ).order_by(accounts.c.code)).mappings()
    for row in rows:
        account = Account.model_validate(dict(row))
        debit = totals[account.id, Side.DEBIT]
        credit = totals[account.id, Side.CREDIT]
        report.append(AccountTotal(account=account, debit_base=debit, credit_base=credit, balance_base=debit - credit))
    return TrialBalance(
        company=company, through=through, accounts=tuple(report),
        debit_base=sum(row.debit_base for row in report), credit_base=sum(row.credit_base for row in report),
    )


def _activity(connection, company_id: str, through: date, account_id: str | None = None):
    statement = select(
        entries.c.id.label("entry_id"), entries.c.accounting_date, entries.c.description,
        entries.c.sequence, entries.c.reverses_id,
        lines.c.number, lines.c.account_id, lines.c.currency, lines.c.scale,
        lines.c.side, lines.c.amount, lines.c.base_amount,
    ).select_from(entries.join(lines, and_(
        entries.c.company_id == lines.c.company_id, entries.c.id == lines.c.entry_id,
    ))).where(
        entries.c.company_id == company_id, entries.c.accounting_date <= through.isoformat(),
    ).order_by(entries.c.accounting_date, entries.c.sequence, lines.c.number)
    if account_id is not None:
        statement = statement.where(lines.c.account_id == account_id)
    for row in connection.execute(statement).mappings():
        data = dict(row)
        header = {key: data.pop(key) for key in ("entry_id", "accounting_date", "description", "sequence", "reverses_id")}
        yield header, JournalLine.model_validate(data)
