import unittest

from trckr_closed_run_input import audit


def receipt(key, n):
    return {"id": key, "status": "completed", "usage": {"input_tokens": n}}


def fixture(*rows):
    return {"manifest": {"run_id": "dot-1", "source": "fixture", "status": "closed",
                         "complete": True, "request_ids": ["a", "b"]}, "receipts": list(rows)}


class ClosedRunInputTest(unittest.TestCase):
    def test_gross_input_without_cache_split_and_duplicate_receipt(self):
        result = audit(fixture(receipt("a", 100), receipt("b", 300), receipt("a", 100)))
        self.assertEqual(result["total_input_tokens"], 400)
        self.assertFalse(result["cache_split_computed"])

    def test_missing_post_tool_call(self):
        result = audit(fixture(receipt("a", 100)))
        self.assertIsNone(result["total_input_tokens"])
        self.assertEqual(result["missing_request_ids"], ["b"])
        self.assertEqual(result["matched_input_tokens_partial"], 100)

    def test_conflicting_receipts_not_resolved_by_order(self):
        result = audit(fixture(receipt("a", 100), receipt("b", 300), receipt("a", 101)))
        self.assertIsNone(result["total_input_tokens"])
        self.assertEqual(result["conflicting_request_ids"], ["a"])

    def test_incomplete_manifest_with_all_seen_receipts(self):
        d = fixture(receipt("a", 100), receipt("b", 300))
        d["manifest"]["complete"] = False
        self.assertIsNone(audit(d)["total_input_tokens"])

    def test_bad_counter_and_foreign_call(self):
        result = audit(fixture(receipt("a", True), receipt("b", 300), receipt("c", 80)))
        self.assertEqual(result["invalid_request_ids"], ["a"])
        self.assertEqual(result["foreign_request_ids"], ["c"])
        self.assertIsNone(result["total_input_tokens"])

    def test_final_stream_envelope(self):
        d = fixture(receipt("a", 100), {"type": "response.completed", "response": receipt("b", 20)})
        self.assertEqual(audit(d)["total_input_tokens"], 120)

    def test_duplicate_manifest_ids_refused(self):
        d = fixture(receipt("a", 100))
        d["manifest"]["request_ids"] = ["a", "a"]
        with self.assertRaises(ValueError):
            audit(d)


if __name__ == "__main__":
    unittest.main()
