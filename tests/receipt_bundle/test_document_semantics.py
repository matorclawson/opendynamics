"""Synthetic domain scenarios; not persistence, authentication or A1–A8 acceptance."""
from dataclasses import FrozenInstanceError, replace
from datetime import date, datetime
import unittest

from zeoerp.catalogue import (
    CatalogueRecord, CatalogueState, DuplicateState, inclusion_blockers,
)
from zeoerp.documents import (
    DocumentError, DocumentKind, FieldProposal, ItemRef, OriginalRef, ReviewedFields,
)
from zeoerp.money import CurrencyPolicy, Money, MoneyError
from zeoerp.review import EvidenceLink, EvidenceRole, ReviewRecord, StaleReview, require_expected_review
from zeoerp.serialization import canonical_json


class ReceiptDomainScenarios(unittest.TestCase):
    def setUp(self):
        self.policy = CurrencyPolicy("synthetic-v1", {"EUR": 2, "USD": 2})
        self.original = OriginalRef("company-a", "document-a", 1, "blob-a", "a" * 64, 10)
        self.primary = EvidenceLink(self.original, EvidenceRole.PRIMARY)
        self.fields = ReviewedFields(DocumentKind.INVOICE, date(2026, 10, 1), self.money("12.00"))
        self.review = ReviewRecord(ItemRef("company-a", "item-a", 1), self.fields,
                                   (self.primary,), "review-1", "synthetic-human", "authority-ref",
                                   "synthetic review of original")
        self.catalogue = CatalogueRecord(self.review.item, "catalogue-1", "synthetic-human",
                                          "catalogue-authority", CatalogueState.VERIFIED,
                                          DuplicateState.DISTINCT_ITEM, "independently resolved identity")

    def money(self, text, currency="EUR"):
        return Money.parse(text, currency, self.policy)

    def test_proposal_cannot_substitute_for_review_even_with_plausible_fields(self):
        proposed = FieldProposal("proposal-1", self.original,
                                 canonical_json({"gross": "12.00", "currency": "EUR"}),
                                 "synthetic-extractor-v1")
        with self.assertRaises(DocumentError):
            inclusion_blockers(proposed, self.catalogue)
        self.assertEqual(inclusion_blockers(self.review, self.catalogue), ())

    def test_same_bytes_preserve_two_document_and_economic_identities(self):
        second = replace(self.original, document_id="document-b", blob_id="shared-byte-object")
        second_item = replace(self.review, item=ItemRef("company-a", "recurring-charge", 1),
                              evidence=(EvidenceLink(second, EvidenceRole.PRIMARY),), decision_id="review-2")
        second_catalogue = replace(self.catalogue, item=second_item.item, decision_id="catalogue-2")
        self.assertEqual(second.sha256, self.original.sha256)
        self.assertNotEqual(second, self.original)
        self.assertNotEqual(second_item.item, self.review.item)
        self.assertEqual(inclusion_blockers(second_item, second_catalogue), ())
        self.assertEqual(inclusion_blockers(self.review, self.catalogue), ())

    def test_second_photograph_is_retained_as_supporting_evidence(self):
        photo = replace(self.original, document_id="second-photo", blob_id="blob-photo", sha256="b" * 64)
        review = replace(self.review, evidence=(self.primary, EvidenceLink(photo, EvidenceRole.SUPPORTING)))
        self.assertEqual(len(review.evidence), 2)
        self.assertEqual(review.item, self.review.item)
        self.assertEqual(inclusion_blockers(review, self.catalogue), ())
        supporting = replace(self.catalogue, duplicate_state=DuplicateState.SAME_ITEM_SUPPORTING)
        self.assertIn("economic_identity_unresolved_or_supporting", inclusion_blockers(review, supporting))

    def test_suspected_and_unassessed_duplicates_never_silently_become_included(self):
        for state in (DuplicateState.SUSPECTED, DuplicateState.NOT_ASSESSED):
            with self.subTest(state=state):
                catalogue = replace(self.catalogue, duplicate_state=state)
                self.assertIn("economic_identity_unresolved_or_supporting",
                              inclusion_blockers(self.review, catalogue))

    def test_statement_refund_and_unsupported_documents_remain_explicit(self):
        for kind in (DocumentKind.STATEMENT, DocumentKind.REFUND, DocumentKind.UNSUPPORTED):
            with self.subTest(kind=kind):
                review = replace(self.review, fields=replace(self.fields, kind=kind))
                self.assertIn("unsupported_document_kind", inclusion_blockers(review, self.catalogue))

    def test_unknown_date_gross_and_tax_are_not_zero_filled(self):
        missing = ReviewedFields(DocumentKind.RECEIPT, None, None)
        review = replace(self.review, fields=missing)
        self.assertEqual(set(inclusion_blockers(review, self.catalogue)),
                         {"unknown_issue_date", "unknown_gross"})
        self.assertIsNone(self.fields.tax)
        self.assertIsNone(self.fields.net)

    def test_orphan_credit_remains_unresolved_with_signed_amount(self):
        credit = ReviewedFields(DocumentKind.CREDIT_NOTE, date(2026, 10, 2), self.money("-2.00"))
        review = replace(self.review, fields=credit)
        self.assertIn("orphan_credit", inclusion_blockers(review, self.catalogue))
        self.assertEqual(review.fields.gross.as_text(), "-2.00")

    def test_linked_credit_requires_exact_version_and_matching_currency(self):
        fields = ReviewedFields(DocumentKind.CREDIT_NOTE, date(2026, 10, 2), self.money("-2.00"),
                                credit_for=self.review.item)
        credit = replace(self.review, item=ItemRef("company-a", "credit-1", 1), fields=fields,
                         decision_id="credit-review")
        catalogue = replace(self.catalogue, item=credit.item, decision_id="credit-catalogue")
        self.assertIn("credit_target_not_resolved", inclusion_blockers(credit, catalogue))
        self.assertEqual(inclusion_blockers(credit, catalogue, self.review), ())
        other_currency = replace(credit, fields=replace(fields, gross=self.money("-2.00", "USD")))
        self.assertIn("credit_currency_or_policy_mismatch",
                      inclusion_blockers(other_currency, catalogue, self.review))
        with self.assertRaises(DocumentError):
            inclusion_blockers(credit, catalogue, replace(self.review, item=ItemRef("company-a", "other", 1)))

    def test_cross_company_evidence_and_credit_reference_refuse(self):
        foreign_original = replace(self.original, company_id="company-b")
        with self.assertRaises(DocumentError):
            replace(self.review, evidence=(EvidenceLink(foreign_original, EvidenceRole.PRIMARY),))
        with self.assertRaises(DocumentError):
            replace(self.review, fields=ReviewedFields(DocumentKind.CREDIT_NOTE, date(2026, 10, 2),
                    self.money("-2.00"), credit_for=ItemRef("company-b", "target", 1)))

    def test_catalogue_for_prior_review_cannot_cover_a_correction(self):
        corrected = replace(self.review, item=ItemRef("company-a", "item-a", 2),
                            previous=self.review.item, decision_id="review-2", reason="correct issue date",
                            fields=replace(self.fields, issue_date=date(2026, 10, 3)))
        with self.assertRaises(DocumentError):
            inclusion_blockers(corrected, self.catalogue)
        updated_catalogue = replace(self.catalogue, item=corrected.item, decision_id="catalogue-2")
        self.assertEqual(inclusion_blockers(corrected, updated_catalogue), ())
        self.assertEqual(self.review.fields.issue_date, date(2026, 10, 1))
        self.assertEqual(corrected.previous, self.review.item)

    def test_correction_requires_immediate_history_and_a_reason(self):
        with self.assertRaises(DocumentError):
            replace(self.review, item=ItemRef("company-a", "item-a", 2))
        with self.assertRaises(DocumentError):
            replace(self.review, item=ItemRef("company-a", "item-a", 3), previous=self.review.item)
        with self.assertRaises(DocumentError):
            replace(self.review, reason=" ")
        with self.assertRaises(FrozenInstanceError):
            self.review.reason = "overwrite original decision"

    def test_stale_or_cross_company_expected_reference_refuses(self):
        current = ItemRef("company-a", "item-a", 2)
        require_expected_review(current, current)
        for expected in (self.review.item, ItemRef("company-b", "item-a", 2), None):
            with self.subTest(expected=expected), self.assertRaises(StaleReview):
                require_expected_review(current, expected)

    def test_competing_evidence_roles_and_missing_primary_refuse(self):
        with self.assertRaises(DocumentError):
            replace(self.review, evidence=(self.primary, EvidenceLink(self.original, EvidenceRole.SUPPORTING)))
        with self.assertRaises(DocumentError):
            replace(self.review, evidence=(EvidenceLink(self.original, EvidenceRole.SUPPORTING),))
        with self.assertRaises(DocumentError):
            replace(self.review, evidence=[self.primary])

    def test_mixed_tax_currency_or_inexact_split_refuses(self):
        with self.assertRaises(DocumentError):
            replace(self.fields, net=self.money("10.00", "USD"), tax=self.money("2.00"))
        with self.assertRaises(MoneyError):
            replace(self.fields, net=self.money("10.00"), tax=self.money("2.01"))
        exact = replace(self.fields, net=self.money("10.00"), tax=self.money("2.00"))
        self.assertEqual(exact.gross.as_text(), "12.00")

    def test_negative_invoice_and_positive_credit_are_not_coerced(self):
        with self.assertRaises(DocumentError):
            replace(self.fields, gross=self.money("-12.00"))
        with self.assertRaises(DocumentError):
            replace(self.fields, kind=DocumentKind.CREDIT_NOTE, gross=self.money("12.00"))

    def test_version_hash_and_date_are_typed_and_explicit(self):
        for changes in ({"version": True}, {"byte_count": False}, {"sha256": "A" * 64}):
            with self.subTest(changes=changes), self.assertRaises(DocumentError):
                replace(self.original, **changes)
        with self.assertRaises(DocumentError):
            replace(self.fields, issue_date=datetime(2026, 10, 1))
        with self.assertRaises(DocumentError):
            replace(self.fields, kind="invoice")


if __name__ == "__main__":
    unittest.main()
