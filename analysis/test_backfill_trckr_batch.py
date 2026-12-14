import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "batch", Path(__file__).with_name("backfill_trckr_batch.py"))
batch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(batch)


class BackfillJournalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.log = str(Path(tmp.name) / "errors.jsonl")
        p = patch.object(batch, "ERR_LOG", self.log)
        p.start()
        self.addCleanup(p.stop)

    def run_retry(self, response):
        with (
            patch.object(sys, "argv", ["batch", "fixture.jsonl", "--batch", "1", "--only", "1"]),
            patch.object(batch, "read_turns", return_value=[{"request_id": "first"}, {"request_id": "second"}]),
            patch.object(batch, "load_key", return_value="synthetic-key"),
            patch.object(batch, "post", return_value=response) as send,
        ):
            rc = batch.main()
            send.assert_called_once_with([{"request_id": "second"}], "synthetic-key")
            return rc

    def test_successful_retry_preserves_other_rows(self):
        old = [{"batch": 0, "error": "keep"}, {"batch": 1, "error": "previous"}]
        batch.write_journal(old)
        self.assertEqual(self.run_retry((200, {"turns": [{"ok": True}]})), 0)
        self.assertEqual(batch.read_journal(), old[:1])

    def test_failed_retry_preserves_other_rows_and_exits_nonzero(self):
        for response in [(503, None), (200, {"turns": []}), (200, {"turns": [{"ok": False}]})]:
            with self.subTest(response=response):
                batch.write_journal([{"batch": 0, "error": "keep"}])
                self.assertEqual(self.run_retry(response), 1)
                self.assertEqual([x["batch"] for x in batch.read_journal()], [0, 1])

    def test_failed_replace_preserves_original_and_cleans_temp(self):
        batch.write_journal([{"batch": 0}])
        with patch.object(batch.os, "replace", side_effect=OSError("fixture")):
            with self.assertRaises(OSError):
                batch.write_journal([{"batch": 1}])
        self.assertEqual(batch.read_journal(), [{"batch": 0}])
        self.assertEqual(list(Path(self.log).parent.iterdir()), [Path(self.log)])


if __name__ == "__main__":
    unittest.main()
