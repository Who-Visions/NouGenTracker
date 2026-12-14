"""Tests for trckr_nightly_sweep. Run: python -m unittest -v test_trckr_nightly_sweep"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import trckr_nightly_sweep as sweep  # noqa: E402


def row(rid, ts, inp=10, out=5, model="claude-opus-4"):
    return {
        "type": "assistant",
        "requestId": rid,
        "timestamp": ts,
        "message": {"id": rid, "model": model, "usage": {"input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": 100}},
    }


class Sweep(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        proj = Path(self.tmp.name) / "-proj"
        proj.mkdir()
        rows = [
            row("req_before", "2026-12-12T03:00:00Z"),  # 10:00 PM ET Dec 11: outside the window
            row("req_a", "2026-12-12T05:30:00Z"),  # 12:30 AM ET Dec 12: inside
            row("req_b", "2026-12-13T04:58:30Z"),  # 11:58:30 PM ET Dec 12: inside
            row("req_after", "2026-12-13T05:10:00Z"),  # past the window
            row("req_a", "2026-12-12T05:30:00Z", out=9),  # duplicate request id: last usage wins
        ]
        (proj / "sess1.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        sub = proj / "sess1" / "subagents"
        sub.mkdir(parents=True)
        (sub / "agent.jsonl").write_text(json.dumps(row("req_sub", "2026-12-12T20:00:00Z")) + "\n")
        self.posted = []
        self._post, self._key = sweep.hook.post, sweep.load_key
        sweep.hook.post = lambda batch, key: (self.posted.append([t["request_id"] for t in batch]) or {t["request_id"] for t in batch})
        sweep.load_key = lambda: "k"
        os.environ["TRCKR_LANE"] = "phoebus-claude-code"
        # Touch mtime to "now" so the window pre-filter keeps the files.
        for p in Path(self.tmp.name).rglob("*.jsonl"):
            os.utime(p, None)

    def tearDown(self):
        sweep.hook.post, sweep.load_key = self._post, self._key
        self.tmp.cleanup()

    def run_sweep(self, *extra):
        return sweep.main(["--projects", self.tmp.name, "--now", "2026-12-12T23:59:00-05:00", *extra])

    def test_only_window_turns_with_live_lane_and_request_ids(self):
        self.assertEqual(self.run_sweep(), 0)
        sent = sorted(i for b in self.posted for i in b)
        self.assertEqual(sent, ["req_a", "req_b", "req_sub"])

    def test_duplicates_are_collapsed_last_usage_wins(self):
        start, end = sweep.parse_ts("2026-12-12T05:00:00Z"), sweep.parse_ts("2026-12-13T05:00:00Z")
        turns = sweep.collect(self.tmp.name, "phoebus-claude-code", start, end)
        a = [t for t in turns if t["request_id"] == "req_a"]
        self.assertEqual(len(a), 1)
        self.assertEqual(a[0]["output_tokens"], 9)
        self.assertTrue(all(t["lane"] == "phoebus-claude-code" for t in turns))

    def test_rerun_posts_identical_ids_so_server_updates_in_place(self):
        self.run_sweep()
        first = sorted(i for b in self.posted for i in b)
        self.posted.clear()
        self.run_sweep()
        self.assertEqual(sorted(i for b in self.posted for i in b), first)

    def test_dry_run_posts_nothing(self):
        self.assertEqual(self.run_sweep("--dry-run"), 0)
        self.assertEqual(self.posted, [])

    def test_empty_window_is_reported_not_silent(self):
        rc = sweep.main(["--projects", self.tmp.name, "--now", "2026-11-01T23:59:00-04:00"])
        self.assertEqual(rc, 0)
        self.assertEqual(self.posted, [])

    def test_rejected_turns_make_the_run_fail(self):
        sweep.hook.post = lambda batch, key: set()
        self.assertEqual(self.run_sweep(), 1)

    def test_summary_groups_by_lane_and_eastern_date(self):
        start, end = sweep.parse_ts("2026-12-12T05:00:00Z"), sweep.parse_ts("2026-12-13T05:00:00Z")
        days = sweep.summarize(sweep.collect(self.tmp.name, "phoebus-claude-code", start, end))
        self.assertEqual(set(days), {("phoebus-claude-code", "2026-12-12")})
        self.assertEqual(days[("phoebus-claude-code", "2026-12-12")][0], 3)


if __name__ == "__main__":
    unittest.main()


def test_fallback_eastern_matches_zoneinfo():
    """The no-tzdata fallback gives the same Eastern wall time as the IANA zone."""
    from datetime import datetime, timedelta, timezone
    from zoneinfo import ZoneInfo
    import trckr_nightly_sweep as sweep
    fb, real = sweep._USEastern(), ZoneInfo("America/New_York")
    t = datetime(2026, 1, 1, tzinfo=timezone.utc)
    while t < datetime(2027, 1, 1, tzinfo=timezone.utc):
        assert t.astimezone(fb).replace(tzinfo=None) == t.astimezone(real).replace(tzinfo=None), t
        t += timedelta(minutes=30)
    for naive in (datetime(2026, 12, 13, 23, 59), datetime(2026, 7, 4, 12, 0)):
        assert naive.replace(tzinfo=fb).utcoffset() == naive.replace(tzinfo=real).utcoffset()
