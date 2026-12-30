#!/usr/bin/env python3
"""NouGen//Trckr nightly sweep: at 11:59 PM ET, record this box's last 24 hours of Claude Code usage.

The live Stop hook can go silent (it did on phoebus from Nov 30). This sweep reads the local
transcripts directly, builds turns with the hook's own builder, and posts them to /v1/turns.

Idempotent by construction: each turn keeps the transcript's requestId as its request_id and the
same lane the live hook uses, so a turn the live hook already sent is updated in place, and a
rerun of the sweep changes nothing. Nothing is counted twice.

Usage:
  trckr_nightly_sweep.py [--hours 24] [--now ISO8601] [--projects DIR] [--dry-run]
Env: TRCKR_INGEST_KEY (else Keymaker key TRCKR_INGEST_KEY), TRCKR_URL, TRCKR_LANE.
Prints one summary line per (lane, Eastern date): turns, input, output, cache read.
"""
import argparse
import json
import os
import socket
import sys
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import trckr_stop_hook as hook  # noqa: E402  (same directory)
import trckr_codex_sweep as codex  # noqa: E402



class _USEastern(tzinfo):
    """US Eastern from the federal DST rule (2nd Sunday of March to 1st Sunday of
    November, 2 AM local). Used only when the IANA database is missing, as on a
    stock Windows Python without the tzdata package."""

    @staticmethod
    def _dst_bounds_utc(year):
        mar = datetime(year, 3, 8) + timedelta(days=(6 - datetime(year, 3, 8).weekday()) % 7)
        nov = datetime(year, 11, 1) + timedelta(days=(6 - datetime(year, 11, 1).weekday()) % 7)
        return (mar + timedelta(hours=7)).replace(tzinfo=timezone.utc), (nov + timedelta(hours=6)).replace(tzinfo=timezone.utc)

    def _is_dst_utc(self, u):
        start, end = self._dst_bounds_utc(u.year)
        return start <= u < end

    def utcoffset(self, dt):
        local = dt.replace(tzinfo=None)
        start, end = self._dst_bounds_utc(local.year)
        start_l, end_l = start.replace(tzinfo=None) - timedelta(hours=5), end.replace(tzinfo=None) - timedelta(hours=4)
        return timedelta(hours=-4) if start_l <= local < end_l else timedelta(hours=-5)

    def dst(self, dt):
        return self.utcoffset(dt) + timedelta(hours=5)

    def tzname(self, dt):
        return "EDT" if self.dst(dt) else "EST"

    def fromutc(self, dt):
        u = dt.replace(tzinfo=timezone.utc)
        off = timedelta(hours=-4) if self._is_dst_utc(u) else timedelta(hours=-5)
        return (dt + off).replace(tzinfo=self)


try:
    ET = ZoneInfo("America/New_York")
except ZoneInfoNotFoundError:
    ET = _USEastern()
PROJECTS = Path(os.environ.get("CLAUDE_PROJECTS_DIR", Path.home() / ".claude" / "projects"))


def parse_ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


def default_lane():
    return os.environ.get("TRCKR_LANE") or f"{socket.gethostname().split('.')[0].lower()}-claude-code"


def transcripts(projects, since_epoch):
    """Main and subagent transcripts touched since the window opened."""
    for main in sorted(Path(projects).glob("*/*.jsonl")):
        for path in hook.transcripts(main):
            try:
                if path.stat().st_mtime >= since_epoch:
                    yield main.stem, path
            except OSError:
                continue


def collect(projects, lane, start, end):
    """Turns whose timestamp falls in [start, end), de-duplicated by request_id."""
    by_request = {}
    for session_id, path in transcripts(projects, start.timestamp()):
        for turn in hook.turns_from_transcript(path, session_id, lane):
            at = parse_ts(turn.get("at"))
            if at is not None and start <= at < end:
                by_request[turn["request_id"]] = turn
    return list(by_request.values())


def summarize(turns):
    days = defaultdict(lambda: [0, 0, 0, 0])
    for t in turns:
        d = days[(t["lane"], parse_ts(t["at"]).astimezone(ET).date().isoformat())]
        d[0] += 1
        d[1] += t["input_tokens"]
        d[2] += t["output_tokens"]
        d[3] += t["cache_read_tokens"]
    return {k: v for k, v in sorted(days.items())}


