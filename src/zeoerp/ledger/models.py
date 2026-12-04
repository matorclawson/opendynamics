"""Typed input and read models for local company books."""

from datetime import date, datetime
from enum import StrEnum
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

MAX_MINOR = 2**63 - 1
MAX_LINES = 1000

Identifier = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]{1,80}$")]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Currency = Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")]
Scale = Annotated[int, Field(strict=True, ge=0, le=9)]
MinorAmount = Annotated[int, Field(strict=True, gt=0, le=MAX_MINOR)]


def _accounting_date(value: object) -> date:
    if type(value) is date:
        return value
    if isinstance(value, str):
        parsed = date.fromisoformat(value)
        if parsed.isoformat() == value:
            return parsed
    raise ValueError("Use an accounting date in YYYY-MM-DD form")


AccountingDate = Annotated[date, BeforeValidator(_accounting_date)]


class AccountType(StrEnum):
    ASSET = "asset"
    LIABILITY = "liability"
    EQUITY = "equity"
    INCOME = "income"
    EXPENSE = "expense"


class Side(StrEnum):
    DEBIT = "debit"
    CREDIT = "credit"

    def opposite(self) -> "Side":
        return Side.CREDIT if self == Side.DEBIT else Side.DEBIT


class LedgerModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Company(LedgerModel):
    id: Identifier
    name: Label
    base_currency: Currency
    base_scale: Scale


class AccountDraft(LedgerModel):
    id: Identifier
    code: Label
    name: Label
    type: AccountType


class Account(AccountDraft):
    company_id: Identifier
    archived_at: datetime | None = None


class LineDraft(LedgerModel):
    account_id: Identifier
    currency: Currency
    scale: Scale
    side: Side
    amount: MinorAmount
    base_amount: MinorAmount | None = None


class JournalLine(LineDraft):
    number: Annotated[int, Field(ge=1, le=MAX_LINES)]
    base_amount: MinorAmount


class EntryRequest(LedgerModel):
    request_key: Identifier
    accounting_date: AccountingDate
    description: Label
    currency: Currency
    scale: Scale
    valuation_note: Label | None = None
    lines: Annotated[tuple[LineDraft, ...], Field(min_length=2, max_length=MAX_LINES)]


class ReversalRequest(LedgerModel):
    request_key: Identifier
    original_id: Identifier
    accounting_date: AccountingDate
    description: Label


class JournalEntry(LedgerModel):
    company_id: Identifier
    id: Identifier
    request_key: Identifier
    payload_digest: str
    accounting_date: AccountingDate
    description: Label
    posted_at: datetime
    sequence: int
    reverses_id: Identifier | None
    currency: Currency
    scale: Scale
    base_currency: Currency
    base_scale: Scale
    valuation_note: Label | None
    lines: tuple[JournalLine, ...]


class AccountTotal(LedgerModel):
    account: Account
    debit_base: int
    credit_base: int
    balance_base: int


class TrialBalance(LedgerModel):
    company: Company
    through: date
    accounts: tuple[AccountTotal, ...]
    debit_base: int
    credit_base: int


class AccountMovement(LedgerModel):
    entry_id: Identifier
    accounting_date: AccountingDate
    description: Label
    sequence: int
    reverses_id: Identifier | None
    line: JournalLine
    running_base: int


class AccountLedger(LedgerModel):
    company: Company
    account: Account
    through: date
    movements: tuple[AccountMovement, ...]
