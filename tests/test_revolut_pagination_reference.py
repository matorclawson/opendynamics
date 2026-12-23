"""Synthetic examples, not a provider integration or completeness proof."""
import unittest
from tools.revolut_pagination_reference import assess_page, parse_time


class PaginationReferenceTest(unittest.TestCase):
    def test_full_page_boundary_can_hide_tied_transactions(self):
        timestamp = '2026-01-01T10:00:00Z'
        transactions = [{'id': str(i), 'created_at': timestamp} for i in range(3)]
        page = transactions[:2]
        result = assess_page(page, 2, '2026-01-02T00:00:00Z')
        self.assertTrue(result.boundary_may_be_incomplete)
        # The documented exclusive cursor excludes the third tied transaction.
        next_page = [row for row in transactions if parse_time(row['created_at']) < result.next_to]
        self.assertEqual(next_page, [])
        self.assertEqual(len(transactions) - len(page), 1)

    def test_full_page_is_ambiguous_even_without_visible_tie(self):
        rows = [{'created_at': '2026-01-01T11:00:00Z'}, {'created_at': '2026-01-01T10:00:00Z'}]
        self.assertTrue(assess_page(rows, 2, '2026-01-02T00:00:00Z').boundary_may_be_incomplete)
        self.assertFalse(assess_page(rows, 3, '2026-01-02T00:00:00Z').boundary_may_be_incomplete)
        self.assertIsNone(assess_page([], 3, '2026-01-02T00:00:00Z').next_to)

    def test_rejects_nonprogress_out_of_order_and_naive_times(self):
        for rows in ([{'created_at': '2026-01-02T00:00:00Z'}],
                     [{'created_at': '2026-01-01T09:00:00Z'}, {'created_at': '2026-01-01T10:00:00Z'}],
                     [{'created_at': '2026-01-01T10:00:00'}],
                     [{'created_at': '2026-01-01T10:00:00.1234567Z'}]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                assess_page(rows, 2, '2026-01-02T00:00:00Z')

    def test_compares_offsets_as_instants(self):
        rows = [{'created_at': '2026-01-01T11:00:00+01:00'}]
        result = assess_page(rows, 2, '2026-01-01T10:01:00Z')
        self.assertEqual(result.next_to, parse_time('2026-01-01T10:00:00Z'))


if __name__ == '__main__':
    unittest.main()
