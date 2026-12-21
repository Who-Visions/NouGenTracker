import io
import json
import unittest
from unittest.mock import MagicMock, patch

from trckr_openai_receipt import ingest, make_turn


def receipt():
    return {"id": "resp_test", "status": "completed", "model": "gpt-6-luna",
            "created_at": 1797228000, "output_text": "not transmitted",
            "usage": {"input_tokens": 1000, "output_tokens": 80, "total_tokens": 1080,
                      "input_tokens_details": {"cached_tokens": 950},
                      "output_tokens_details": {"reasoning_tokens": 15}}}


class ReceiptTest(unittest.TestCase):
    def check(self, r):
        return make_turn(r, lane="luna-pr-reviews", session_id="review-1")

    def test_measured_and_usage_only(self):
        a = self.check(receipt())
        self.assertEqual((a["input_tokens"], a["cache_read_tokens"], a["output_tokens"]),
                         (50, 950, 80))
        self.assertEqual(a["reasoning_tokens"], 15)
        self.assertNotIn("output_text", a)
        self.assertEqual(a["request_id"], "resp_test")

    def test_stream_final_and_repeat_same_id(self):
        self.assertEqual(self.check({"type": "response.completed", "response": receipt()}),
                         self.check(receipt()))

    def test_missing_usage(self):
        r = receipt()
        del r["usage"]
        with self.assertRaisesRegex(ValueError, "unmeasured"):
            self.check(r)

    def test_false_zero_cache_and_invalid_split(self):
        for n in (None, True, 1001, -1):
            with self.subTest(n=n):
                r = receipt()
                r["usage"]["input_tokens_details"]["cached_tokens"] = n
                with self.assertRaises(ValueError):
                    self.check(r)

    def test_reported_zero_cache_is_valid(self):
        r = receipt()
        r["usage"]["input_tokens_details"]["cached_tokens"] = 0
        self.assertEqual(self.check(r)["input_tokens"], 1000)

    def test_ingest_requires_exact_positive_receipt(self):
        turn = self.check(receipt())
        for wanted in ("resp_test", "resp_other"):
            opener = MagicMock()
            opener.open.return_value.__enter__.return_value = io.BytesIO(
                json.dumps({"turns": [{"request_id": wanted, "ok": True}]}).encode()
            )
            with patch("urllib.request.build_opener", return_value=opener):
                if wanted == turn["request_id"]:
                    ingest(turn, "fixture-key")
                    req = opener.open.call_args.args[0]
                    self.assertEqual(json.loads(req.data), {"turns": [turn]})
                else:
                    with self.assertRaisesRegex(ValueError, "acknowledge"):
                        ingest(turn, "fixture-key")

    def test_partial_and_bad_totals_refused(self):
        r = receipt()
        r["status"] = "in_progress"
        with self.assertRaises(ValueError):
            self.check(r)
        r = receipt()
        r["usage"]["total_tokens"] -= 1
        with self.assertRaises(ValueError):
            self.check(r)


if __name__ == "__main__":
    unittest.main()
