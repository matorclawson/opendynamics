"""Independent synthetic-bundle verifier; imports NO product code.

This fixture tool is admitted/pinned by the controller, never selected by a
package field. Expected fixture bytes and protected receipt SHA come through an
independent read-only controller channel. Recomputing an attacker digest or
reading a receipt from the package is not such a channel. No production signer,
authentication issuer, bank/tax approval or deployment is implemented.
"""
from dataclasses import dataclass
from datetime import date
import csv
import hashlib
import io
import json
import re
import stat
import zipfile

MAX_PACKAGE = 256 * 1024**2
MAX_JSON = 16 * 1024**2
FORMAT = "zeoerp-accountant-bundle/v1"
META = frozenset({"manifest.json", "inventory.json", "scope.json", "totals.json",
                  "completeness.json", "source-versions.json", "original-provenance.json", "reviewed.csv"})


class VerificationRefused(ValueError):
    pass


def sha(raw):
    if type(raw) is not bytes:
        raise VerificationRefused("exact_bytes_required")
    return hashlib.sha256(raw).hexdigest()


def canonical(value):
    def check(v):
        if v is None or type(v) in (str, int, bool):
            return
        if type(v) is list:
            for item in v: check(item)
        elif type(v) is dict and all(type(k) is str for k in v):
            for item in v.values(): check(item)
        else:
            raise VerificationRefused("noncanonical_json_value")
    check(value)
    return (json.dumps(value, ensure_ascii=False, sort_keys=True,
                       separators=(",", ":"), allow_nan=False)+"\n").encode("utf-8")


def decode(raw):
    if type(raw) is not bytes or len(raw)>MAX_JSON:
        raise VerificationRefused("json_size_or_type")
    def pairs(values):
        result = {}
        for key, value in values:
            if key in result: raise VerificationRefused("duplicate_json_key")
            result[key] = value
        return result
    def fractional(_):
        raise VerificationRefused("fractional_or_nonfinite_json_number")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs,
                           parse_float=fractional, parse_constant=fractional)
        if canonical(value)!=raw:
            raise VerificationRefused("noncanonical_stored_json")
        return value
    except (ValueError, UnicodeError, RecursionError) as error:
        raise VerificationRefused("invalid_stored_json") from error


def require_hash(raw, expected):
    if type(expected) is not str or not re.fullmatch('[0-9a-f]{64}', expected) or sha(raw)!=expected:
        raise VerificationRefused("independent_digest_mismatch")


def require(condition, code):
    if not condition:
        raise VerificationRefused(code)


def item_key(item):
    require(type(item) is dict and set(item)=={"company_id","item_id","review_revision"}, "item_reference_shape")
    require(type(item["review_revision"]) is int and item["review_revision"]>0, "item_revision")
    return item["company_id"], item["item_id"], item["review_revision"]


def money(value):
    require(type(value) is dict and set(value)=={"minor_units","amount","currency","scale","policy_version"}, "money_shape")
    text, scale, currency = value["minor_units"], value["scale"], value["currency"]
    require(type(text) is str and bool(re.fullmatch('-?(0|[1-9][0-9]*)',text)), "integer_minor_units")
    units = int(text)
    require(str(units)==text and abs(units)<10**38, "minor_unit_bound")
    require(type(scale) is int and 0<=scale<=6 and type(currency) is str
            and bool(re.fullmatch('[A-Z]{3}',currency)), "currency_scale")
    require(type(value["policy_version"]) is str and bool(value["policy_version"]), "money_policy")
    whole, fraction = divmod(abs(units), 10**scale)
    amount = ('-' if units<0 else '')+str(whole)+(('.'+str(fraction).zfill(scale)) if scale else '')
    require(value["amount"]==amount, "decimal_representation")
    return units, currency, scale, value["policy_version"]


@dataclass(frozen=True)
class VerifiedCandidate:
    company_id: str
    snapshot_id: str
    output_sha256: str
    output_bytes: int
    manifest_sha256: str
    inventory_sha256: str
    expectations_sha256: str
    approved_scope_ref: str
    independent_fixture_ref: str
    product_artifact_sha256: str


