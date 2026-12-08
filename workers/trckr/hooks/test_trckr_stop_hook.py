"""Tests for trckr_stop_hook against a local fake /v1/turns server. Run: python -m unittest -v"""
import importlib
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.request

# Captured at collection, before any other test can monkeypatch it process-wide.
REAL_URLOPEN = urllib.request.urlopen

HERE = Path(__file__).parent


class Fake(BaseHTTPRequestHandler):
    calls, reject, fail, poison, receipts, receipts_fail = [], set(), [0], set(), [], [0]

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path == "/v1/receipts":
            code = 503 if Fake.receipts_fail[0] else 200
            Fake.receipts_fail[0] = max(0, Fake.receipts_fail[0] - 1)
            if code == 200:
                Fake.receipts.append(body["receipts"])
            self.send_response(code)
            self.send_header("content-length", "2")
            self.end_headers()
            self.wfile.write(b"{}")
            return
        if Fake.fail[0]:
            Fake.fail[0] -= 1
            self.send_response(503)
            self.end_headers()
            return
        if any(t["request_id"] in Fake.poison for t in body["turns"]):
            self.send_response(400)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        Fake.calls.append(body["turns"])
        out = {"turns": [{"request_id": t["request_id"], "ok": t["request_id"] not in Fake.reject} for t in body["turns"]]}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


