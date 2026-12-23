"""Behavior checks for the first product primitives; no product acceptance claim."""

from decimal import Decimal, localcontext
import unittest

from zeoerp.money import CurrencyPolicy, Money, MoneyError, sum_by_currency, validate_tax_split
from zeoerp.serialization import (
    SerializationError, canonical_json, load_canonical_json, require_sha256, sha256_bytes,
)


class MoneyTests(unittest.TestCase):
    def setUp(self):
        self.policy = CurrencyPolicy("synthetic-scale-v1", {"EUR": 2, "USD": 2, "JPY": 0})

    def money(self, text, currency="EUR"):
        return Money.parse(text, currency, self.policy)

    def test_large_decimal_is_exact_even_under_small_decimal_context(self):
        with localcontext() as context:
            context.prec = 2
            total = self.money("9007199254740993.01") + self.money("0.09")
        self.assertEqual(total.minor_units, 900719925474099310)
        self.assertEqual(total.as_text(), "9007199254740993.10")

    def test_padding_and_negative_zero_have_one_text_representation(self):
        for text in ("1", "1.0", "1.00"):
            with self.subTest(text=text):
                self.assertEqual(self.money(text).as_text(), "1.00")
        self.assertEqual(self.money("-0.00").as_text(), "0.00")

    def test_precision_is_rejected_not_rounded(self):
        for text in ("1.001", "1.230"):
            with self.subTest(text=text), self.assertRaises(MoneyError):
                self.money(text)

    def test_non_decimal_and_implicit_numeric_inputs_refuse(self):
        invalid = ("NaN", "Infinity", "-Infinity", "1e2", "+1", " 1", "1 ",
                   "01.00", ".25", "1.", "١.٢", "", 0.1, 1, True, None)
        for text in invalid:
            with self.subTest(text=text), self.assertRaises(MoneyError):
                self.money(text)

    def test_zero_scale_and_explicit_other_scale(self):
        self.assertEqual(self.money("123", "JPY").as_text(), "123")
        with self.assertRaises(MoneyError):
            self.money("123.0", "JPY")
        explicit = CurrencyPolicy("synthetic-three-decimals-v1", {"KWD": 3})
        self.assertEqual(Money.parse("1.025", "KWD", explicit).as_text(), "1.025")

    def test_currency_must_be_valid_and_explicitly_admitted(self):
        for currency in ("eur", "EU", "EURO", "E1R", "AUD", 1, None):
            with self.subTest(currency=currency), self.assertRaises(MoneyError):
                self.money("1.00", currency)

    def test_policy_does_not_change_when_input_map_is_mutated(self):
        declarations = {"EUR": 2}
        policy = CurrencyPolicy("fixture-v1", declarations)
        declarations["EUR"] = 0
        self.assertEqual(Money.parse("1.23", "EUR", policy).as_text(), "1.23")
        with self.assertRaises(TypeError):
            policy.scales["EUR"] = 0

    def test_invalid_scale_and_version_are_rejected(self):
        for scale in (True, -1, 7, 2.0):
            with self.subTest(scale=scale), self.assertRaises(MoneyError):
                CurrencyPolicy("fixture-v1", {"EUR": scale})
        with self.assertRaises(MoneyError):
            CurrencyPolicy("", {"EUR": 2})

    def test_currency_scale_and_policy_mismatch_never_combine(self):
        incompatible = (
            self.money("1.00", "USD"),
            Money(100, "EUR", 3, self.policy.version),
            Money(100, "EUR", 2, "another-policy"),
        )
        for other in incompatible:
            with self.subTest(other=other), self.assertRaises(MoneyError):
                self.money("1.00") + other

    def test_totals_remain_separate_and_preserve_signed_credits(self):
        amounts = [self.money("10.01"), self.money("2.09"), self.money("-0.10"),
                   self.money("3.40", "USD")]
        self.assertEqual(sum_by_currency(amounts), {"EUR": "12.00", "USD": "3.40"})
        self.assertEqual(sum_by_currency([]), {})

    def test_totals_reject_mixed_policy_versions(self):
        with self.assertRaises(MoneyError):
            sum_by_currency([self.money("1.00"), Money(1, "USD", 2, "other")])

    def test_overflow_refuses_instead_of_rounding(self):
        largest = self.money("9" * 38, "JPY")
        with self.assertRaises(MoneyError):
            largest + self.money("1", "JPY")
        with self.assertRaises(MoneyError):
            self.money("9" * 39, "JPY")
        with self.assertRaises(MoneyError):
            Money(True, "EUR", 2, "fixture")

    def test_integer_accumulation_does_not_overflow_a_cancelling_subtotal(self):
        largest = self.money("9" * 38, "JPY")
        credit = self.money("-" + "9" * 38, "JPY")
        self.assertEqual(sum_by_currency([largest, largest, credit]),
                         {"JPY": "9" * 38})

    def test_tax_arithmetic_and_unknown_tax_are_not_silently_accepted(self):
        validate_tax_split(net=self.money("10.00"), tax=self.money("2.00"),
                           gross=self.money("12.00"))
        with self.assertRaises(MoneyError):
            validate_tax_split(net=self.money("10.00"), tax=self.money("2.00"),
                               gross=self.money("12.01"))
        with self.assertRaises(MoneyError):
            validate_tax_split(net=self.money("10.00"), tax=None,
                               gross=self.money("10.00"))


