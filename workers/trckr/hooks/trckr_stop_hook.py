#!/usr/bin/env python3
"""NouGen//Trckr Stop hook for Claude Code: posts each new turn's usage to /v1/turns.

Install: copy to ~/.claude/hooks/, add to ~/.claude/settings.json:
  {"hooks": {"Stop": [{"hooks": [{"type": "command", "async": true, "timeout": 60,
     "command": "python3 ~/.claude/hooks/trckr_stop_hook.py"}]}]}}
Env: TRCKR_INGEST_KEY (from Keymaker), optional TRCKR_URL (default https://trckr.nougenai.com),
     TRCKR_LANE (default <hostname>-claude-code), TRCKR_STATE_DIR (default ~/.claude/trckr),
     TRCKR_BATCH (default 20), TRCKR_TIMEOUT_S (default 30 per request), TRCKR_BUDGET_S (default 45: wall-clock seconds one run may spend before leaving the rest
     for the next turn).

One turn = one API request (requestId). The transcript repeats a request's usage on every content
block it streamed, so turns are de-duplicated by requestId.

What makes it safe to run on every turn of a long session:
- Incremental: it remembers how far into each transcript it has read and parses only new bytes,
  so a 12 MB transcript is not re-read every turn. A rewritten/shorter file is re-read from 0.
- Ack-aware: an id is remembered as sent only when the server answers ok for that turn, so a
  rejected or failed turn is retried next run instead of being lost.
- Bounded: small batches (ingest costs ~0.13s per turn server-side), a per-request timeout, one
  retry with backoff on transient errors, and a total time budget. A backlog drains across turns.
- Subagents: Claude Code writes subagent transcripts to <session>/subagents/*.jsonl; those
  requests are billed too and are posted under the same session.
- Never blocks the session: it always exits 0, but the last failure is written to
  <state>/errors.log so a silent outage can be seen.
"""
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:  # built vs burned: receipts this session left (merged PRs, pushes, shards, deploys)
    import trckr_receipts
except Exception:  # noqa: BLE001 - an old install without the helper still posts turns
    trckr_receipts = None

BASE_URL = os.environ.get("TRCKR_URL", "https://trckr.nougenai.com").rstrip("/")
URL = BASE_URL + "/v1/turns"
RECEIPTS_URL = BASE_URL + "/v1/receipts"
STATE = Path(os.environ.get("TRCKR_STATE_DIR", Path.home() / ".claude" / "trckr"))
BATCH = int(os.environ.get("TRCKR_BATCH", "20"))
REQUEST_TIMEOUT_S = float(os.environ.get("TRCKR_TIMEOUT_S", "30"))
BUDGET_S = float(os.environ.get("TRCKR_BUDGET_S", "45"))
TRANSIENT = {408, 425, 429, 500, 502, 503, 504}
# A batch the server cannot accept as sent: charge it to its turns (3 tries) so it cannot block
# every later turn. 401/403 are not here: a bad key fails every batch, so those turns stay queued.
POISON = {400, 413, 422}
LOCK_STALE_S = 180


def turn_from_row(row, session_id, lane):
    msg = row.get("message") or {}
    usage = msg.get("usage")
    rid = row.get("requestId") or msg.get("id")
    model = msg.get("model")
    if row.get("type") != "assistant" or not usage or not rid or not model or model.startswith("<"):
        return None
    created = usage.get("cache_creation") or {}
    w5 = created.get("ephemeral_5m_input_tokens")
    w1 = created.get("ephemeral_1h_input_tokens")
    if w5 is None and w1 is None:
        w5, w1 = usage.get("cache_creation_input_tokens", 0), 0
    return {
        "request_id": rid,
        "session_id": session_id,
        "lane": lane,
        "client": "claude-code",
        "provider": "anthropic",
        "model": model,
        "at": row.get("timestamp"),
        "input_tokens": usage.get("input_tokens", 0),
        "output_tokens": usage.get("output_tokens", 0),
        "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
        "cache_write_5m_tokens": w5 or 0,
        "cache_write_1h_tokens": w1 or 0,
    }