def row(rid, model="claude-opus-5-5", cache_read=100):
    return json.dumps({"type": "assistant", "requestId": rid, "timestamp": "2026-12-07T00:00:00Z",
                       "message": {"model": model, "usage": {"input_tokens": 2, "output_tokens": 5,
                                   "cache_read_input_tokens": cache_read,
                                   "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 7}}}}) + "\n"


class HookTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for v in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"):
            os.environ.pop(v, None)
        os.environ["NO_PROXY"] = os.environ["no_proxy"] = "*"
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        os.environ.update(TRCKR_URL=f"http://127.0.0.1:{self.srv.server_port}", TRCKR_STATE_DIR=str(d / "state"), TRCKR_LANE="t")
        sys.path.insert(0, str(HERE))
        self.h = importlib.reload(importlib.import_module("trckr_stop_hook"))
        urllib.request.urlopen = REAL_URLOPEN
        Fake.calls.clear(); Fake.reject.clear(); Fake.poison.clear(); Fake.fail[0] = 0
        Fake.receipts.clear(); Fake.receipts_fail[0] = 0
        self.tx = d / "s1.jsonl"
        self.hook = {"session_id": "s1", "transcript_path": str(self.tx)}

    def tearDown(self):
        self.tmp.cleanup()

    def hook_log(self):
        p = Path(os.environ["TRCKR_STATE_DIR"]) / "errors.log"
        return p.read_text() if p.exists() else ""

    def sent_ids(self):
        return [t["request_id"] for c in Fake.calls for t in c]

    def test_dedupes_repeated_blocks_and_batches(self):
        self.tx.write_text("".join(row(f"r{i}") + row(f"r{i}", cache_read=999) for i in range(45)))
        self.assertEqual(self.h.run(self.hook, "k"), 45, self.hook_log())
        self.assertEqual([len(c) for c in Fake.calls], [20, 20, 5])
        self.assertEqual(Fake.calls[0][0]["cache_read_tokens"], 999)  # last usage wins
        self.assertEqual(Fake.calls[0][0]["cache_write_1h_tokens"], 7)

    def test_incremental_only_posts_new_turns(self):
        self.tx.write_text(row("a") + row("b"))
        self.h.run(self.hook, "k")
        with self.tx.open("a") as fh:
            fh.write(row("c"))
        self.h.run(self.hook, "k")
        self.assertEqual(self.sent_ids(), ["a", "b", "c"])

    def test_partial_trailing_line_waits(self):
        full = row("a")
        self.tx.write_text(row("z") + full[:20])
        self.h.run(self.hook, "k")
        with self.tx.open("a") as fh:
            fh.write(full[20:])
        self.h.run(self.hook, "k")
        self.assertEqual(self.sent_ids(), ["z", "a"])

    def test_outage_queues_then_drains(self):
        self.tx.write_text(row("a") + row("b"))
        Fake.fail[0] = 2  # first try and its retry both 503
        self.assertEqual(self.h.run(self.hook, "k"), 0)
        self.assertTrue(any("post failed" in l for l in (Path(os.environ["TRCKR_STATE_DIR"]) / "errors.log").read_text().splitlines()))
        self.assertEqual(self.h.run(self.hook, "k"), 2)
        self.assertEqual(self.sent_ids(), ["a", "b"])

    def test_transient_error_retried_in_same_run(self):
        self.tx.write_text(row("a"))
        Fake.fail[0] = 1
        self.assertEqual(self.h.run(self.hook, "k"), 1)

    def test_rejected_turn_retried_then_dropped(self):
        self.tx.write_text(row("good") + row("bad"))
        Fake.reject.add("bad")
        for _ in range(4):
            self.h.run(self.hook, "k")
        self.assertEqual(self.sent_ids().count("bad"), 3)
        self.assertEqual(self.sent_ids().count("good"), 1)
        self.assertNotIn("_tries", json.dumps(Fake.calls))

    def test_budget_leaves_rest_for_next_run(self):
        self.tx.write_text("".join(row(f"r{i}") for i in range(30)))
        ticks = iter([0, 0, 999])  # deadline, batch 1, then out of time
        self.assertEqual(self.h.run(self.hook, "k", now=lambda: next(ticks, 999)), 20)
        self.assertEqual(self.h.run(self.hook, "k"), 10)

    def test_subagent_transcripts_included(self):
        self.tx.write_text(row("main"))
        sub = self.tx.with_suffix("") / "subagents"
        sub.mkdir(parents=True)
        (sub / "agent-1.jsonl").write_text(row("sub"))
        self.h.run(self.hook, "k")
        self.assertEqual(sorted(self.sent_ids()), ["main", "sub"])

    def test_poison_batch_does_not_block_later_turns(self):
        os.environ["TRCKR_BATCH"] = "1"
        self.h = importlib.reload(self.h)
        try:
            self.tx.write_text(row("bad") + row("good"))
            Fake.poison.add("bad")
            for _ in range(3):
                self.h.run(self.hook, "k")
            with self.tx.open("a") as fh:
                fh.write(row("later"))
            self.h.run(self.hook, "k")
            self.assertEqual(self.sent_ids(), ["good", "later"])
            self.assertIn("dropping bad", self.hook_log())
        finally:
            os.environ.pop("TRCKR_BATCH")

    def test_overlapping_run_backs_off_without_losing_turns(self):
        self.tx.write_text(row("a"))
        lock = Path(os.environ["TRCKR_STATE_DIR"]) / "s1.lock"
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text("1")
        self.assertEqual(self.h.run(self.hook, "k"), 0)
        lock.unlink()
        self.assertEqual(self.h.run(self.hook, "k"), 1)

    def test_stale_lock_is_taken_over(self):
        self.tx.write_text(row("a"))
        lock = Path(os.environ["TRCKR_STATE_DIR"]) / "s1.lock"
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text("1")
        old = lock.stat().st_mtime - 999
        os.utime(lock, (old, old))
        self.assertEqual(self.h.run(self.hook, "k"), 1)
        self.assertFalse(lock.exists())

    def test_truncated_file_rereads(self):
        self.tx.write_text(row("a") + row("b"))
        self.h.run(self.hook, "k")
        self.tx.write_text(row("c"))
        self.h.run(self.hook, "k")
        self.assertEqual(self.sent_ids(), ["a", "b", "c"])

    def test_discovers_receipts_from_tool_results_only(self):
        import trckr_receipts as r
        rows = [json.loads(x) for x in (HERE / "fixtures" / "built_session.jsonl").read_text().splitlines()]
        got = {(x["kind"], x["ref"]): x for x in r.discover(rows, "s1")}
        self.assertEqual(sorted(got), sorted([
            ("commit", "1a2b3c4"), ("commit", "5d6e7f8"),
            ("pr_merged", "a" * 39 + "1"), ("pr_merged", "Who-Visions/NouGenTracker#85"),
            ("shard", "shd_7f3a9c"), ("deploy", "0b9c8d7e-1111-2222-3333-444455556666"),
        ]))
        self.assertEqual(got[("pr_merged", "a" * 39 + "1")]["title"], "Who-Visions/NouGenTracker#84")
        self.assertEqual(got[("commit", "1a2b3c4")]["title"], "feat/built-burned: Trckr: built vs burned")
        self.assertEqual(got[("deploy", "0b9c8d7e-1111-2222-3333-444455556666")]["at"], "2026-12-08T05:06:00Z")
        self.assertEqual(r.discover([{"type": "user", "message": {"content": [{"type": "tool_result", "content": None}]}}, "junk", None], "s1"), [])

    def test_hook_posts_receipts_and_queues_them_through_an_outage(self):
        self.tx.write_text((HERE / "fixtures" / "built_session.jsonl").read_text())
        Fake.receipts_fail[0] = 1
        self.h.run(self.hook, "k")
        self.assertEqual(Fake.receipts, [])
        self.assertIn("receipts post failed", self.hook_log())
        self.h.run(self.hook, "k")  # nothing new in the transcript; the queue drains
        self.assertEqual(len(Fake.receipts[0]), 6)
        self.assertFalse((Path(os.environ["TRCKR_STATE_DIR"]) / "s1.receipts.json").exists())
        self.assertEqual({x["session_id"] for x in Fake.receipts[0]}, {"s1"})

    def test_commit_then_push_in_a_later_run_still_records_the_commit(self):
        lines = (HERE / "fixtures" / "built_session.jsonl").read_text().splitlines(keepends=True)
        self.tx.write_text("".join(lines))
        self.h.run(self.hook, "k")
        one_pass = {(x["kind"], x["ref"], x["title"]) for c in Fake.receipts for x in c}
        self.tearDown(); self.setUp()
        self.tx.write_text("".join(lines[:3]))  # the commit turn only
        self.h.run(self.hook, "k")
        with self.tx.open("a") as fh:
            fh.write("".join(lines[3:]))  # the new-branch push and the rest, a later turn
        self.h.run(self.hook, "k")
        two_pass = {(x["kind"], x["ref"], x["title"]) for c in Fake.receipts for x in c}
        self.assertIn(("commit", "1a2b3c4", "feat/built-burned: Trckr: built vs burned"), two_pass)
        self.assertEqual(two_pass, one_pass)

    def test_commit_in_one_transcript_never_satisfies_a_push_in_another(self):
        lines = (HERE / "fixtures" / "built_session.jsonl").read_text().splitlines(keepends=True)
        self.tx.write_text("".join(lines[:3]))  # main session: the commit only
        self.h.run(self.hook, "k")
        sub = self.tx.with_suffix("") / "subagents"
        sub.mkdir(parents=True)
        (sub / "agent-1.jsonl").write_text("".join(lines[3:]))  # a subagent's same-name branch push
        self.h.run(self.hook, "k")
        got = {(x["kind"], x["ref"]) for c in Fake.receipts for x in c}
        self.assertNotIn(("commit", "1a2b3c4"), got)


if __name__ == "__main__":
    unittest.main()
