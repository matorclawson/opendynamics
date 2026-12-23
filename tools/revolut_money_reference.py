"""Synthetic, lossless JSON-money reference; not a production connector."""
import json
import re


class NumberToken(str):
    """Original JSON numeric token, preserved before floating-point conversion."""


def _object_without_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate object key')
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError('non-finite JSON number')


def parse_payload(raw):
    if not isinstance(raw, bytes) or len(raw) > 2_000_000:
        raise ValueError('invalid or oversized payload')
    return json.loads(raw, parse_int=NumberToken, parse_float=NumberToken,
                      parse_constant=_reject_constant, object_pairs_hook=_object_without_duplicates)


def minor_units(token, scale):
    """Convert a plain decimal JSON number to signed int64 units without rounding."""
    if not isinstance(token, NumberToken) or type(scale) is not int or not 0 <= scale <= 9:
        raise ValueError('invalid money token or currency scale')
    if len(token) > 32 or not re.fullmatch(r'-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?', token):
        raise ValueError('money must be a plain decimal JSON number')
    negative = token.startswith('-')
    unsigned = token[1:] if negative else token
    whole, _, fraction = unsigned.partition('.')
    if len(fraction) > scale:
        raise ValueError('excess precision')
    amount = int(whole) * 10**scale + int(fraction.ljust(scale, '0') or '0')
    amount = -amount if negative else amount
    if not -(2**63) <= amount <= 2**63 - 1:
        raise ValueError('amount outside signed 64-bit range')
    return amount