def read_new(path, offset):
    """Parse complete lines after byte `offset`. Returns (rows, new_offset).

    A trailing line without a newline is still being written; it is left for the next run.
    """
    size = path.stat().st_size
    if size < offset:  # file was rewritten or truncated
        offset = 0
    rows = []
    with open(path, "rb") as fh:
        fh.seek(offset)
        data = fh.read()
    end = data.rfind(b"\n")
    if end < 0:
        return rows, offset
    for line in data[: end + 1].splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    return rows, offset + end + 1


def turns_from_transcript(path, session_id, lane):
    """All turns in a transcript, de-duplicated by request id (last usage wins)."""
    return new_turns(path, session_id, lane, 0)[0]


def new_turns(path, session_id, lane, offset):
    """Turns found after byte `offset`, plus the offset to resume from next time."""
    turns, new_offset, _ = new_turns_and_rows(path, session_id, lane, offset)
    return turns, new_offset


def new_turns_and_rows(path, session_id, lane, offset):
    """new_turns, plus the parsed rows, so receipt discovery reads the same bytes once."""
    rows, new_offset = read_new(Path(path), offset)
    by_request = {}
    for row in rows:
        turn = turn_from_row(row, session_id, lane)
        if turn:
            by_request[turn["request_id"]] = turn
    return list(by_request.values()), new_offset, rows


def transcripts(main_path):
    main = Path(main_path)
    yield main
    sub = main.with_suffix("") / "subagents"
    if sub.is_dir():
        yield from sorted(sub.glob("*.jsonl"))


