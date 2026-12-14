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

from muse_cache_estimate import chain_estimate
class TestChain(unittest.TestCase):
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

    def test_example_components(self):
        # synthetic rows reproducing chain math: root 100->150->120, child 80->80
        rows=[
         {"agent_id":"root","message_id":"1","created_at":"t1","input_tokens":100,"output_tokens":10},
         {"agent_id":"root","message_id":"2","created_at":"t2","input_tokens":150,"output_tokens":10},
         {"agent_id":"root","message_id":"3","created_at":"t3","input_tokens":120,"output_tokens":10},
         {"agent_id":"child","message_id":"1","created_at":"t1","input_tokens":80,"output_tokens":5},
         {"agent_id":"child","message_id":"2","created_at":"t2","input_tokens":80,"output_tokens":5}]
        r=chain_estimate(rows, root_agent_id="root", rates={"input":1.25,"output":4.25,"cache_read":0.15})
        self.assertEqual(r["first_row_sum"],180)
        self.assertEqual(r["chain_cached"],100+120+80)
        self.assertEqual(r["chain_fresh"],50)
        self.assertEqual(r["total_input"],530)
        self.assertEqual(r["fresh_point"], 150)
        self.assertEqual(r["cached_point"], 380)
        self.assertEqual(r["cached_low"],300)
        self.assertEqual(r["cached_high"],380)  # +inherited 80
        self.assertEqual(r["fresh_low"],150); self.assertEqual(r["fresh_high"],230)
        self.assertIn("flat_cost",r["money"]); self.assertIn("cost_range",r["money"])
        self.assertEqual(len(r["money"]["cost_range"]),2)


class TestNoCacheCeiling(unittest.TestCase):
    def test_overlap_is_inferred_and_the_ceiling_is_the_flat_cost(self):
        # One agent, 100k then 110k input. Equal-length overlap is not proof
        # of a cache hit, so the guaranteed bound must allow zero cached.
        rows = [
            {"agent_id":"a","message_id":"1","created_at":"t1","input_tokens":100_000,"output_tokens":0},
            {"agent_id":"a","message_id":"2","created_at":"t2","input_tokens":110_000,"output_tokens":0},
        ]
        r = chain_estimate(rows, root_agent_id="a",
                           rates={"input": 1.25, "output": 4.25, "cache_read": 0.15})
        self.assertNotIn("proven_floor_pct", r)
        self.assertEqual(r["inferred_overlap_pct"], 47.619)
        self.assertEqual(r["cached_floor"], 0)
        self.assertEqual(r["money"]["cost_range"], [0.15, 0.15])
        self.assertEqual(r["money"]["no_cache_cost"], 0.26)
        self.assertGreaterEqual(r["money"]["no_cache_cost"], max(r["money"]["cost_range"]))

