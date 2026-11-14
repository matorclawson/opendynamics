"""Private original-operation recovery. Never register this as a model tool.

This callable is an internal producer port, not an installed transport. The
owning adapter must admit its caller and supply a Broker-verifying context
factory. The consumer converts OriginalOperation to its own transport type.
"""

import asyncio
from dataclasses import dataclass
import re

from .ordering import Ordering, Refused, _json


@dataclass(frozen=True)
class OriginalOperation:
    message_sid: str
    tool: str
    arguments: dict
    operation_id: str


def normalize_mutation(tool: str, arguments: dict) -> tuple[dict, object]:
    """Validate closed wire arguments and derive the journal fingerprint input."""
    fields = {
        "create_draft_order": ({"lines"}, {"lines"}),
        "confirm_order": ({"order_id", "draft_version"}, {"order_id", "draft_version"}),
        "cancel_order": ({"order_id", "expected_version"}, {"order_id", "expected_version"}),
        "request_human_handoff": (set(), {"order_id", "reason"}),
    }
    if tool not in fields or type(arguments) is not dict:
        raise Refused("INVALID_RECOVERY_ARGUMENTS")
    required, allowed = fields[tool]
    if not required <= arguments.keys() or not arguments.keys() <= allowed:
        raise Refused("INVALID_RECOVERY_ARGUMENTS")
    # Detach nested mutable objects, reject non-JSON and nonfinite values.
    import json
    try:
        value = json.loads(_json(arguments))
    except (TypeError, ValueError):
        raise Refused("INVALID_RECOVERY_ARGUMENTS") from None
    if tool == "create_draft_order":
        lines = value["lines"]
        if type(lines) is not list or not 1 <= len(lines) <= 25:
            raise Refused("INVALID_RECOVERY_ARGUMENTS")
        for line in lines:
            if (type(line) is not dict or set(line) != {"product_id", "quantity"}
                    or type(line["product_id"]) is not str
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", line["product_id"])
                    or type(line["quantity"]) is not int or not 1 <= line["quantity"] <= 1000):
                raise Refused("INVALID_RECOVERY_ARGUMENTS")
        if len({line["product_id"] for line in lines}) != len(lines):
            raise Refused("INVALID_RECOVERY_ARGUMENTS")
        lines.sort(key=lambda line: line["product_id"])
        return value, lines
    if "order_id" in value and (type(value["order_id"]) is not str
                                 or not re.fullmatch(r"ord_[0-9a-f]{24}", value["order_id"])):
        raise Refused("INVALID_RECOVERY_ARGUMENTS")
    if tool == "request_human_handoff":
        value.setdefault("reason", "customer_request")
        if value["reason"] not in ("customer_request", "order_exception", "delivery_question"):
            raise Refused("INVALID_RECOVERY_ARGUMENTS")
        return value, {"order_id": value.get("order_id"), "reason": value["reason"]}
    revision = "draft_version" if tool == "confirm_order" else "expected_version"
    if type(value[revision]) is not int or not 1 <= value[revision] <= 2147483647:
        raise Refused("INVALID_RECOVERY_ARGUMENTS")
    return value, {"order_id": value["order_id"], "version": value[revision]}


class OriginalLookupBridge:
    def __init__(self, engine: Ordering, context_for_message):
        self.engine = engine
        self.context_for_message = context_for_message

    async def lookup_original(self, *, message_sid: str, tool: str, arguments: dict,
                              canonical_payload: object) -> OriginalOperation | None:
        normalized, expected = normalize_mutation(tool, arguments)
        try:
            equal = _json(expected) == _json(canonical_payload)
        except (TypeError, ValueError):
            equal = False
        if not equal:
            raise Refused("RECOVERY_PAYLOAD_MISMATCH")
        return await asyncio.to_thread(self._lookup, message_sid, tool, normalized, expected)

    def _lookup(self, sid, tool, normalized, expected):
        context = self.context_for_message(sid, tool)
        if context.message_sid != sid or context.discriminator != tool:
            raise Refused("INVALID_TRUSTED_CONTEXT")
        try:
            operation_id = self.engine.original_operation_id(context, tool, expected)
        except Refused as exc:
            if str(exc) == "NOT_FOUND":
                return None
            raise
        return OriginalOperation(sid, tool, normalized, operation_id)
