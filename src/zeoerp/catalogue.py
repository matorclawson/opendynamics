"""Separate, version-bound catalogue decisions and domain publication blockers.

Passing these checks is not authority, a frozen snapshot, or bundle verification.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

from .documents import DocumentError, DocumentKind, ItemRef, require_id
from .review import ReviewRecord


class CatalogueState(str, Enum):
    VERIFIED = "verified"
    UNRESOLVED = "unresolved"
    EXCLUDED = "excluded"


class DuplicateState(str, Enum):
    NOT_ASSESSED = "not_assessed"
    SUSPECTED = "suspected"
    DISTINCT_ITEM = "distinct_item"
    SAME_ITEM_SUPPORTING = "same_item_supporting"


@dataclass(frozen=True)
class CatalogueRecord:
    item: ItemRef
    decision_id: str
    principal_ref: str
    authority_ref: str
    state: CatalogueState
    duplicate_state: DuplicateState
    reason: str

    def __post_init__(self) -> None:
        if not isinstance(self.item, ItemRef):
            raise DocumentError("catalogue decision requires an exact reviewed item revision")
        for value in (self.decision_id, self.principal_ref, self.authority_ref):
            require_id(value)
        if not isinstance(self.state, CatalogueState) or not isinstance(self.duplicate_state, DuplicateState):
            raise DocumentError("catalogue and duplicate dispositions must be explicit")
        if type(self.reason) is not str or not self.reason.strip():
            raise DocumentError("catalogue disposition must retain its reason")


def inclusion_blockers(review: ReviewRecord, catalogue: CatalogueRecord,
                       credited_review: ReviewRecord | None = None) -> tuple[str, ...]:
    """Domain-only preflight for an included item; never drops unresolved records.

    Excluded and supporting records still belong in the export inventory. The
    snapshot/publisher must resolve trusted record versions and authorization,
    original integrity, period scope and protected receipt independently.
    """
    if not isinstance(review, ReviewRecord) or not isinstance(catalogue, CatalogueRecord):
        raise DocumentError("inclusion requires separate review and catalogue records")
    if review.item != catalogue.item:
        raise DocumentError("catalogue decision does not cover this company/item/review revision")
    reasons = list(review.fields.unresolved_reasons())
    if catalogue.state is not CatalogueState.VERIFIED:
        reasons.append("catalogue_not_verified")
    if catalogue.duplicate_state is not DuplicateState.DISTINCT_ITEM:
        reasons.append("economic_identity_unresolved_or_supporting")
    if review.fields.kind is DocumentKind.CREDIT_NOTE and review.fields.credit_for is not None:
        if credited_review is None:
            reasons.append("credit_target_not_resolved")
        elif (not isinstance(credited_review, ReviewRecord) or
              credited_review.item != review.fields.credit_for):
            raise DocumentError("credit target must match the exact same-company item revision")
        elif credited_review.fields.kind not in (DocumentKind.RECEIPT, DocumentKind.INVOICE):
            reasons.append("unsupported_credit_target")
        elif credited_review.fields.gross is None or review.fields.gross is None:
            reasons.append("credit_currency_unknown")
        elif ((credited_review.fields.gross.currency, credited_review.fields.gross.scale,
               credited_review.fields.gross.policy_version) !=
              (review.fields.gross.currency, review.fields.gross.scale,
               review.fields.gross.policy_version)):
            reasons.append("credit_currency_or_policy_mismatch")
    return tuple(reasons)
