"""JSON-lines conformance driver for ZeoERP receipt primitives."""

from dataclasses import asdict
from datetime import date
import json
import re
import sys

from zeoerp.catalogue import CatalogueRecord, CatalogueState, DuplicateState, inclusion_blockers
from zeoerp.documents import DocumentKind, ItemRef, OriginalRef, ReviewedFields
from zeoerp.money import CurrencyPolicy, Money, MoneyError, sum_by_currency
from zeoerp.review import EvidenceLink, EvidenceRole, ReviewRecord
from zeoerp.serialization import canonical_json, load_canonical_json, sha256_bytes


def money_value(item):
    units = item["minor_units"]
    if not isinstance(units, str) or not re.fullmatch(r"(?:0|-?[1-9][0-9]{0,37})", units):
        raise MoneyError("minor units must be a canonical decimal string")
    return Money(int(units), item["currency"], item["scale"], item["policy_version"])


def read_reviewed_fields(value):
    raw_date = value["issue_date"]
    issue_date = None if raw_date is None else date.fromisoformat(raw_date)
    if issue_date is not None and issue_date.isoformat() != raw_date:
        raise ValueError("issue_date must use YYYY-MM-DD")
    amounts = {
        name: None if value[name] is None else money_value(value[name])
        for name in ("gross", "net", "tax")
    }
    credit = value["credit_for"]
    return ReviewedFields(
        kind=DocumentKind(value["kind"]),
        issue_date=issue_date,
        credit_for=None if credit is None else ItemRef(**credit),
        **amounts,
    )


def reviewed_fields(value):
    fields = read_reviewed_fields(value)
    return {
        "kind": fields.kind.value,
        "issue_date": None if fields.issue_date is None else fields.issue_date.isoformat(),
        "gross": None if fields.gross is None else fields.gross.as_text(),
        "net": None if fields.net is None else fields.net.as_text(),
        "tax": None if fields.tax is None else fields.tax.as_text(),
        "credit_for": None if fields.credit_for is None else asdict(fields.credit_for),
        "unresolved": list(fields.unresolved_reasons()),
    }


def catalogue_preflight(request):
    raw_review = request["review"]
    raw_catalogue = request["catalogue"]
    original = OriginalRef(
        raw_review["original_company"], "synthetic-original", 1, "synthetic-blob", "0" * 64, 1,
    )
    previous = raw_review["previous"]
    review = ReviewRecord(
        item=ItemRef(**raw_review["item"]),
        fields=read_reviewed_fields(raw_review["fields"]),
        evidence=(EvidenceLink(original, EvidenceRole.PRIMARY),),
        decision_id="synthetic-review",
        principal_ref="synthetic-reviewer",
        authority_ref="synthetic-review-authority",
        reason="synthetic review",
        previous=None if previous is None else ItemRef(**previous),
    )
    catalogue = CatalogueRecord(
        item=ItemRef(**raw_catalogue["item"]),
        state=CatalogueState(raw_catalogue["state"]),
        duplicate_state=DuplicateState(raw_catalogue["duplicate_state"]),
        decision_id="synthetic-catalogue",
        principal_ref="synthetic-cataloguer",
        authority_ref="synthetic-catalogue-authority",
        reason="synthetic catalogue decision",
    )
    return {"blockers": list(inclusion_blockers(review, catalogue))}


def run(request):
    match request["op"]:
        case "erp_money_parse":
            scales = request["scales"]
            if not isinstance(scales, dict):
                raise ValueError("scales must be an object")
            policy = CurrencyPolicy(request["policy_version"], scales)
            money = Money.parse(request["amount"], request["currency"], policy)
            value = {
                "amount": money.as_text(),
                "currency": money.currency,
                "minor_units": str(money.minor_units),
                "policy_version": money.policy_version,
                "scale": money.scale,
            }
        case "erp_money_totals":
            amounts = request["amounts"]
            if not isinstance(amounts, list):
                raise ValueError("amounts must be an array")
            value = sum_by_currency(money_value(item) for item in amounts)
        case "erp_reviewed_receipt_fields":
            return {"ok": True, "result": reviewed_fields(request["fields"])}
        case "erp_receipt_catalogue_preflight":
            return {"ok": True, "result": catalogue_preflight(request)}
        case "erp_receipt_json_encode":
            return canonical_reply(canonical_json(request["value"]))
        case "erp_receipt_json_check":
            encoded = request["stored_hex"]
            if not isinstance(encoded, str) or not re.fullmatch(r"(?:[0-9a-f]{2})*", encoded):
                raise ValueError("stored_hex must use lowercase byte pairs")
            stored = bytes.fromhex(encoded)
            load_canonical_json(stored)
            return canonical_reply(stored)
        case _:
            raise ValueError("unknown operation")
    return {"ok": True, "result": {"canonical": canonical_json(value).decode("utf-8")}}


def canonical_reply(stored):
    return {"ok": True, "result": {"canonical": stored.decode("utf-8"), "sha256": sha256_bytes(stored)}}


def main():
    for line in sys.stdin:
        try:
            response = run(json.loads(line))
        except (KeyError, TypeError, ValueError):
            response = {"ok": False, "error": "invalid", "message": "invalid receipt contract request"}
        print(json.dumps(response, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