def _verify_candidate(package_bytes, expected_bytes, expected_sha256):
    """Compare actual payload to independently authored approved fixture inputs.

    The full expected inventory/provenance must be built from controller-owned
    fixture operations/approvals BEFORE trusting product results. This is a
    finite synthetic oracle, not a general accountant correctness certification.
    """
    require_hash(expected_bytes, expected_sha256)  # actual bytes BEFORE parsing
    expected = decode(expected_bytes)
    require(type(expected) is dict and set(expected)=={
        "schema","company_id","snapshot_id","product_version","artifact_sha256","schema_version",
        "period","company_identity","completeness","inventory","originals","original_provenance","per_currency_totals",
        "approved_scope_ref","independent_fixture_ref"}, "expectations_shape")
    require(expected["schema"]=="zeoerp-fixture-expectations/v1", "expectations_schema")
    require(type(package_bytes) is bytes and len(package_bytes)<=MAX_PACKAGE, "package_size")
    require(type(expected["approved_scope_ref"]) is str and bool(expected["approved_scope_ref"])
            and type(expected["independent_fixture_ref"]) is str and bool(expected["independent_fixture_ref"]), "independent_scope_required")
    try:
        with zipfile.ZipFile(io.BytesIO(package_bytes)) as package:
            infos = package.infolist()
            require(len(infos)<=4096 and len({v.filename for v in infos})==len(infos), "duplicate_or_excess_members")
            require(sum(v.file_size for v in infos)<=MAX_PACKAGE, "expanded_size")
            members = {}
            for entry in infos:
                name = entry.filename
                require(name in META or bool(re.fullmatch('originals/[0-9a-f]{64}\\.bin',name)), "unexpected_member")
                require(not entry.is_dir() and not (entry.flag_bits&1)
                        and not stat.S_ISLNK(entry.external_attr>>16), "unsafe_zip_member")
                raw = package.read(entry)
                require(len(raw)==entry.file_size, "member_length")
                members[name] = raw
    except (zipfile.BadZipFile, RuntimeError, OSError) as error:
        raise VerificationRefused("unreadable_package") from error
    require(META.issubset(members), "missing_metadata")
    manifest = decode(members["manifest.json"])
    require(type(manifest) is dict and set(manifest)=={"format_version","company_id","snapshot_id","inventory_sha256","members","rule"}
            and manifest["rule"]=="hash actual member bytes; manifest excluded from its own member list; no trusted receipt in package", "manifest_fields")
    require(manifest.get("format_version")==FORMAT
            and manifest.get("company_id")==expected["company_id"]
            and manifest.get("snapshot_id")==expected["snapshot_id"], "manifest_scope")
    listed = {}
    for row in manifest["members"]:
        require(type(row) is dict and set(row)=={"path","byte_count","sha256"}, "manifest_member_shape")
        require(row["path"] not in listed and row["path"]!="manifest.json", "manifest_duplicate_or_self")
        listed[row["path"]] = row
    require(set(listed)==set(members)-{"manifest.json"}, "manifest_scope_mismatch")
    for name, row in listed.items():
        require(str(len(members[name]))==row["byte_count"], "manifest_byte_count")
        require_hash(members[name], row["sha256"])
    inventory = decode(members["inventory.json"])
    require(inventory==expected["inventory"], "independent_inventory_mismatch")
    require(manifest["inventory_sha256"]==sha(members["inventory.json"]), "inventory_digest")
    scope = decode(members["scope.json"])
    require(set(scope)=={"company","snapshot_id","period","format_version","product_version", "artifact_sha256","schema_version","state"}
            and scope["state"]=="private_candidate_not_published", "scope_fields")
    require(scope["company"]==expected["company_identity"] and scope["company"]["company_id"]==expected["company_id"]
            and scope["snapshot_id"]==expected["snapshot_id"] and scope["period"]==expected["period"]
            and scope["format_version"]==FORMAT and scope["product_version"]==expected["product_version"]
            and scope["artifact_sha256"]==expected["artifact_sha256"]
            and scope["schema_version"]==expected["schema_version"], "independent_scope_mismatch")
    require(decode(members["original-provenance.json"])==expected["original_provenance"], "independent_provenance_mismatch")
    require(set(inventory)=={"included","supporting","excluded","unresolved","suspected_duplicates",
                            "out_of_period","unreviewed_originals"}, "inventory_sections")
    require(not inventory["unresolved"] and not inventory["unreviewed_originals"], "unresolved_scope")
    origins = {}
    expected_paths = set()
    for original in expected["originals"]:
        key = original["document_id"], original["document_version"]
        require(key not in origins and original["company_id"]==expected["company_id"], "original_identity")
        origins[key] = original
        path = original["package_path"]
        require(path=="originals/"+original["sha256"]+".bin" and path in members, "original_path")
        require(str(len(members[path]))==original["byte_count"], "original_binding_byte_count")
        require_hash(members[path], original["sha256"])
        expected_paths.add(path)
    require({n for n in members if n.startswith("originals/")}==expected_paths, "original_member_scope")
    all_reviews, all_catalogues, included, linked = {}, {}, {}, set()
    for section in ("included","supporting","excluded","unresolved","suspected_duplicates","out_of_period"):
        for row in inventory[section]:
            review, decision = row["review"], row["catalogue"]
            key = item_key(review["item"])
            require(key[0]==expected["company_id"], "review_company")
            require(key not in all_reviews or all_reviews[key]==review, "conflicting_review")
            all_reviews[key] = review
            if decision is not None:
                require(item_key(decision["item"])==key and bool(decision["reason"].strip()), "catalogue_review_reason")
                require(key not in all_catalogues or all_catalogues[key]==decision, "conflicting_catalogue")
                all_catalogues[key] = decision
            primary = 0
            seen = set()
            for link in review["evidence"]:
                original = link["original"]
                identity = original["document_id"], original["document_version"]
                require(identity not in seen and origins.get(identity)==original, "exact_evidence_version")
                require(link["role"] in ("primary","supporting"), "typed_evidence")
                seen.add(identity); linked.add(identity)
                primary += link["role"]=="primary"
            require(primary==1, "one_primary_evidence")
            fields = review["fields"]
            if section=="included":
                require(key not in included and decision is not None and decision["state"]=="verified"
                        and decision["duplicate_state"]=="distinct_item", "included_catalogue_identity")
                require(fields["kind"] in ("receipt","invoice","credit_note") and fields["gross"] is not None, "included_document_kind")
                issued = date.fromisoformat(fields["issue_date"])
                require(date.fromisoformat(expected["period"]["start"])<=issued<date.fromisoformat(expected["period"]["end_exclusive"]), "included_period")
                included[key] = review
            elif section in ("excluded","supporting"):
                require(decision is not None and decision["state"]=="excluded", "explicit_exclusion_required")
            elif section=="out_of_period":
                issued = date.fromisoformat(fields["issue_date"])
                require(not date.fromisoformat(expected["period"]["start"])<=issued<date.fromisoformat(expected["period"]["end_exclusive"]), "false_out_of_period")
    require(linked==set(origins), "unreviewed_original_binding")
    excluded_keys = {item_key(row["review"]["item"]) for section in ("supporting","excluded") for row in inventory[section]}
    require(all(item_key(row["review"]["item"]) in excluded_keys for row in inventory["suspected_duplicates"]), "unresolved_suspected_duplicate")
    sums, policies = {}, {}
    for key, review in included.items():
        fields = review["fields"]
        units, currency, scale, policy = money(fields["gross"])
        require((fields["kind"]=="credit_note" and units<=0) or
                (fields["kind"] in ("receipt","invoice") and units>=0), "document_amount_sign")
        if fields["net"] is not None and fields["tax"] is not None:
            net, tax = money(fields["net"]), money(fields["tax"])
            require(net[1:]==tax[1:]==(currency,scale,policy) and net[0]+tax[0]==units, "tax_split")
        if fields["kind"]=="credit_note":
            target = included.get(item_key(fields["credit_for"]))
            require(target is not None and target["fields"]["kind"] in ("receipt","invoice")
                    and money(target["fields"]["gross"])[1:]==(currency,scale,policy), "global_included_credit_target")
        require(currency not in policies or policies[currency]==(scale,policy), "mixed_currency_policy")
        policies[currency] = scale,policy
        sums[currency] = sums.get(currency,0)+units
    totals = {}
    for currency, units in sums.items():
        scale = policies[currency][0]
        whole, fraction = divmod(abs(units),10**scale)
        totals[currency] = ('-' if units<0 else '')+str(whole)+(('.'+str(fraction).zfill(scale)) if scale else '')
    actual_totals = decode(members["totals.json"])
    require(set(actual_totals)=={"per_currency","basis","included_item_versions"}
            and actual_totals["basis"]=="signed gross of distinct included business-item review versions, once each; no FX", "totals_basis")
    require(actual_totals["per_currency"]==totals==expected["per_currency_totals"], "independent_totals")
    require({item_key(v) for v in actual_totals["included_item_versions"]}==set(included)
            and len(actual_totals["included_item_versions"])==len(included), "total_item_scope")
    versions = decode(members["source-versions.json"])
    require(versions["originals"]==expected["originals"], "original_record_versions")
    require({item_key(v["item"]):v for v in versions["reviews"]}==all_reviews
            and len(versions["reviews"])==len(all_reviews), "review_record_versions")
    require({item_key(v["item"]):v for v in versions["catalogues"]}==all_catalogues
            and len(versions["catalogues"])==len(all_catalogues), "catalogue_record_versions")
    completeness = decode(members["completeness.json"])
    require(completeness==expected["completeness"], "independent_completeness_statement")
    require(completeness["ready_for_independent_verification"] is True and not completeness["unresolved"]
            and type(completeness["limits"]) is list and len(completeness["limits"])>=3, "completeness_limits")
    # CSV is checked independently of its self-described manifest hash too.
    rows = list(csv.reader(io.StringIO(members["reviewed.csv"].decode('utf-8'))))
    require(rows and rows[0]==["item_id","review_revision","kind","issue_date","gross","net","tax","currency"], "csv_header")
    expected_rows = []
    for key, review in included.items():
        name = key[1]
        if name.lstrip().startswith(('=','+','-','@')) or any(c in name for c in '\t\r\n'): name="'"+name
        f = review["fields"]
        expected_rows.append([name,str(key[2]),f["kind"],f["issue_date"],f["gross"]["amount"],
            '' if f["net"] is None else f["net"]["amount"],'' if f["tax"] is None else f["tax"]["amount"],f["gross"]["currency"]])
    require(rows[1:]==expected_rows, "csv_reviewed_fields")
    return VerifiedCandidate(expected["company_id"],expected["snapshot_id"],sha(package_bytes),len(package_bytes),
        sha(members["manifest.json"]),sha(members["inventory.json"]),expected_sha256,
        expected["approved_scope_ref"],expected["independent_fixture_ref"],expected["artifact_sha256"])


