"""Private candidate assembly from a retained, versioned snapshot.

NOT a public export endpoint, freeze operation, authorization or publisher.
The host must resolve this inventory from one persisted PostgreSQL snapshot,
check current export authority and bind original custody before calling it.
No in-package hash or constructed value establishes that trust boundary.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date
import csv
import io
import re
from typing import Any, cast
import zipfile

from .catalogue import CatalogueRecord, CatalogueState, DuplicateState, inclusion_blockers
from .documents import DocumentKind, ItemRef, OriginalRef, require_id
from .media import BlobRef, BlobStore
from .money import Money, sum_by_currency
from .review import ReviewRecord
from .serialization import canonical_json, load_canonical_json, sha256_bytes


FORMAT_VERSION = "zeoerp-accountant-bundle/v1"
MAX_PACKAGE_BYTES = 256 * 1024**2


class BundleRefused(ValueError):
    """Named bundle refusal, without original bytes or authority context."""


@dataclass(frozen=True)
class CatalogueVersion:
    record: CatalogueRecord
    revision: int

    def __post_init__(self):
        if not isinstance(self.record, CatalogueRecord) or type(self.revision) is not int or self.revision < 1:
            raise BundleRefused("invalid_catalogue_version")


@dataclass(frozen=True)
class SnapshotInventory:
    """Controller-resolved values, not proof of a frozen database snapshot."""
    company_id: str
    snapshot_id: str
    company_identity_json: bytes
    original_provenance_json: bytes
    period_start: date
    period_end: date
    product_version: str
    artifact_sha256: str
    schema_version: int
    reviews: tuple[ReviewRecord, ...]
    catalogues: tuple[CatalogueVersion, ...]
    originals: tuple[OriginalRef, ...]

    def __post_init__(self):
        for value in (self.company_id, self.snapshot_id, self.product_version):
            require_id(value)
        if (type(self.period_start) is not date or type(self.period_end) is not date
                or self.period_start >= self.period_end or type(self.schema_version) is not int
                or self.schema_version < 1 or not re.fullmatch('[0-9a-f]{64}', self.artifact_sha256)):
            raise BundleRefused("invalid_snapshot_scope")
        identity = load_canonical_json(self.company_identity_json)
        if type(identity) is not dict or identity.get("company_id") != self.company_id:
            raise BundleRefused("company_identity_mismatch")
        if any(type(v) is not tuple for v in (self.reviews, self.catalogues, self.originals)):
            raise BundleRefused("immutable_snapshot_collections_required")
        if any(not isinstance(v, ReviewRecord) or v.item.company_id != self.company_id for v in self.reviews):
            raise BundleRefused("review_company_mismatch")
        if any(not isinstance(v, CatalogueVersion) or v.record.item.company_id != self.company_id
               for v in self.catalogues):
            raise BundleRefused("catalogue_company_mismatch")
        if any(not isinstance(v, OriginalRef) or v.company_id != self.company_id for v in self.originals):
            raise BundleRefused("original_company_mismatch")
        if len({v.item.item_id for v in self.reviews}) != len(self.reviews):
            raise BundleRefused("competing_current_review_versions")
        if len({v.record.item for v in self.catalogues}) != len(self.catalogues):
            raise BundleRefused("competing_catalogue_versions")
        if len({(v.document_id, v.version) for v in self.originals}) != len(self.originals):
            raise BundleRefused("competing_original_versions")
        provenance = load_canonical_json(self.original_provenance_json)
        if type(provenance) is not dict or set(provenance) != {"documents"} or type(provenance["documents"]) is not list:
            raise BundleRefused("original_provenance_required")
        identities = set()
        for row in provenance["documents"]:
            if type(row) is not dict or set(row) != {"document_id", "document_version", "provenance_ref", "submissions"}:
                raise BundleRefused("original_provenance_shape")
            for key in ("document_id", "provenance_ref"):
                require_id(row[key])
            if type(row["document_version"]) is not int or row["document_version"] < 1:
                raise BundleRefused("original_provenance_version")
            key = (row["document_id"], row["document_version"])
            if key in identities:
                raise BundleRefused("duplicate_original_provenance")
            identities.add(key)
            if type(row["submissions"]) is not list or not row["submissions"]:
                raise BundleRefused("attributable_submission_history_required")
            for attempt in row["submissions"]:
                if type(attempt) is not dict or set(attempt) != {"attempt_id", "principal_ref", "disposition", "reason_ref"}:
                    raise BundleRefused("submission_provenance_shape")
                for value in attempt.values():
                    require_id(value)
                if attempt["disposition"] not in ("submitted", "retry", "refused"):
                    raise BundleRefused("submission_provenance_disposition")
        if identities != {(v.document_id, v.version) for v in self.originals}:
            raise BundleRefused("original_provenance_scope_mismatch")


@dataclass(frozen=True)
class CandidateBundle:
    """Private candidate bytes. No published/final/receipt claim is carried."""
    package_bytes: bytes
    package_sha256: str
    manifest_bytes: bytes
    manifest_sha256: str
    inventory_bytes: bytes
    inventory_sha256: str
    unresolved: tuple[str, ...]
    ready_for_independent_verification: bool


def _item(record):
    return {"company_id": record.company_id, "item_id": record.item_id, "review_revision": record.revision}


def _original(value):
    return {"company_id": value.company_id, "document_id": value.document_id,
        "document_version": value.version, "blob_id": value.blob_id,
        "blob_version": "sha256-v1", "sha256": value.sha256, "byte_count": str(value.byte_count),
        "package_path": "originals/"+value.sha256+".bin"}


def _review(value):
    fields = value.fields
    def amount(v):
        return None if v is None else {"minor_units": str(v.minor_units), "amount": v.as_text(),
            "currency": v.currency, "scale": v.scale, "policy_version": v.policy_version}
    return {"item": _item(value.item), "decision_id": value.decision_id,
        "principal_ref": value.principal_ref, "authority_ref": value.authority_ref,
        "reason": value.reason, "previous": None if value.previous is None else _item(value.previous),
        "fields": {"kind": fields.kind.value,
            "issue_date": None if fields.issue_date is None else fields.issue_date.isoformat(),
            "gross": amount(fields.gross), "net": amount(fields.net), "tax": amount(fields.tax),
            "credit_for": None if fields.credit_for is None else _item(fields.credit_for)},
        "evidence": [{"role": link.role.value, "original": _original(link.original)}
                     for link in value.evidence]}


def _catalogue(value):
    r = value.record
    return {"item": _item(r.item), "catalogue_revision": value.revision,
        "decision_id": r.decision_id, "principal_ref": r.principal_ref,
        "authority_ref": r.authority_ref, "state": r.state.value,
        "duplicate_state": r.duplicate_state.value, "reason": r.reason}


def assemble_candidate(snapshot: SnapshotInventory, originals: BlobStore) -> CandidateBundle:
    """Render full scope, including exceptions; unresolved output stays private.

    Corrupt/cross-company originals refuse even a candidate. Reasoned exclusions
    are visible and retain their evidence. Global credit eligibility is checked
    against the distinct included item versions, not just a per-item preflight.
    The protected independent publisher must recheck current authority, actual
    stored bytes and independent expected scope before any final publication.
    """
    if not isinstance(snapshot, SnapshotInventory) or not isinstance(originals, BlobStore):
        raise BundleRefused("snapshot_and_original_capabilities_required")
    if originals.company_id != snapshot.company_id:
        raise BundleRefused("original_namespace_company_mismatch")
    refs = {(v.document_id, v.version): v for v in snapshot.originals}
    reviews = {v.item: v for v in snapshot.reviews}
    catalogues = {v.record.item: v for v in snapshot.catalogues}
    if any(item not in reviews for item in catalogues):
        raise BundleRefused("catalogue_outside_review_inventory")
    used = set()
    inventory: dict[str, list[dict[str, object]]] = {name: [] for name in ("included", "supporting", "excluded", "unresolved",
                                     "suspected_duplicates", "out_of_period", "unreviewed_originals")}
    blockers: list[str] = []
    included = {}
    for review in sorted(snapshot.reviews, key=lambda v: (v.item.item_id, v.item.revision)):
        for link in review.evidence:
            identity = (link.original.document_id, link.original.version)
            if refs.get(identity) != link.original:
                raise BundleRefused("evidence_outside_exact_original_inventory")
            used.add(identity)
        version = catalogues.get(review.item)
        row: dict[str, object] = {"review": _review(review), "catalogue": None if version is None else _catalogue(version)}
        decision = None if version is None else version.record
        if decision is not None and decision.duplicate_state is DuplicateState.SUSPECTED:
            inventory["suspected_duplicates"].append(row)
        if decision is not None and decision.state is CatalogueState.EXCLUDED:
            target = "supporting" if decision.duplicate_state is DuplicateState.SAME_ITEM_SUPPORTING else "excluded"
            inventory[target].append(row)
            continue
        issued = review.fields.issue_date
        if issued is not None and not snapshot.period_start <= issued < snapshot.period_end:
            inventory["out_of_period"].append(row)
            continue
        credit_target = review.fields.credit_for
        credited_review = None if credit_target is None else reviews.get(credit_target)
        reasons = (("catalogue_missing",) if decision is None else
                   inclusion_blockers(review, decision, credited_review))
        if reasons:
            row["blockers"] = list(reasons)
            inventory["unresolved"].append(row)
            blockers.extend(review.item.item_id+":"+reason for reason in reasons)
        else:
            included[review.item] = row
    # A credit pointing at an excluded, supporting, out-of-period or unresolved
    # review must not reduce this period's totals by passing a local FK check.
    for item, row in tuple(included.items()):
        review = reviews[item]
        if review.fields.kind is DocumentKind.CREDIT_NOTE and review.fields.credit_for not in included:
            row["blockers"] = ["credit_target_not_included_exact_version"]
            inventory["unresolved"].append(row)
            blockers.append(item.item_id+":credit_target_not_included_exact_version")
            del included[item]
    for identity, original in sorted(refs.items()):
        if identity not in used:
            inventory["unreviewed_originals"].append(_original(original))
            blockers.append(original.document_id+":unreviewed_original_period_unknown")
    inventory["included"] = list(included.values())
    files: dict[str, bytes] = {}
    byte_total = 0
    for original in sorted(snapshot.originals, key=lambda v: (v.document_id, v.version)):
        path = "originals/"+original.sha256+".bin"
        if path in files:
            # Bytes were already read and hashed, but every document/version
            # binding must still match their verified length before byte reuse.
            if len(files[path]) != original.byte_count:
                raise BundleRefused("shared_original_byte_count_mismatch")
            continue  # byte reuse only; distinct economic items remain distinct
        raw = originals.read(BlobRef(snapshot.company_id, original.sha256, original.byte_count))
        byte_total += len(raw)
        if byte_total > MAX_PACKAGE_BYTES:
            raise BundleRefused("bundle_size_limit")
        files[path] = raw
    inventory_bytes = canonical_json(inventory)
    files["inventory.json"] = inventory_bytes
    files["original-provenance.json"] = snapshot.original_provenance_json
    sheet = io.StringIO(newline="")
    writer = csv.writer(sheet, lineterminator="\n")
    writer.writerow(["item_id", "review_revision", "kind", "issue_date", "gross", "net", "tax", "currency"])
    def safe_text(value):
        # Only identifiers/text need this defense; monetary cells below are
        # generated exact decimals, including legitimate signed credits.
        return "'"+value if value.lstrip().startswith(("=", "+", "-", "@")) or any(
            char in value for char in "\t\r\n") else value
    amounts: list[Money] = []
    for item in included:
        fields = reviews[item].fields
        issued, gross = fields.issue_date, fields.gross
        if issued is None or gross is None:
            raise BundleRefused("included_review_missing_date_or_gross")
        amounts.append(gross)
        writer.writerow([safe_text(item.item_id), item.revision, fields.kind.value,
            issued.isoformat(), gross.as_text(),
            "" if fields.net is None else fields.net.as_text(),
            "" if fields.tax is None else fields.tax.as_text(), gross.currency])
    files["reviewed.csv"] = sheet.getvalue().encode("utf-8")
    files["scope.json"] = canonical_json({"company": load_canonical_json(snapshot.company_identity_json),
        "snapshot_id": snapshot.snapshot_id, "period": {"start": snapshot.period_start.isoformat(),
        "end_exclusive": snapshot.period_end.isoformat(), "timezone": "UTC", "rule": "issue_date_half_open"},
        "format_version": FORMAT_VERSION, "product_version": snapshot.product_version,
        "artifact_sha256": snapshot.artifact_sha256, "schema_version": snapshot.schema_version,
        "state": "private_candidate_not_published"})
    files["totals.json"] = canonical_json({"per_currency": sum_by_currency(amounts),
        "basis": "signed gross of distinct included business-item review versions, once each; no FX",
        "included_item_versions": [_item(v) for v in included]})
    files["completeness.json"] = canonical_json({"ready_for_independent_verification": not blockers,
        "unresolved": sorted(set(blockers)), "checked": ["exact retained original bytes and SHA256",
        "typed links and review/catalogue versions", "half-open issue-date period", "global included credit targets",
        "distinct included business-item totals per currency"],
        "limits": ["only recorded documents in this retained inventory; missing real-world documents unknown",
                   "no bank association, accounting posting, tax correctness, statutory completeness or accountant approval",
                   "private candidate requires independent expected-scope/current-authority verification and protected receipt"]})
    files["source-versions.json"] = canonical_json({"originals": [_original(v) for v in snapshot.originals],
        "reviews": [_review(v) for v in snapshot.reviews], "catalogues": [_catalogue(v) for v in snapshot.catalogues]})
    manifest = canonical_json({"format_version": FORMAT_VERSION, "company_id": snapshot.company_id,
        "snapshot_id": snapshot.snapshot_id, "inventory_sha256": sha256_bytes(inventory_bytes),
        "members": [{"path": path, "byte_count": str(len(raw)), "sha256": sha256_bytes(raw)}
                    for path, raw in sorted(files.items())],
        "rule": "hash actual member bytes; manifest excluded from its own member list; no trusted receipt in package"})
    files["manifest.json"] = manifest
    if sum(len(raw) for raw in files.values()) > MAX_PACKAGE_BYTES:
        raise BundleRefused("bundle_size_limit")
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
        for path, raw in sorted(files.items()):
            info = zipfile.ZipInfo(path, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o600 << 16
            archive.writestr(info, raw)
    raw = output.getvalue()
    if len(raw) > MAX_PACKAGE_BYTES:
        raise BundleRefused("bundle_size_limit")
    return CandidateBundle(raw, sha256_bytes(raw), manifest, sha256_bytes(manifest),
        inventory_bytes, sha256_bytes(inventory_bytes), tuple(sorted(set(blockers))), not blockers)


def inventory_from_retained_bytes(stored: bytes, expected_sha256: str) -> SnapshotInventory:
    """Verify actual retained bytes before decoding their versioned record schema.

    expected_sha256 must come from the admitted frozen-operation result/channel,
    never a value selected from an untrusted package. This loader authenticates
    no caller and does not issue publication authority.
    """
    from .catalogue import CatalogueState, DuplicateState
    from .documents import ReviewedFields
    from .review import EvidenceLink, EvidenceRole
    from .serialization import require_sha256
    require_sha256(stored, expected_sha256)
    decoded = load_canonical_json(stored)
    try:
        if not isinstance(decoded, dict):
            raise ValueError
        value = cast(dict[str, Any], decoded)
        if (value["record_format"] != "zeoerp-frozen-records/v1" or value["timezone"] != "UTC"
                or value["selection_rule"] != "issue_date_half_open"):
            raise ValueError
        company = value["company_id"]
        refs = {}
        provenance = []
        for row in value["originals"]:
            if row["company_id"] != company or row["blob_version"] != "sha256-v1":
                raise ValueError
            original = OriginalRef(company, row["document_id"], row["version"], row["blob_id"],
                                   row["stored_sha256"], int(row["byte_count"]))
            key = (original.document_id, original.version)
            if key in refs:
                raise ValueError
            refs[key] = original
            provenance.append({"document_id": original.document_id, "document_version": original.version,
                "provenance_ref": row["provenance_ref"], "submissions": [{
                    key: attempt[key] for key in ("attempt_id", "principal_ref", "disposition", "reason_ref")}
                    for attempt in row["submissions"]]})
        reviews = []
        for row in value["reviews"]:
            if row["company_id"] != company:
                raise ValueError
            def money(name):
                return None if row[name] is None else Money(int(row[name]), row["currency"],
                    row["currency_scale"], row["money_policy_version"])
            credit = (None if row["credit_item_id"] is None else
                      ItemRef(company, row["credit_item_id"], row["credit_item_revision"]))
            fields = ReviewedFields(DocumentKind(row["document_kind"]),
                None if row["issue_date"] is None else date.fromisoformat(row["issue_date"]),
                money("gross_minor"), money("net_minor"), money("tax_minor"), credit)
            evidence = []
            for link in row["evidence"]:
                if (link["company_id"] != company or link["item_id"] != row["item_id"]
                        or link["review_revision"] != row["revision"]):
                    raise ValueError
                evidence.append(EvidenceLink(refs[(link["document_id"], link["document_version"])],
                                             EvidenceRole(link["role"])))
            previous = None if row["previous_revision"] is None else ItemRef(
                company, row["item_id"], row["previous_revision"])
            reviews.append(ReviewRecord(ItemRef(company, row["item_id"], row["revision"]), fields,
                tuple(evidence), row["decision_id"], row["principal_ref"], row["authority_ref"], row["reason"], previous))
        catalogues = []
        for row in value["catalogues"]:
            if row["company_id"] != company:
                raise ValueError
            record = CatalogueRecord(ItemRef(company, row["item_id"], row["review_revision"]),
                row["decision_id"], row["principal_ref"], row["authority_ref"], CatalogueState(row["state"]),
                DuplicateState(row["duplicate_state"]), row["reason"])
            catalogues.append(CatalogueVersion(record, row["revision"]))
        return SnapshotInventory(company, value["snapshot_id"], canonical_json(value["company_identity"]),
            canonical_json({"documents": provenance}), date.fromisoformat(value["period_start"]),
            date.fromisoformat(value["period_end_exclusive"]), value["product_version"],
            value["artifact_sha256"], value["schema_version"], tuple(reviews), tuple(catalogues), tuple(refs.values()))
    except (KeyError, ValueError, TypeError):
        raise BundleRefused("retained_inventory_schema_or_scope_invalid") from None


@dataclass(frozen=True)
class PublicationProposal:
    """Proposed bytes bound to a frozen record; no verification or receipt proof."""
    company_id: str
    publication_id: str
    snapshot_id: str
    snapshot_revision: int
    source_record_sha256: str
    package_sha256: str
    manifest_sha256: str
    inventory_sha256: str
    expectations_sha256: str
    artifact_sha256: str
    output_bytes: int

    def __post_init__(self):
        for value in (self.company_id, self.publication_id, self.snapshot_id):
            require_id(value)
        if type(self.snapshot_revision) is not int or self.snapshot_revision != 1:
            raise BundleRefused("exact_frozen_snapshot_revision_required")
        for value in (self.source_record_sha256, self.package_sha256, self.manifest_sha256,
                      self.inventory_sha256, self.expectations_sha256, self.artifact_sha256):
            if type(value) is not str or not re.fullmatch('[0-9a-f]{64}', value):
                raise BundleRefused("exact_publication_proposal_digest_required")
        if type(self.output_bytes) is not int or not 1 <= self.output_bytes <= MAX_PACKAGE_BYTES:
            raise BundleRefused("bounded_publication_proposal_required")

    def payload(self):
        return {name: (str(value) if name == "output_bytes" else value)
                for name, value in vars(self).items() if name != "company_id"}