class SerializationTests(unittest.TestCase):
    def test_exact_utf8_canonical_representation(self):
        value = {"z": 2, "amount": "1.20", "merchant": "café", "reviewed": False}
        expected = '{"amount":"1.20","merchant":"café","reviewed":false,"z":2}\n'.encode()
        self.assertEqual(canonical_json(value), expected)
        self.assertEqual(load_canonical_json(expected), value)

    def test_key_order_does_not_change_serialized_bytes(self):
        self.assertEqual(canonical_json({"b": 2, "a": 1}),
                         canonical_json({"a": 1, "b": 2}))

    def test_fractional_nonfinite_and_implicit_object_encodings_refuse(self):
        for value in (0.1, float("nan"), float("inf"), Decimal("1.20"), (1, 2), {1: "x"}):
            with self.subTest(value=value), self.assertRaises(SerializationError):
                canonical_json(value)

    def test_duplicate_keys_and_json_numbers_refuse(self):
        for stored in (b'{"x":1,"x":2}\n', b'{"x":0.1}\n', b'{"x":NaN}\n',
                       b'{"x":Infinity}\n'):
            with self.subTest(stored=stored), self.assertRaises(SerializationError):
                load_canonical_json(stored)

    def test_noncanonical_whitespace_order_and_encoding_refuse(self):
        for stored in (b'{"x":1}', b'{"x":1}\n\n', b'{ "x":1}\n',
                       b'{"z":1,"a":2}\n', b'\xef\xbb\xbf{}\n', b'"\xff"\n',
                       b'{"x":-0}\n', b'{"x":"\\ud800"}\n'):
            with self.subTest(stored=stored), self.assertRaises(SerializationError):
                load_canonical_json(stored)

    def test_cycles_and_deep_objects_refuse(self):
        cycle = []
        cycle.append(cycle)
        with self.assertRaises(SerializationError):
            canonical_json(cycle)
        nested = None
        for _ in range(66):
            nested = [nested]
        with self.assertRaises(SerializationError):
            canonical_json(nested)

    def test_digest_hashes_stored_bytes_without_normalizing(self):
        canonical = b'{"x":1}\n'
        spaced = b'{ "x": 1 }\n'
        self.assertNotEqual(sha256_bytes(canonical), sha256_bytes(spaced))
        pin = sha256_bytes(canonical)
        require_sha256(canonical, pin)
        with self.assertRaises(SerializationError):
            require_sha256(spaced, pin)

    def test_digest_input_and_pin_must_be_explicit(self):
        for pin in ("", "0" * 63, "Z" * 64, 1, None):
            with self.subTest(pin=pin), self.assertRaises(SerializationError):
                require_sha256(b"fixture", pin)
        with self.assertRaises(SerializationError):
            sha256_bytes("fixture")


if __name__ == "__main__":
    unittest.main()