def verify_candidate(package_bytes, expected_bytes, expected_sha256):
    try:
        return _verify_candidate(package_bytes, expected_bytes, expected_sha256)
    except VerificationRefused:
        raise
    except (KeyError, TypeError, ValueError, UnicodeError, NotImplementedError, OverflowError):
        raise VerificationRefused("candidate_schema_or_content_invalid") from None


def _verify_published(package_bytes, receipt_bytes, trusted_receipt_sha256, expected_bytes, expected_sha256):
    """Receipt expectation is pinned OUTSIDE product/package/DB, fixture only."""
    require_hash(receipt_bytes,trusted_receipt_sha256)
    receipt = decode(receipt_bytes)
    verified = verify_candidate(package_bytes,expected_bytes,expected_sha256)
    require(receipt["schema"]=="zeoerp-unsigned-fixture-publication/v1" and receipt["state"]=="published_frozen",
            "fixture_receipt_schema_state")
    bindings = {"company_id":verified.company_id,"snapshot_id":verified.snapshot_id,
        "format_version":FORMAT,"output_sha256":verified.output_sha256,"output_byte_count":str(verified.output_bytes),
        "manifest_sha256":verified.manifest_sha256,"inventory_sha256":verified.inventory_sha256,
        "expectations_sha256":verified.expectations_sha256,"approved_scope_ref":verified.approved_scope_ref,
        "independent_fixture_ref":verified.independent_fixture_ref,"artifact_sha256":verified.product_artifact_sha256}
    require(all(receipt.get(k)==v for k,v in bindings.items()), "protected_receipt_binding_mismatch")
    require(receipt.get("publication_revision")==1 and receipt.get("fixture_only") is True, "fixture_receipt_revision")
    return verified


def verify_published(package_bytes, receipt_bytes, trusted_receipt_sha256, expected_bytes, expected_sha256):
    try:
        return _verify_published(package_bytes,receipt_bytes,trusted_receipt_sha256,expected_bytes,expected_sha256)
    except VerificationRefused:
        raise
    except (KeyError, TypeError, ValueError, UnicodeError, NotImplementedError, OverflowError):
        raise VerificationRefused("protected_receipt_schema_or_binding_invalid") from None
