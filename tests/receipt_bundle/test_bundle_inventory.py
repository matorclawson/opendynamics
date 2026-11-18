"""Candidate assembly scenarios, not PG snapshot or protected-publication proof."""
from dataclasses import replace
from datetime import date
import io
import os
from pathlib import Path
import tempfile
import unittest
import zipfile

from zeoerp.bundles import BundleRefused, CatalogueVersion, SnapshotInventory, assemble_candidate
from zeoerp.catalogue import CatalogueRecord, CatalogueState, DuplicateState
from zeoerp.documents import DocumentKind, ItemRef, OriginalRef, ReviewedFields
from zeoerp.media import BlobStore, ControllerNamespace, StorageError
from zeoerp.money import Money
from zeoerp.review import EvidenceLink, EvidenceRole, ReviewRecord
from zeoerp.serialization import canonical_json, load_canonical_json, sha256_bytes


class CandidateInventoryScenarios(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.fd = os.open(root, os.O_RDONLY)
        self.addCleanup(os.close, self.fd)
        st = os.fstat(self.fd)
        self.store = BlobStore(ControllerNamespace("company-a", self.fd, st.st_dev, st.st_ino, 1024**2))
        raw = b"%PDF-1.4\nindependently authored synthetic receipt\n"
        blob = self.store.put(raw)
        self.original = OriginalRef("company-a", "doc-a", 1, blob.object_name, blob.sha256, blob.byte_count)
        self.review = self.make_review("item-a", self.original, 1234)
        self.snapshot = self.make_snapshot((self.review,), (self.catalogue(self.review),), (self.original,))

    def make_review(self, item_id, original, units, *, kind=DocumentKind.INVOICE, credit=None):
        item = ItemRef("company-a", item_id, 1)
        fields = ReviewedFields(kind, date(2026, 10, 31), Money(units, "EUR", 2, "synthetic-policy"), credit_for=credit)
        return ReviewRecord(item, fields, (EvidenceLink(original, EvidenceRole.PRIMARY),),
            "decision-"+item_id, "synthetic-approved-human", "synthetic-authority-ref", "synthetic review reason")

    def catalogue(self, review, state=CatalogueState.VERIFIED, duplicate=DuplicateState.DISTINCT_ITEM):
        return CatalogueVersion(CatalogueRecord(review.item, "catalogue-"+review.item.item_id,
            "synthetic-catalogue-human", "synthetic-catalogue-authority", state, duplicate,
            "explicit synthetic catalogue disposition"), 1)

    def make_snapshot(self, reviews, catalogues, originals):
        provenance = {"documents": [{"document_id": v.document_id, "document_version": v.version,
            "provenance_ref": "synthetic-provenance", "submissions": [{"attempt_id": "attempt-"+v.document_id,
            "principal_ref": "synthetic-submitter", "disposition": "submitted", "reason_ref": "original_registered"}]}
            for v in originals]}
        return SnapshotInventory("company-a", "snapshot-a",
            canonical_json({"company_id": "company-a", "name": "Synthetic ERP company"}),
            canonical_json(provenance), date(2026, 10, 1), date(2026, 11, 1), "fixture-v1", "a"*64,
            3, tuple(reviews), tuple(catalogues), tuple(originals))

    def test_package_manifest_hashes_actual_members_and_preserves_unknown_tax(self):
        candidate = assemble_candidate(self.snapshot, self.store)
        self.assertTrue(candidate.ready_for_independent_verification)
        self.assertEqual(candidate.package_sha256, sha256_bytes(candidate.package_bytes))
        with zipfile.ZipFile(io.BytesIO(candidate.package_bytes)) as package:
            manifest = load_canonical_json(package.read("manifest.json"))
            self.assertEqual({v["path"] for v in manifest["members"]}, set(package.namelist())-{"manifest.json"})
            for member in manifest["members"]:
                raw = package.read(member["path"])
                self.assertEqual(member["sha256"], sha256_bytes(raw))
                self.assertEqual(member["byte_count"], str(len(raw)))
            totals = load_canonical_json(package.read("totals.json"))
            self.assertEqual(totals["per_currency"], {"EUR": "12.34"})
            self.assertIsNone(load_canonical_json(package.read("inventory.json"))["included"][0]["review"]["fields"]["tax"])
            self.assertIn(b"private_candidate_not_published", package.read("scope.json"))

    def test_excluded_credit_target_cannot_reduce_totals_even_with_valid_link(self):
        credit = self.make_review("credit-a", self.original, -100, kind=DocumentKind.CREDIT_NOTE, credit=self.review.item)
        snapshot = self.make_snapshot((self.review, credit),
            (self.catalogue(self.review, CatalogueState.EXCLUDED), self.catalogue(credit)), (self.original,))
        candidate = assemble_candidate(snapshot, self.store)
        self.assertFalse(candidate.ready_for_independent_verification)
        self.assertIn("credit-a:credit_target_not_included_exact_version", candidate.unresolved)

    def test_same_bytes_distinct_reviewed_items_are_summed_once_per_item_not_hash(self):
        # Two independently identified documents reach the successful repeated
        # member branch. One reference shared by two items would miss that path.
        second_original = replace(self.original, document_id="second-document-same-bytes")
        second = self.make_review("legitimate-recurring-item", second_original, 1234)
        snapshot = self.make_snapshot((self.review, second),
            (self.catalogue(self.review), self.catalogue(second)), (self.original, second_original))
        candidate = assemble_candidate(snapshot, self.store)
        self.assertTrue(candidate.ready_for_independent_verification)
        with zipfile.ZipFile(io.BytesIO(candidate.package_bytes)) as package:
            totals = load_canonical_json(package.read("totals.json"))
            self.assertEqual(totals["per_currency"], {"EUR": "24.68"})
            self.assertEqual(len(totals["included_item_versions"]), 2)
            self.assertEqual(len([n for n in package.namelist() if n.startswith("originals/")]), 1)
            versions = load_canonical_json(package.read("source-versions.json"))
            self.assertEqual({v["document_id"] for v in versions["originals"]},
                             {"doc-a", "second-document-same-bytes"})
            self.assertEqual(len(versions["originals"]), 2)
            provenance = load_canonical_json(package.read("original-provenance.json"))
            self.assertEqual({v["document_id"] for v in provenance["documents"]},
                             {"doc-a", "second-document-same-bytes"})
            inventory = load_canonical_json(package.read("inventory.json"))
            self.assertEqual(len(inventory["included"]), 2)
            self.assertEqual({row["review"]["evidence"][0]["original"]["document_id"]
                              for row in inventory["included"]}, {"doc-a", "second-document-same-bytes"})

    def test_unreviewed_unknown_scope_and_suspected_duplicates_remain_visible(self):
        unreviewed = replace(self.original, document_id="unreviewed-second-photograph")
        snapshot = self.make_snapshot((self.review,),
            (self.catalogue(self.review, CatalogueState.UNRESOLVED, DuplicateState.SUSPECTED),),
            (self.original, unreviewed))
        candidate = assemble_candidate(snapshot, self.store)
        inventory = load_canonical_json(candidate.inventory_bytes)
        self.assertFalse(candidate.ready_for_independent_verification)
        self.assertEqual(len(inventory["suspected_duplicates"]), 1)
        self.assertEqual(len(inventory["unreviewed_originals"]), 1)
        self.assertEqual(inventory["included"], [])

    def test_corrupt_original_cross_company_and_competing_versions_refuse(self):
        with self.assertRaises(BundleRefused):
            assemble_candidate(replace(self.snapshot, company_id="other-company"), self.store)
        with self.assertRaises(BundleRefused):
            replace(self.snapshot, reviews=(self.review, self.review))
        object_path = Path(self.temp.name) / ("sha256-v1-"+self.original.sha256)
        object_path.write_bytes(b"corrupt original")
        with self.assertRaises(StorageError):
            assemble_candidate(self.snapshot, self.store)

    def test_later_correction_cannot_change_retained_input_or_previous_candidate(self):
        old = assemble_candidate(self.snapshot, self.store)
        corrected = replace(self.review, item=ItemRef("company-a", "item-a", 2), previous=self.review.item,
                            fields=replace(self.review.fields, gross=Money(1500, "EUR", 2, "synthetic-policy")))
        newer = self.make_snapshot((corrected,), (self.catalogue(corrected),), (self.original,))
        assemble_candidate(replace(newer, snapshot_id="snapshot-b"), self.store)
        again = assemble_candidate(self.snapshot, self.store)
        self.assertEqual(old.inventory_bytes, again.inventory_bytes)
        self.assertEqual(old.manifest_bytes, again.manifest_bytes)
        self.assertEqual(old.package_bytes, again.package_bytes)

    def test_shared_blob_conflicting_lengths_refuse_in_both_document_sort_orders(self):
        # When the bad binding sorts first, the actual original read refuses;
        # when it sorts second, reuse must still validate that binding's length.
        for bad_id in ("0-bad-length", "z-bad-length"):
            with self.subTest(bad_id=bad_id):
                bad = replace(self.original, document_id=bad_id,
                              byte_count=self.original.byte_count+1)
                second = self.make_review("second-item", bad, 1234)
                snapshot = self.make_snapshot((self.review, second),
                    (self.catalogue(self.review), self.catalogue(second)), (self.original, bad))
                with self.assertRaises((BundleRefused, StorageError)):
                    assemble_candidate(snapshot, self.store)