def load_key():
    """TRCKR_INGEST_KEY from the env, else the Keymaker (NOUGEN_SHARDS_SRC points at its src dir)."""
    key = os.environ.get("TRCKR_INGEST_KEY")
    if key:
        return key
    candidates = [os.environ.get("NOUGEN_SHARDS_SRC"), str(Path.home() / "The Observatory" / "NouGen" / "nougenshards" / "src")]
    for root in candidates:
        if root and (Path(root) / "nougen_shards").is_dir():
            sys.path.insert(0, root)
            break
    try:
        from nougen_shards.keymaker import get_secret  # noqa: E402
    except ImportError:
        print("no TRCKR_INGEST_KEY and the Keymaker is not importable: set TRCKR_INGEST_KEY or NOUGEN_SHARDS_SRC", file=sys.stderr)
        return None
    return get_secret(os.environ.get("TRCKR_KEY_NAME", "TRCKR_INGEST_KEY"))


def send(turns, key):
    """Post in batches; returns (accepted, rejected request ids). A transport error aborts."""
    ok, bad = set(), set()
    for i in range(0, len(turns), hook.BATCH):
        batch = turns[i : i + hook.BATCH]
        accepted = None
        for attempt in range(3):
            try:
                accepted = hook.post(batch, key)
                break
            except Exception as e:  # noqa: BLE001
                code = getattr(e, "code", None)
                if code in hook.POISON or attempt == 2:
                    print(f"batch {i // hook.BATCH} failed ({type(e).__name__} {code})", file=sys.stderr)
                    break
                time.sleep(2 * (attempt + 1))
        sent = {t["request_id"] for t in batch}
        ok |= (accepted or set()) & sent
        bad |= sent - (accepted or set())
    return ok, bad


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=float, default=24)
    ap.add_argument("--now", help="ISO8601 end of window (default: now)")
    ap.add_argument("--projects", default=str(PROJECTS))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--codex-sessions", type=Path, default=os.environ.get("TRCKR_CODEX_SESSIONS"), help="Opt in to native Codex rollout sweep")
    ap.add_argument("--codex-lane", default=os.environ.get("TRCKR_CODEX_LANE"), help="Canonical machine-codex lane, required with --codex-sessions")
    ap.add_argument("--codex-not-before", default=os.environ.get("TRCKR_CODEX_NOT_BEFORE"), help="Reviewed cutover UTC timestamp; required to send Codex receipts")
    args = ap.parse_args(argv)
    if bool(args.codex_sessions) != bool(args.codex_lane):
        ap.error("--codex-sessions and --codex-lane must be supplied together")
    cutover = None
    if args.codex_sessions:
        if not args.dry_run and not args.codex_not_before:
            ap.error("--codex-not-before required for send; verify nonoverlap with other writers first")
        if args.codex_not_before:
            try:
                cutover = codex.timestamp(args.codex_not_before)
            except (ValueError, OverflowError):
                ap.error("--codex-not-before must be an offset-aware ISO timestamp")
    end = parse_ts(args.now) if args.now else datetime.now(timezone.utc)
    if end.tzinfo is None:
        end = end.replace(tzinfo=ET)
    end = end.astimezone(timezone.utc) + timedelta(seconds=1)  # include the 11:59:00 minute itself
    start = end - timedelta(hours=args.hours)
    lane = default_lane()
    turns = collect(args.projects, lane, start, end)
    gaps = {}
    if args.codex_sessions:
        try:
            native, gaps, files = codex.collect(args.codex_sessions, args.codex_lane, max(start, cutover) if cutover else start, end)
        except ValueError as exc:
            print(f"Codex sweep refused: {exc}", file=sys.stderr)
            return 2
        print(json.dumps({"lane": args.codex_lane, "source": "codex-rollout", "files": files,
                          "measured_turns": len(native), "gaps": gaps,
                          "cutover": cutover.isoformat() if cutover else None,
                          "coverage": "incomplete" if gaps or not native else "measured_rows_only"}))
        # Existing Claude rows still drain when Codex has an unavailable source.
        turns.extend(native)
    for (ln, day), (n, i, o, c) in summarize(turns).items():
        print(f"{ln} {day} turns={n} input={i} output={o} cache_read={c}")
    if not turns:
        print(f"{lane} NO ROWS in window {start.astimezone(ET):%Y-%m-%d %H:%M} to {end.astimezone(ET):%Y-%m-%d %H:%M} ET")
        return 1 if gaps else 0
    if args.dry_run:
        print(f"dry-run: {len(turns)} turns not posted")
        return 1 if gaps else 0
    key = load_key()
    if not key:
        return 2
    local = [t for t in turns if t.get("client") != "codex"]
    native = [t for t in turns if t.get("client") == "codex"]
    ok, bad = send(local, key)
    native_ok, native_bad = codex.send(native, key)
    print(f"posted={len(ok) + len(native_ok)} rejected_or_unsent={len(bad) + len(native_bad)}")
    return 1 if bad or native_bad or gaps else 0


if __name__ == "__main__":
    sys.exit(main())
