"""Immutable document/proposal values; content identity is not expense identity.

These values perform no storage, authentication, review or economic deduplication.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from enum import Enum
import re

from .money import Money, validate_tax_split
from .serialization import load_canonical_json


class DocumentError(ValueError):
    """A document value violates the receipt-evidence domain contract."""


def require_id(value: str) -> None:
    if type(value) is not str or not 1 <= len(value) <= 256 or value.strip() != value or "\x00" in value:
        raise DocumentError("identifiers must be bounded nonempty strings")


def require_revision(value: int) -> None:
    if type(value) is not int or value < 1:
        raise DocumentError("revision must be a positive integer")


class DocumentKind(str, Enum):
    RECEIPT = "receipt"
    INVOICE = "invoice"
    CREDIT_NOTE = "credit_note"
    REFUND = "refund"
    STATEMENT = "statement"
    UNSUPPORTED = "unsupported"


@dataclass(frozen=True)
class ItemRef:
    company_id: str
    item_id: str
    revision: int

    def __post_init__(self) -> None:
        require_id(self.company_id)
        require_id(self.item_id)
        require_revision(self.revision)


@dataclass(frozen=True)
class OriginalRef:
    company_id: str
    document_id: str
    version: int
    blob_id: str
    sha256: str
    byte_count: int

    def __post_init__(self) -> None:
        for value in (self.company_id, self.document_id, self.blob_id):
            require_id(value)
        require_revision(self.version)
        if type(self.sha256) is not str or not re.fullmatch(r"[0-9a-f]{64}", self.sha256):
            raise DocumentError("original requires an exact lowercase SHA256")
        if type(self.byte_count) is not int or self.byte_count < 1:
            raise DocumentError("original byte count must be a positive integer")


@dataclass(frozen=True)
class FieldProposal:
    proposal_id: str
    original: OriginalRef
    fields_json: bytes
    provenance_ref: str

    def __post_init__(self) -> None:
        require_id(self.proposal_id)
        require_id(self.provenance_ref)
        if not isinstance(self.original, OriginalRef):
            raise DocumentError("proposal requires a versioned original")
        if type(load_canonical_json(self.fields_json)) is not dict:
            raise DocumentError("proposed fields must be a canonical JSON object")


@dataclass(frozen=True)
class ReviewedFields:
    kind: DocumentKind
    issue_date: date | None
    gross: Money | None
    net: Money | None = None
    tax: Money | None = None
    credit_for: ItemRef | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.kind, DocumentKind):
            raise DocumentError("document kind must be explicit")
        if self.issue_date is not None and type(self.issue_date) is not date:
            raise DocumentError("issue date must be a date, not a timestamp or guessed text")
        for amount in (self.gross, self.net, self.tax):
            if amount is not None and not isinstance(amount, Money):
                raise DocumentError("reviewed amounts must be exact Money values")
        present = [v for v in (self.gross, self.net, self.tax) if v is not None]
        if len({(v.currency, v.scale, v.policy_version) for v in present}) > 1:
            raise DocumentError("one document cannot mix currencies, scales or money policies")
        if self.gross is not None and self.net is not None and self.tax is not None:
            validate_tax_split(net=self.net, tax=self.tax, gross=self.gross)
        if self.credit_for is not None:
            if not isinstance(self.credit_for, ItemRef) or self.kind is not DocumentKind.CREDIT_NOTE:
                raise DocumentError("only credit notes may reference a credited item")
        if self.gross is not None:
            if self.kind in (DocumentKind.RECEIPT, DocumentKind.INVOICE) and self.gross.minor_units < 0:
                raise DocumentError("negative receipt/invoice requires an explicit document classification")
            if self.kind is DocumentKind.CREDIT_NOTE and self.gross.minor_units > 0:
                raise DocumentError("credit note gross must retain its signed credit amount")

    def unresolved_reasons(self) -> tuple[str, ...]:
        reasons = []
        if self.kind not in (DocumentKind.RECEIPT, DocumentKind.INVOICE, DocumentKind.CREDIT_NOTE):
            reasons.append("unsupported_document_kind")
        if self.issue_date is None:
            reasons.append("unknown_issue_date")
        if self.gross is None:
            reasons.append("unknown_gross")
        if self.kind is DocumentKind.CREDIT_NOTE and self.credit_for is None:
            reasons.append("orphan_credit")
        return tuple(reasons)
