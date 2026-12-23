"""Exact amounts under an explicit, versioned currency-scale policy."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
import re
from types import MappingProxyType


MAX_MINOR_DIGITS = 38
_CURRENCY = re.compile(r"[A-Z]{3}")
_AMOUNT = re.compile(r"(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?")


class MoneyError(ValueError):
    """An amount or combination violates the declared monetary policy."""


def _currency(value: str) -> None:
    if type(value) is not str or not _CURRENCY.fullmatch(value):
        raise MoneyError("currency must be three uppercase ASCII letters")


def _scale(value: int) -> None:
    if type(value) is not int or not 0 <= value <= 6:
        raise MoneyError("currency scale must be an integer from zero to six")


@dataclass(frozen=True)
class CurrencyPolicy:
    """Caller-admitted scale declarations, not a default currency catalogue."""

    version: str
    scales: Mapping[str, int]

    def __post_init__(self) -> None:
        if type(self.version) is not str or not self.version.strip():
            raise MoneyError("a nonempty policy version is required")
        copied = dict(self.scales)
        if not copied:
            raise MoneyError("at least one explicit currency scale is required")
        for currency, scale in copied.items():
            _currency(currency)
            _scale(scale)
        object.__setattr__(self, "scales", MappingProxyType(copied))


@dataclass(frozen=True)
class Money:
    minor_units: int
    currency: str
    scale: int
    policy_version: str

    def __post_init__(self) -> None:
        if type(self.minor_units) is not int:
            raise MoneyError("minor units must be an integer, not a float or boolean")
        if abs(self.minor_units) >= 10 ** MAX_MINOR_DIGITS:
            raise MoneyError("amount exceeds the 38-digit minor-unit limit")
        _currency(self.currency)
        _scale(self.scale)
        if type(self.policy_version) is not str or not self.policy_version.strip():
            raise MoneyError("a nonempty policy version is required")

    @classmethod
    def parse(cls, text: str, currency: str, policy: CurrencyPolicy) -> Money:
        if not isinstance(policy, CurrencyPolicy):
            raise MoneyError("an explicit CurrencyPolicy is required")
        _currency(currency)
        if currency not in policy.scales:
            raise MoneyError("currency is absent from the admitted scale policy")
        if type(text) is not str or len(text) > MAX_MINOR_DIGITS + 8:
            raise MoneyError("amount must be a bounded decimal string")
        match = _AMOUNT.fullmatch(text)
        if match is None:
            raise MoneyError("amount must be plain decimal text without exponent or whitespace")
        sign, whole, fraction = match.groups()
        fraction = fraction or ""
        scale = policy.scales[currency]
        if len(fraction) > scale:
            raise MoneyError("amount precision exceeds the declared currency scale")
        units = int(whole + fraction.ljust(scale, "0"))
        return cls(-units if sign else units, currency, scale, policy.version)

    def as_text(self) -> str:
        sign = "-" if self.minor_units < 0 else ""
        digits = str(abs(self.minor_units)).zfill(self.scale + 1)
        if self.scale == 0:
            return sign + digits
        return sign + digits[:-self.scale] + "." + digits[-self.scale:]

    def _compatible(self, other: Money) -> None:
        if (self.currency, self.scale, self.policy_version) != (
            other.currency, other.scale, other.policy_version
        ):
            raise MoneyError("currency, scale and policy version must match")

    def __add__(self, other: object) -> Money:
        if not isinstance(other, Money):
            return NotImplemented
        self._compatible(other)
        return Money(self.minor_units + other.minor_units, self.currency,
                     self.scale, self.policy_version)


def sum_by_currency(amounts: Iterable[Money]) -> dict[str, str]:
    """Sum already-selected amounts; business-item selection is a separate rule.

    There is no FX conversion, combined total, review or duplicate resolution.
    """
    sums: dict[str, int] = {}
    scales: dict[str, int] = {}
    version: str | None = None
    for amount in amounts:
        if not isinstance(amount, Money):
            raise MoneyError("totals require Money values")
        if version is not None and amount.policy_version != version:
            raise MoneyError("totals cannot mix monetary policy versions")
        if amount.currency in scales and scales[amount.currency] != amount.scale:
            raise MoneyError("totals cannot mix scales for a currency")
        version = amount.policy_version
        scales[amount.currency] = amount.scale
        sums[amount.currency] = sums.get(amount.currency, 0) + amount.minor_units
    return {
        currency: Money(units, currency, scales[currency], version or "").as_text()
        for currency, units in sorted(sums.items())
    }


def validate_tax_split(*, net: Money, tax: Money, gross: Money) -> None:
    """Check supplied amounts only; missing tax is never inferred as zero."""
    if not all(isinstance(value, Money) for value in (net, tax, gross)):
        raise MoneyError("net, tax and gross must all be supplied Money values")
    combined = net + tax
    combined._compatible(gross)
    if combined != gross:
        raise MoneyError("net plus tax does not equal gross")
