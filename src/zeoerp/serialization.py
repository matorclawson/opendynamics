"""Strict canonical JSON and digests of stored bytes, never normalized hashes."""

from __future__ import annotations

import hashlib
import hmac
import json
import re


MAX_JSON_BYTES = 16 * 1024 * 1024
_SHA256 = re.compile(r"[0-9a-f]{64}")


class SerializationError(ValueError):
    """A value or stored representation is outside the canonical contract."""


def _validate(value: object, depth: int = 0) -> None:
    if depth > 64:
        raise SerializationError("JSON nesting exceeds the supported limit")
    if value is None or type(value) in (str, bool, int):
        return
    if type(value) is list:
        for entry in value:
            _validate(entry, depth + 1)
        return
    if type(value) is dict:
        for key, entry in value.items():
            if type(key) is not str:
                raise SerializationError("JSON object keys must be strings")
            _validate(entry, depth + 1)
        return
    raise SerializationError("use JSON primitives; monetary values must be strings")


def canonical_json(value: object) -> bytes:
    """UTF-8, no BOM, sorted keys, compact separators and exactly one LF."""
    _validate(value)
    try:
        result = (json.dumps(value, ensure_ascii=False, sort_keys=True,
                             separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
    except (ValueError, UnicodeError) as error:
        raise SerializationError("value cannot be represented as canonical UTF-8 JSON") from error
    if len(result) > MAX_JSON_BYTES:
        raise SerializationError("canonical JSON exceeds the byte limit")
    return result


def _pairs(entries: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in entries:
        if key in result:
            raise SerializationError("duplicate JSON key")
        result[key] = value
    return result


def _no_fractional_number(value: str) -> object:
    raise SerializationError("fractional JSON numbers are forbidden; use decimal strings")


def load_canonical_json(stored: bytes) -> object:
    if type(stored) is not bytes or len(stored) > MAX_JSON_BYTES:
        raise SerializationError("stored JSON must be bounded bytes")
    try:
        value = json.loads(stored.decode("utf-8"), object_pairs_hook=_pairs,
                           parse_float=_no_fractional_number,
                           parse_constant=_no_fractional_number)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise SerializationError("invalid canonical JSON") from error
    if canonical_json(value) != stored:
        raise SerializationError("stored JSON is not the exact canonical representation")
    return value


def sha256_bytes(stored: bytes) -> str:
    if type(stored) is not bytes:
        raise SerializationError("digest input must be the actual stored bytes")
    return hashlib.sha256(stored).hexdigest()


def require_sha256(stored: bytes, expected: str) -> None:
    """Compare against an independently admitted digest, not a package claim."""
    if type(expected) is not str or not _SHA256.fullmatch(expected):
        raise SerializationError("expected digest must be lowercase SHA256 hex")
    if not hmac.compare_digest(sha256_bytes(stored), expected):
        raise SerializationError("stored-byte digest mismatch")