def post(batch, key):
    """POST one batch. Returns the set of request ids the server accepted; raises on transport error."""
    req = urllib.request.Request(
        URL,
        data=json.dumps({"turns": [{k: v for k, v in t.items() if not k.startswith("_")} for t in batch]}).encode(),
        headers={"authorization": f"Bearer {key}", "content-type": "application/json", "user-agent": "trckr-stop-hook/2"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_S) as resp:
        body = json.loads(resp.read() or b"{}")
    results = body.get("turns")
    if not isinstance(results, list):  # older server: a 200 means the whole batch landed
        return {t["request_id"] for t in batch}
    return {r.get("request_id") for r in results if r.get("ok")}


def post_with_retry(batch, key, deadline):
    try:
        return post(batch, key)
    except urllib.error.HTTPError as e:
        if e.code not in TRANSIENT:
            raise
        err = e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        err = e
    if time.monotonic() + 2 + REQUEST_TIMEOUT_S > deadline:
        raise err
    time.sleep(2)
    return post(batch, key)


def log(msg):
    try:
        STATE.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with (STATE / "errors.log").open("a", encoding="utf-8") as fh:
            fh.write(f"{stamp} {msg}\n")
    except OSError:
        pass


def load_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def run(hook, key, now=time.monotonic):
    """One locked pass per session. With async hooks two Stops can overlap; the second one
    exits at once (its turns are not yet past the saved offset, so the next run sends them)."""
    session_id = hook.get("session_id") or "unknown"
    STATE.mkdir(parents=True, exist_ok=True)
    lock = STATE / f"{session_id}.lock"
    try:
        if lock.exists() and time.time() - lock.stat().st_mtime > LOCK_STALE_S:
            lock.unlink(missing_ok=True)  # a crashed run left it behind
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return 0
    try:
        os.write(fd, str(os.getpid()).encode())
        os.close(fd)
        return _run(hook, key, now)
    finally:
        lock.unlink(missing_ok=True)


def _run(hook, key, now):
    deadline = now() + BUDGET_S
    session_id = hook.get("session_id") or "unknown"
    transcript = hook.get("transcript_path")
    if not transcript or not os.path.exists(transcript):
        return 0
    lane = os.environ.get("TRCKR_LANE") or f"{socket.gethostname().split('.')[0].lower()}-claude-code"
    STATE.mkdir(parents=True, exist_ok=True)
    sent_file = STATE / f"{session_id}.sent"
    offsets_file = STATE / f"{session_id}.offsets.json"
    sent = set(sent_file.read_text().split()) if sent_file.exists() else set()
    offsets = load_json(offsets_file, {})
    # Discovery context carried between runs: commits seen but not yet pushed to a new branch.
    discovery_file = STATE / f"{session_id}.discovery.json"
    discovery = load_json(discovery_file, {})
    # Kept per transcript, so a commit in one history (main session) never satisfies a push in
    # another (a subagent in a different repo or worktree with the same branch name).
    by_path = discovery.get("by_path") if isinstance(discovery, dict) and isinstance(discovery.get("by_path"), dict) else {}

    pending, read_to, found = [], {}, []
    for path in transcripts(transcript):
        turns, read_to[str(path)], rows = new_turns_and_rows(path, session_id, lane, offsets.get(str(path), 0))
        pending += [t for t in turns if t["request_id"] not in sent]
        if trckr_receipts:
            commits = by_path.get(str(path))
            commits = commits if isinstance(commits, dict) else {}
            found += trckr_receipts.discover(rows, session_id, commits=commits)
            by_path[str(path)] = commits
    # Backlog left by an earlier run (budget hit, outage, or a rejected turn): it goes first.
    queue_file = STATE / f"{session_id}.queue.json"
    queued = [t for t in load_json(queue_file, []) if t.get("request_id") not in sent]
    queued_ids = {t["request_id"] for t in queued}
    remaining = queued + [t for t in pending if t["request_id"] not in queued_ids]

    delivered, retry_later = 0, []
    while remaining and now() < deadline:
        batch, remaining = remaining[:BATCH], remaining[BATCH:]
        try:
            ok = post_with_retry(batch, key, deadline)
        except urllib.error.HTTPError as e:
            if e.code not in POISON:
                log(f"post failed (HTTP {e.code}); {len(batch) + len(remaining)} turn(s) queued")
                remaining = batch + remaining
                break
            # The server refused this batch's content; count it against these turns, not the queue.
            log(f"HTTP {e.code} for a batch of {len(batch)}; retrying those turns individually later")
            ok = set()
        except Exception as e:  # noqa: BLE001 - never fail the session
            log(f"post failed ({type(e).__name__}: {e}); {len(batch) + len(remaining)} turn(s) queued")
            remaining = batch + remaining
            break
        with sent_file.open("a") as fh:
            fh.write("".join(t["request_id"] + "\n" for t in batch if t["request_id"] in ok))
        for t in batch:
            if t["request_id"] in ok:
                delivered += 1
                continue
            tries = t.get("_tries", 0) + 1
            if tries >= 3:
                log(f"dropping {t['request_id']} after {tries} rejections")
            else:
                retry_later.append({**t, "_tries": tries})

    # Offsets advance only once every turn they covered is sent or queued, so nothing is lost.
    backlog = remaining + retry_later
    if backlog:
        queue_file.write_text(json.dumps(backlog), encoding="utf-8")
    else:
        queue_file.unlink(missing_ok=True)
    send_receipts(session_id, key, found, deadline, now)
    offsets.update(read_to)
    offsets_file.write_text(json.dumps(offsets), encoding="utf-8")
    if trckr_receipts:
        discovery_file.write_text(json.dumps({"by_path": by_path}), encoding="utf-8")
    return delivered


def send_receipts(session_id, key, found, deadline, now):
    """POST newly found receipts plus any left from a failed run; keep them queued on failure.
    The server dedupes (session + kind + ref), so a resend never double counts."""
    queue_file = STATE / f"{session_id}.receipts.json"
    queued = load_json(queue_file, [])
    seen, todo = set(), []
    for r in queued + found:
        k = (r.get("kind"), r.get("ref"))
        if k not in seen:
            seen.add(k)
            todo.append(r)
    if not todo:
        return 0
    try:
        if trckr_receipts is None or now() >= deadline:
            raise TimeoutError("no time left this run")
        for i in range(0, len(todo), 200):
            trckr_receipts.post_receipts(RECEIPTS_URL, key, todo[i : i + 200], REQUEST_TIMEOUT_S)
    except Exception as e:  # noqa: BLE001 - never fail the session
        log(f"receipts post failed ({type(e).__name__}: {e}); {len(todo)} receipt(s) queued")
        queue_file.write_text(json.dumps(todo[-1000:]), encoding="utf-8")
        return 0
    queue_file.unlink(missing_ok=True)
    return len(todo)


def main():
    key = os.environ.get("TRCKR_INGEST_KEY")
    if not key:
        return
    run(json.load(sys.stdin), key)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        log(f"hook error ({type(e).__name__}: {e})")
    sys.exit(0)
