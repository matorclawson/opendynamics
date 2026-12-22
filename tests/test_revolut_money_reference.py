import unittest
from tools.revolut_money_reference import minor_units, parse_payload


def parse_amount(value, scale=2):
    return minor_units(parse_payload(('{"amount":' + value + '}').encode())['amount'], scale)


class RevolutMoneyReferenceTest(unittest.TestCase):
    def test_signed_decimal_and_large_integer_exactness(self):
        self.assertEqual(parse_amount('-153.32'), -15332)
        self.assertEqual(parse_amount('90071992547409.93'), 9007199254740993)
        self.assertEqual(parse_amount('92233720368547758.07'), 2**63 - 1)
        self.assertEqual(parse_amount('-92233720368547758.08'), -(2**63))
        self.assertEqual(parse_amount('-0.00'), 0)
        self.assertEqual(parse_amount('123', 0), 123)

    def test_rejects_precision_overflow_exponent_and_non_numeric(self):
        for token in ('1.001', '92233720368547758.08', '-92233720368547758.09', '1e2',
                      'NaN', 'Infinity', 'true', '"1.00"'):
            with self.subTest(token=token), self.assertRaises(ValueError):
                parse_amount(token)
        for scale in (-1, 10, True, 2.0):
            with self.subTest(scale=scale), self.assertRaises(ValueError):
                parse_amount('1', scale)

    def test_rejects_duplicate_keys_before_interpreting_amount(self):
        with self.assertRaises(ValueError):
            parse_payload(b'{"amount":1,"amount":2}')
        with self.assertRaises(ValueError):
            parse_payload(b'{"nested":{"id":1,"id":2}}')


if __name__ == '__main__':
    unittest.main()
