"""JSON-lines conformance driver for ZeoERP receipt primitives."""

import json
import re
import sys

from zeoerp.money import CurrencyPolicy, Money, MoneyError, sum_by_currency
from zeoerp.serialization import canonical_json, load_canonical_json, sha256_bytes


def money_value(item):
    units = item["minor_units"]
    if not isinstance(units, str) or not re.fullmatch(r"(?:0|-?[1-9][0-9]{0,37})", units):
        raise MoneyError("minor units must be a canonical decimal string")
    return Money(int(units), item["currency"], item["scale"], item["policy_version"])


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
