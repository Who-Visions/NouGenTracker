import unittest
from muse_cache_estimate import estimate, estimate_rows

class TestMuseCacheEstimate(unittest.TestCase):
    def test_fresh_is_total_minus_reread(self):
        r = estimate(1000, 900, output=50)
        self.assertEqual(r["fresh_input"], 100)
        self.assertEqual(r["cache_estimated_total"], 900)
        self.assertEqual(r["cache_estimated"], 1)
    def test_same_value_rows_are_reread(self):
        rows = estimate_rows([{"total_input": 500}, {"total_input": 500}, {"total_input": 600}])
        self.assertEqual(rows[1]["fresh_input"], 0)
        self.assertEqual(rows[2]["fresh_input"], 100)
    def test_reread_cannot_exceed_total(self):
        with self.assertRaises(ValueError):
            estimate(100, 200)

if __name__ == "__main__":
    unittest.main()
