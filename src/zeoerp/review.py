"""Versioned review records and stale-version checks, not an approval endpoint.

An admitted authorization adapter and PostgreSQL transaction must create/store
these values. Principal and authority references here are attribution only;
constructing a record cannot authenticate a caller or authorize publication.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

from .documents import (
    DocumentError, ItemRef, OriginalRef, ReviewedFields, require_id,
)


class EvidenceRole(str, Enum):
    PRIMARY = "primary"
    SUPPORTING = "supporting"


@dataclass(frozen=True)
class EvidenceLink:
    original: OriginalRef
    role: EvidenceRole

    def __post_init__(self) -> None:
        if not isinstance(self.original, OriginalRef) or not isinstance(self.role, EvidenceRole):
            raise DocumentError("evidence links require a versioned original and explicit role")


@dataclass(frozen=True)
class ReviewRecord:
    item: ItemRef
    fields: ReviewedFields
    evidence: tuple[EvidenceLink, ...]
    decision_id: str
    principal_ref: str
    authority_ref: str
    reason: str
    previous: ItemRef | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.item, ItemRef) or not isinstance(self.fields, ReviewedFields):
            raise DocumentError("review requires a versioned item and explicit reviewed fields")
        for value in (self.decision_id, self.principal_ref, self.authority_ref):
            require_id(value)
        if type(self.reason) is not str or not self.reason.strip():
            raise DocumentError("review/correction must preserve a reason")
        if type(self.evidence) is not tuple or not self.evidence:
            raise DocumentError("review must retain immutable versioned evidence links")
        seen = set()
        primary = 0
        for link in self.evidence:
            if not isinstance(link, EvidenceLink) or link.original.company_id != self.item.company_id:
                raise DocumentError("review evidence must belong to the same company")
            identity = (link.original.document_id, link.original.version)
            if identity in seen:
                raise DocumentError("one original version cannot have competing evidence roles")
            seen.add(identity)
            primary += link.role is EvidenceRole.PRIMARY
        if primary != 1:
            raise DocumentError("each item requires exactly one primary evidence link")
        if self.previous is None:
            if self.item.revision != 1:
                raise DocumentError("corrections must reference the prior item revision")
        elif (not isinstance(self.previous, ItemRef) or
              self.previous != ItemRef(self.item.company_id, self.item.item_id, self.item.revision - 1)):
            raise DocumentError("correction must reference the immediately prior same-company item")
        if self.fields.credit_for is not None and self.fields.credit_for.company_id != self.item.company_id:
            raise DocumentError("credit linkage cannot cross companies")
        if self.fields.credit_for is not None and self.fields.credit_for.item_id == self.item.item_id:
            raise DocumentError("credit cannot link to itself")


class StaleReview(DocumentError):
    """Expected review version differs from the transaction's current version."""


def require_expected_review(current: ItemRef, expected: ItemRef) -> None:
    """Precondition inside the future locked PG transaction; not atomic by itself.

    The persistence adapter must also audit rejected attempts and commit the
    comparison/update atomically. This function performs neither operation.
    """
    if not isinstance(current, ItemRef) or not isinstance(expected, ItemRef) or current != expected:
        raise StaleReview("stale or wrong-company review reference")
