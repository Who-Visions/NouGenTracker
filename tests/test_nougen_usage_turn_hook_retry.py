"""Tests for Trckr #53 retry persistence, phase 1 (client-side replay).

Stdlib-only (unittest). Exercises the patched hook
(workers/trckr/hooks/nougen_usage_turn_hook.py) against a temp HOME with a
fake POST transport — no network, no Antigravity, no live Trckr.

Run from the repo root:  python3 -m unittest tests.test_nougen_usage_turn_hook_retry -v
Run from this staging dir: python3 -m unittest discover -s tests -v
"""
import contextlib
import datetime
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
import urllib.error
import urllib.request


def _load_hook():
    here = pathlib.Path(__file__).resolve()
    candidates = [
        # Repo layout: tests/ sits next to workers/.
        here.parents[1] / "workers" / "trckr" / "hooks" / "nougen_usage_turn_hook.py",
        # Staging layout: patched hook next to tests/.
        here.parents[1] / "nougen_usage_turn_hook.py",
        here.parent / "nougen_usage_turn_hook.py",
    ]
    for path in candidates:
        if path.exists():
            spec = importlib.util.spec_from_file_location("nougen_usage_turn_hook", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
    raise FileNotFoundError("nougen_usage_turn_hook.py not found in " + ", ".join(map(str, candidates)))


hook = _load_hook()


class FakeResponse:
    """Minimal urlopen response: status + read() + context manager."""

    def __init__(self, status, body_bytes):
        self.status = status
        self._body = body_bytes

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeTransport:
    """Scripted POST transport. Each urlopen pops the next outcome.

    Outcomes:
      ("ok-all",)                 200, every sent row ok:true
      ("partial", {rid: error})   200, listed rows ok:false, rest ok:true
      ("status", code)            real HTTPError with that code
      ("raise", msg)              URLError (network down / timeout)
      ("body", raw_bytes)         200 with this exact body
      ("413",)                    real HTTPError 413
    """

    def __init__(self):
        self.script = []
        self.calls = []  # parsed {"turns": [...]} bodies, in call order

    def urlopen(self, req, timeout=None):
        body = json.loads(req.data.decode("utf-8"))
        self.calls.append(body)
        if not self.script:
            raise AssertionError("unexpected urlopen call (script exhausted)")
        outcome = self.script.pop(0)
        kind = outcome[0]
        if kind == "ok-all":
            turns = [{"ok": True, "request_id": r["request_id"]} for r in body["turns"]]
            return FakeResponse(200, json.dumps({"recorded": len(turns), "turns": turns}).encode())
        if kind == "partial":
            failed = outcome[1]
            turns = []
            for r in body["turns"]:
                rid = r["request_id"]
                if rid in failed:
                    turns.append({"ok": False, "request_id": rid, "error": failed[rid]})
                else:
                    turns.append({"ok": True, "request_id": rid})
            return FakeResponse(200, json.dumps({"recorded": len(turns) - len(failed), "turns": turns}).encode())
        if kind == "status":
            raise urllib.error.HTTPError(req.full_url, outcome[1], "err", {}, io.BytesIO(b'{"error": "x"}'))
        if kind == "raise":
            raise urllib.error.URLError(outcome[1] if len(outcome) > 1 else "boom")
        if kind == "body":
            return FakeResponse(200, outcome[1])
        if kind == "413":
            raise urllib.error.HTTPError(req.full_url, 413, "too large", {}, io.BytesIO(b'{"error": "too large"}'))
        raise AssertionError(f"unknown outcome {outcome!r}")


def _row(rid, days_old=0):
    at = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days_old)).isoformat()
    return {
        "lane": "antigravity",
        "session_id": "seed",
        "request_id": rid,
        "model": "gemini-2.5-flash",
        "provider": "google",
        "input_tokens": 10,
        "output_tokens": 5,
        "cache_read_tokens": 0,
        "at": at,
    }


class RetryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self.tmp.name)
        hook.HOME = self.home
        hook.STATE_FILE = self.home / ".nougen" / "state" / "agy_turn_usage.json"
        hook.BRAIN_DIR = self.home / ".gemini" / "antigravity" / "brain"
        hook.TRACKER_DIR = self.home / "tracker"
        self._orig_env = os.environ.get("TRCKR_INGEST_KEY")
        os.environ["TRCKR_INGEST_KEY"] = "test-key"
        self._orig_urlopen = urllib.request.urlopen
        self.transport = FakeTransport()
        urllib.request.urlopen = self.transport.urlopen
        self._orig_stdin = sys.stdin

    def tearDown(self):
        urllib.request.urlopen = self._orig_urlopen
        sys.stdin = self._orig_stdin
        if self._orig_env is None:
            os.environ.pop("TRCKR_INGEST_KEY", None)
        else:
            os.environ["TRCKR_INGEST_KEY"] = self._orig_env
        self.tmp.cleanup()

    # -- helpers ---------------------------------------------------------
    def run_turn(self, conv="conv-aaaaaa01", turn=1, model="gemini-2.5-flash"):
        return hook._record_turn_trckr(conv, turn, {model: {"in": 100, "out": 50, "cache_read": 0}}, 0, 0)

    def retry_state(self):
        return json.loads(hook.STATE_FILE.read_text(encoding="utf-8")).get("_trckr_retry", {})

    def set_retry_state(self, **overrides):
        state = {}
        if hook.STATE_FILE.exists():
            state = json.loads(hook.STATE_FILE.read_text(encoding="utf-8"))
        retry = state.setdefault("_trckr_retry", {})
        # A state file written by the hook always carries the current key's
        # fingerprint; without it the hook treats the key as rotated and
        # resets the 401 breaker, so seed it unless the test says otherwise.
        retry.setdefault("key_fp", hashlib.sha256(
            os.environ.get("TRCKR_INGEST_KEY", "").encode("utf-8")).hexdigest()[:12])
        retry.update(overrides)
        hook._save_state(state)

    def buffer_rids(self):
        return [r["request_id"] for r in hook._read_buffer_rows()]

    # -- replay / ack ----------------------------------------------------
    def test_failed_post_buffers_row_and_replay_acks_it(self):
        self.transport.script = [("raise", "boom")]
        status1 = self.run_turn(turn=1)
        self.assertEqual(status1, "local-buffered+backlog(1)")
        self.assertEqual(self.retry_state().get("acked", []), [])
        self.assertEqual(len(self.transport.calls), 1)

        rid1 = "agy-conv-aaa-t1-gemini-2.5-flash"
        rid2 = "agy-conv-aaa-t2-gemini-2.5-flash"
        self.transport.script = [("ok-all",)]
        status2 = self.run_turn(turn=2)
        self.assertEqual(status2, "live(1)+replay(1)")
        # One batch, oldest first: the failed row, then the current row.
        self.assertEqual(len(self.transport.calls), 2)
        self.assertEqual(
            [r["request_id"] for r in self.transport.calls[1]["turns"]], [rid1, rid2])
        self.assertEqual(sorted(self.retry_state()["acked"]), sorted([rid1, rid2]))

    def test_200_with_ok_false_is_not_success(self):
        self.transport.script = [("raise", "boom")]
        self.run_turn(turn=1)
        rid1 = "agy-conv-aaa-t1-gemini-2.5-flash"
        rid2 = "agy-conv-aaa-t2-gemini-2.5-flash"
        self.transport.script = [("partial", {rid2: "invalid at"})]
        status = self.run_turn(turn=2)
        # rid1 was ok:true in the batch but the batch was not all-ok, so it is
        # NOT acked (per the all-ok rule) and stays as backlog for next run.
        self.assertEqual(status, "partial(1)+poison(1)+backlog(1)")
        # Nothing acked: a batch is acked only when its per-turn array is all ok.
        self.assertEqual(self.retry_state().get("acked", []), [])
        # The failed row is poisoned (its sibling succeeded); both stay in JSONL.
        self.assertEqual(self.retry_state()["poisoned"], {rid2: "invalid at"})
        self.assertEqual(self.buffer_rids(), [rid1, rid2])

    def test_poisoned_rows_are_skipped_in_future_batches(self):
        self.transport.script = [("raise", "boom")]
        self.run_turn(turn=1)
        rid1 = "agy-conv-aaa-t1-gemini-2.5-flash"
        rid2 = "agy-conv-aaa-t2-gemini-2.5-flash"
        rid3 = "agy-conv-aaa-t3-gemini-2.5-flash"
        self.transport.script = [("partial", {rid2: "invalid at"})]
        self.run_turn(turn=2)
        self.transport.script = [("ok-all",)]
        status = self.run_turn(turn=3)
        self.assertEqual(status, "live(1)+replay(1)")
        # Poisoned rid2 is never re-sent; rid1 replays, rid3 is current.
        self.assertEqual(
            [r["request_id"] for r in self.transport.calls[-1]["turns"]], [rid1, rid3])
        self.assertEqual(sorted(self.retry_state()["acked"]), sorted([rid1, rid3]))
        self.assertIn(rid2, self.retry_state()["poisoned"])
        self.assertIn(rid2, self.buffer_rids())  # kept in JSONL for inspection

    def test_unparseable_200_body_acks_nothing(self):
        self.transport.script = [("raise", "boom")]
        self.run_turn(turn=1)
        self.transport.script = [("body", b"not json")]
        status = self.run_turn(turn=2)
        self.assertEqual(status, "local-buffered+backlog(2)")
        self.assertEqual(self.retry_state().get("acked", []), [])
        self.assertEqual(self.retry_state().get("poisoned", {}), {})

    def test_skip_when_no_rows(self):
        status = hook._record_turn_trckr("conv-aaaaaa01", 1, {}, 0, 0)
        self.assertEqual(status, "skip")
        self.assertEqual(self.transport.calls, [])

    # -- 413 split -------------------------------------------------------
    def test_413_splits_batch_and_acks_both_halves(self):
        self.transport.script = [("raise", "boom")]
        self.run_turn(turn=1)
        rid1 = "agy-conv-aaa-t1-gemini-2.5-flash"
        rid2 = "agy-conv-aaa-t2-gemini-2.5-flash"
        self.transport.script = [("413",), ("ok-all",), ("ok-all",)]
        status = self.run_turn(turn=2)
        self.assertEqual(status, "live(1)+replay(1)")
        self.assertEqual(len(self.transport.calls), 4)  # 1 failed + 413 + 2 halves
        self.assertEqual(len(self.transport.calls[1]["turns"]), 2)
        self.assertEqual(len(self.transport.calls[2]["turns"]), 1)
        self.assertEqual(len(self.transport.calls[3]["turns"]), 1)
        self.assertEqual(sorted(self.retry_state()["acked"]), sorted([rid1, rid2]))

    def test_single_row_413_is_poisoned(self):
        rid1 = "agy-conv-aaa-t1-gemini-2.5-flash"
        self.transport.script = [("413",)]
        status = self.run_turn(turn=1)
        self.assertEqual(status, "poison(1)+poison(1)")
        self.assertEqual(self.retry_state()["poisoned"], {rid1: "413 payload too large"})
        # Next run must not re-send the poisoned row.
        self.transport.script = [("ok-all",)]
        self.run_turn(turn=2)
        sent = [r["request_id"] for r in self.transport.calls[-1]["turns"]]
        self.assertNotIn(rid1, sent)

    # -- circuit breaker -------------------------------------------------
    def test_401_never_poisons_and_breaker_trips_after_five(self):
        for turn in range(1, 6):
            self.transport.script = [("status", 401)]
            status = self.run_turn(turn=turn)
            self.assertTrue(status.startswith("http-401"), status)
        self.assertEqual(self.retry_state()["consec_401"], 5)
        self.assertEqual(self.retry_state().get("poisoned", {}), {})

        # 6th run is the one daily probe (still 401); 7th run is blocked.
        self.transport.script = [("status", 401)]
        self.run_turn(turn=6)
        self.assertEqual(self.retry_state()["consec_401"], 6)
        calls_before = len(self.transport.calls)
        status = self.run_turn(turn=7)
        self.assertTrue(status.startswith("key-renewal"), status)
        self.assertIn("+backlog(7)", status)
        self.assertEqual(len(self.transport.calls), calls_before)  # no POST attempted
        self.assertEqual(len(self.buffer_rids()), 7)  # still buffering locally

        # Rotating the key resets the breaker; the backlog then replays.
        os.environ["TRCKR_INGEST_KEY"] = "test-key-2"
        self.transport.script = [("ok-all",)]
        status = self.run_turn(turn=8)
        self.assertEqual(status, "live(1)+replay(7)")
        self.assertEqual(self.retry_state()["consec_401"], 0)

    def test_breaker_probe_is_once_per_day(self):
        self.set_retry_state(consec_401=5, last_probe=datetime.date.today().isoformat())
        calls_before = len(self.transport.calls)
        status = self.run_turn(turn=1)
        self.assertTrue(status.startswith("key-renewal"), status)
        self.assertEqual(len(self.transport.calls), calls_before)

        yesterday = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
        self.set_retry_state(consec_401=5, last_probe=yesterday)
        self.transport.script = [("status", 401)]
        self.run_turn(turn=2)
        self.assertEqual(len(self.transport.calls), calls_before + 1)  # probe allowed
        self.assertEqual(self.retry_state()["last_probe"], datetime.date.today().isoformat())

    # -- batching --------------------------------------------------------
    def test_replay_capped_at_50_and_current_rows_posted_separately(self):
        hook._append_buffer_rows([_row(f"seed-{i:03d}") for i in range(60)])
        self.transport.script = [("ok-all",), ("ok-all",)]
        status = self.run_turn(turn=1)
        # 50 seeds acked in the replay batch, the current row in its own POST,
        # 10 seeds left over as backlog for the next run.
        self.assertEqual(status, "live(1)+replay(50)+backlog(10)")
        self.assertEqual(len(self.transport.calls), 2)
        first = [r["request_id"] for r in self.transport.calls[0]["turns"]]
        second = [r["request_id"] for r in self.transport.calls[1]["turns"]]
        self.assertEqual(first, [f"seed-{i:03d}" for i in range(50)])
        self.assertEqual(second, ["agy-conv-aaa-t1-gemini-2.5-flash"])
        # 50 seeds + the current row acked; the other 10 seeds stay unacked.
        self.assertEqual(len(self.retry_state()["acked"]), 51)

    def test_no_token_buffers_locally(self):
        del os.environ["TRCKR_INGEST_KEY"]
        status = self.run_turn(turn=1)
        self.assertEqual(status, "local(1m)+backlog(1)")
        self.assertEqual(self.transport.calls, [])
        self.assertEqual(len(self.buffer_rids()), 1)

    def test_transport_failure_skips_second_post(self):
        # Backlog small enough to fit in one batch: a transport failure means
        # the current rows are already in the failed batch, so no second POST.
        self.transport.script = [("raise", "boom")]
        self.run_turn(turn=1)
        self.transport.script = [("raise", "boom")]
        status = self.run_turn(turn=2)
        self.assertEqual(status, "local-buffered+backlog(2)")
        self.assertEqual(len(self.transport.calls), 2)

    # -- rotation / prune --------------------------------------------------
    def test_rotation_and_prune(self):
        today = datetime.date.today()
        buf = hook._buffer_dir()
        buf.mkdir(parents=True, exist_ok=True)
        old40 = (today - datetime.timedelta(days=40)).strftime("%Y%m%d")
        old10 = (today - datetime.timedelta(days=10)).strftime("%Y%m%d")
        old3 = (today - datetime.timedelta(days=3)).strftime("%Y%m%d")
        legacy = buf / "agy_turns.jsonl"
        legacy.write_text(json.dumps(_row("old-acked", 40)) + "\n" + json.dumps(_row("old-unacked", 40)) + "\n")
        (buf / f"agy_turns_{old10}.jsonl").write_text(json.dumps(_row("ten-day-acked", 10)) + "\n")
        (buf / f"agy_turns_{old3}.jsonl").write_text(json.dumps(_row("three-day-acked", 3)) + "\n")
        (buf / f"agy_turns_{today.strftime('%Y%m%d')}.jsonl").write_text(json.dumps(_row("today-acked", 0)) + "\n")
        state = {"_trckr_retry": {
            "acked": ["old-acked", "ten-day-acked", "three-day-acked", "today-acked"],
            "poisoned": {},
            "consec_401": 0,
            "last_prune": (today - datetime.timedelta(days=1)).isoformat(),
        }}
        hook._save_state(state)
        self.transport.script = [("ok-all",)]
        self.run_turn(turn=1)
        # Legacy file: acked 40-day row dropped, unacked 40-day row KEPT.
        self.assertTrue(legacy.exists())
        self.assertEqual([r["request_id"] for r in hook._read_buffer_rows() if r["request_id"].startswith("old-")],
                         ["old-unacked"])
        # 10-day file: all rows acked and file older than 7 days -> deleted.
        self.assertFalse((buf / f"agy_turns_{old10}.jsonl").exists())
        # 3-day file and today's file: untouched.
        self.assertTrue((buf / f"agy_turns_{old3}.jsonl").exists())
        self.assertTrue((buf / f"agy_turns_{today.strftime('%Y%m%d')}.jsonl").exists())
        # Ack set pruned together with the buffer (old-acked / ten-day-acked gone;
        # old-unacked got acked by this run's replay, current row acked too).
        self.assertEqual(sorted(self.retry_state()["acked"]),
                         sorted(["old-unacked", "three-day-acked", "today-acked",
                                 "agy-conv-aaa-t1-gemini-2.5-flash"]))

    def test_size_cap_drops_oldest_acked_first_never_unacked(self):
        # ~25k rows x ~240 bytes is ~6 MiB, safely over the 5 MiB cap.
        rows = [_row(f"cap-{i:05d}") for i in range(25000)]
        rows.append(_row("cap-unacked"))
        hook._append_buffer_rows(rows)
        acked = [f"cap-{i:05d}" for i in range(25000)]
        self.set_retry_state(
            acked=acked, poisoned={},
            last_prune=(datetime.date.today() - datetime.timedelta(days=1)).isoformat())
        self.transport.script = [("ok-all",)]
        self.run_turn(turn=1)
        total = sum(p.stat().st_size for p in hook._buffer_files())
        self.assertLessEqual(total, hook.BUFFER_MAX_BYTES)
        rids = self.buffer_rids()
        self.assertIn("cap-unacked", rids)  # unacked rows are never dropped
        # (assertTrue form: a failure must not dump the 25k-element list)
        self.assertTrue("cap-00000" not in rids)  # oldest acked rows went first
        self.assertTrue("cap-00000" not in self.retry_state()["acked"])
        self.assertIn("cap-unacked", self.retry_state()["acked"])

    # -- main() integration ------------------------------------------------
    def test_main_keeps_retry_state_under_50_conv_bound(self):
        state = {f"conv-{i:04d}": {"turn": 1, "in_tok": 0, "cr_tok": 0, "out_tok": 0,
                                    "steps": 0, "by_model": {}}
                 for i in range(55)}
        state["_trckr_retry"] = {"acked": ["keep-me"], "poisoned": {}, "consec_401": 0}
        hook._save_state(state)
        # "keep-me" needs a backing row in the buffer, or the daily prune
        # (ack set is pruned together with the buffer) drops it as stale.
        hook._append_buffer_rows([_row("keep-me")])
        conv = "conv-99999999"
        transcript_dir = hook.BRAIN_DIR / conv / ".system_generated" / "logs"
        transcript_dir.mkdir(parents=True)
        line = {"type": "PLANNER_RESPONSE", "content": "x" * 400, "thinking": "",
                "model": "gemini-2.5-flash", "input_tokens": 100,
                "output_tokens": 50, "cache_read_tokens": 0}
        (transcript_dir / "transcript.jsonl").write_text(json.dumps(line) + "\n")
        sys.stdin = io.StringIO(json.dumps({"conversation_id": conv}))
        self.transport.script = [("ok-all",)]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = hook.main()
        self.assertEqual(rc, 0)
        self.assertIn("injectSteps", out.getvalue())
        saved = json.loads(hook.STATE_FILE.read_text(encoding="utf-8"))
        conv_keys = [k for k in saved if not k.startswith("_")]
        self.assertEqual(len(conv_keys), 50)
        # "keep-me" survives (backed by a buffer row); this run's row acks too.
        self.assertEqual(sorted(saved["_trckr_retry"]["acked"]),
                         sorted(["keep-me", "agy-conv-999-t1-gemini-2.5-flash"]))
        self.assertIn(conv, saved)


if __name__ == "__main__":
    unittest.main()
