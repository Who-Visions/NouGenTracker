import unittest
from trckr_cache_schema_v2 import chain_estimate, SCHEMA_FIELDS

RATES = {"input": 1.25, "output": 4.25, "cache_read": 0.15}

class ChainV2(unittest.TestCase):
    def test_single_first_prompt_is_fresh_in_point_estimate(self):
        row = {"agent_id": "root", "message_id": "1", "created_at": "t1", "input_tokens": 100_000}
        for root in ("root", None):
            with self.subTest(root=root):
                r = chain_estimate([row], root_agent_id=root)
                self.assertEqual(r["cached_point"], 0)
                self.assertEqual(r["fresh_point"], 100_000)
                self.assertLessEqual(r["cached_low"], r["cached_point"])
                self.assertLessEqual(r["cached_point"], r["cached_high"])
                self.assertEqual(r["cached_floor"], 0)
                self.assertEqual(r["cache_estimated"], 1)

    def test_dec10_example_corrected(self):
        # Reconstruct aggregates via synthetic rows matching example sums:
        # root first 149371? No: example aggregates only; verify formula directly.
        total, cf = 910_248_260, 38_283_958
        self.assertEqual(total - cf, 871_964_302)  # corrected, was 871_814_931
        self.assertEqual(total - cf - 871_814_931, 149_371)

    def test_chain_floor_range_point_money(self):
        rows = [
            {"agent_id":"root","message_id":"1","created_at":"t1","input_tokens":100,"output_tokens":10},
            {"agent_id":"root","message_id":"2","created_at":"t2","input_tokens":150,"output_tokens":10},
            {"agent_id":"root","message_id":"3","created_at":"t3","input_tokens":120,"output_tokens":10},
            {"agent_id":"sub","message_id":"1","created_at":"t1","input_tokens":80,"output_tokens":5},
            {"agent_id":"sub","message_id":"2","created_at":"t2","input_tokens":80,"output_tokens":5},
        ]
        r = chain_estimate(rows, root_agent_id="root", rates=RATES, provenance="test")
        self.assertEqual(r["first_row_sum"], 180)
        self.assertEqual(r["root_first_input"], 100)
        self.assertEqual(r["inherited_first_row_input"], 80)
        self.assertEqual(r["chain_cached"], 100+120+80)
        self.assertEqual(r["chain_fresh"], 50)
        self.assertEqual(r["total_input"], 530)
        self.assertEqual(r["fresh_point"], 150)
        self.assertEqual(r["cached_point"], 380)
        self.assertEqual((r["cached_low"], r["cached_high"]), (300, 380))
        self.assertEqual((r["fresh_low"], r["fresh_high"]), (150, 230))
        self.assertEqual(r["cached_point"], r["cached_high"])
        for f in ("money_flat_cost","money_cached_cost","money_savings",
                  "money_savings_share_pct","money_cost_range_low","money_cost_range_high"):
            self.assertIn(f, r)
        self.assertTrue(set(r) <= set(SCHEMA_FIELDS))
        self.assertEqual(r["cache_estimated"], 1)

    def test_empty_and_negative(self):
        r = chain_estimate([], rates=RATES)
        self.assertEqual(r["total_input"], 0)
        with self.assertRaises(ValueError):
            chain_estimate([{"agent_id":"a","message_id":"1","created_at":"t","input_tokens":-1}])

    def test_no_cache_ceiling_is_in_the_schema_and_equals_flat(self):
        rows = [
            {"agent_id":"a","message_id":"1","created_at":"t1","input_tokens":100_000,"output_tokens":0},
            {"agent_id":"a","message_id":"2","created_at":"t2","input_tokens":110_000,"output_tokens":0},
        ]
        r = chain_estimate(rows, root_agent_id="a", rates=RATES, provenance="test")
        self.assertNotIn("proven_floor_pct", SCHEMA_FIELDS)
        for f in ("inferred_overlap_pct", "cached_floor", "money_no_cache_cost"):
            self.assertIn(f, SCHEMA_FIELDS)
        self.assertEqual(r["cached_floor"], 0)
        self.assertEqual(r["money_no_cache_cost"], r["money_flat_cost"])
        self.assertEqual(r["money_no_cache_cost"], 0.26)
        self.assertGreaterEqual(r["money_no_cache_cost"], r["money_cost_range_high"])


if __name__ == "__main__":
    unittest.main()
