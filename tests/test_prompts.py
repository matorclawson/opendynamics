import unittest

from zeoerp.prompts import confirmation_prompt, display_money


class PromptControls(unittest.TestCase):
    def test_exact_integer_money_and_bounded_confirmation_text(self):
        self.assertEqual(display_money("USD", 123456, 2), "USD 1,234.56")
        self.assertEqual(display_money("JPY", 1234, 0), "JPY 1,234")
        text = confirmation_prompt("ord_fixture", 1,
            [{"product_id": "tea", "quantity": 2, "unit_price_minor": 250}],
            "USD", 2, 500, "prompt_fixture")
        self.assertEqual(text, "Order ord_fixture (draft version 1)\n"
                         "2 x tea at USD 2.50 = USD 5.00\nTotal: USD 5.00\n"
                         "Reply YES or CONFIRM to reserve this exact order.\n"
                         "Reference: prompt_fixture")
        with self.assertRaisesRegex(ValueError, "INVALID_MONEY"):
            display_money("USD", 2.5, 2)


if __name__ == "__main__":
    unittest.main()
