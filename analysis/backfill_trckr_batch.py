"""Batch-post backfilled turns to the trckr ingest endpoint.

Reads one or more turn jsonl files, dedupes on (lane, request_id), sorts by `at`, and posts
up to --batch turns per request (the endpoint limit is 500). Retries 5xx, 429 and network
errors up to 4 attempts. Ingest is idempotent on (lane, request_id), so re-posting is safe.

Per-item failures (ok:false) are written to readouts/trckr_backfill_errors.jsonl with the
batch index. The journal is replaced atomically after each attempted batch; retries
keep other batches’ records. Use the same input and --batch for --only retries and
run only one writer at a time. An unsuccessful attempted batch exits nonzero.

Usage:
  python analysis/backfill_trckr_batch.py <in.jsonl> [<in2.jsonl> ...]
  python analysis/backfill_trckr_batch.py <in.jsonl> --only 4,21,38,40   # retry specific batches

Key: TRCKR_INGEST_KEY env var, else keymaker secret named by TRCKR_KEY_NAME.
The key is never printed.
"""
import argparse
import collections
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request

URL = "https://trckr.nougenai.com/v1/turns"
ERR_LOG = "readouts/trckr_backfill_errors.jsonl"
ATTEMPTS = 4
UA = "NouGenTracker-backfill/1.0"  # default urllib UA is blocked by Cloudflare (error 1010)

sys.path.insert(0, "C:/Users/super/Outpost/NouGen/src")


def load_key() -> str:
    key = os.environ.get("TRCKR_INGEST_KEY")
    if key:
        return key
    from nougen_shards.keymaker import get_secret
    name = os.environ.get("TRCKR_KEY_NAME", "TRCKR_INGEST_KEY_WHOART_CLAUDE_CODE_20261207")
    return get_secret(name)


def read_turns(paths):
    seen = set()
    turns = []
    for path in paths:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                t = json.loads(line)
                k = (t.get("lane"), t.get("request_id"))
                if k in seen:
                    continue
                seen.add(k)
                turns.append(t)
    turns.sort(key=lambda t: t.get("at") or "")
    return turns


def post(batch, key):
    data = json.dumps(batch).encode()
    last = None
    for attempt in range(1, ATTEMPTS + 1):
        req = urllib.request.Request(
            URL,
            data=data,
            method="POST",
            headers={
                "Authorization": "Bearer " + key,
                "Content-Type": "application/json",
                "User-Agent": UA,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                try:
                    return resp.status, json.loads(resp.read().decode())
                except (UnicodeDecodeError, json.JSONDecodeError):
                    return resp.status, None
        except urllib.error.HTTPError as err:
            last = err.code
            if err.code < 500 and err.code != 429:
                return err.code, None
        except (urllib.error.URLError, TimeoutError, ConnectionError) as err:
            last = type(err).__name__
        time.sleep(2 ** attempt)
    return last, None


def read_journal():
    try:
        with open(ERR_LOG, encoding="utf-8") as fh:
            rows = [json.loads(line) for line in fh if line.strip()]
    except FileNotFoundError:
        return []
    if any(not isinstance(row, dict) or type(row.get("batch")) is not int for row in rows):
        raise ValueError("invalid error journal; refusing to replace it")
    return rows


def write_journal(rows):
    directory = os.path.dirname(ERR_LOG) or "."
    os.makedirs(directory, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=directory, delete=False
        ) as fh:
            tmp = fh.name
            for row in rows:
                fh.write(json.dumps(row) + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, ERR_LOG)
        tmp = None
    finally:
        if tmp is not None:
            os.unlink(tmp)


def batch_result(idx, batch, code, body):
    items = body.get("turns") if isinstance(body, dict) else None
    if (
        type(code) is not int or not 200 <= code < 300
        or not isinstance(items, list) or len(items) != len(batch)
        or any(not isinstance(item, dict) or type(item.get("ok")) is not bool for item in items)
    ):
        return 0, [{"batch": idx, "ok": False, "status": code,
                    "error": "no complete usable response"}]
    failures = [{**item, "batch": idx} for item in items if not item["ok"]]
    return len(items) - len(failures), failures


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--batch", type=int, default=500)
    ap.add_argument("--only", default="", help="comma-separated batch indexes to post (retry failed batches)")
    a = ap.parse_args()
    if not 1 <= a.batch <= 500:
        ap.error("--batch must be 1–500")
    try:
        only = {int(x) for x in a.only.split(",") if x.strip()} or None
    except ValueError:
        ap.error("--only requires integer batch indexes")
    turns = read_turns(a.inputs)
    n_batches = (len(turns) + a.batch - 1) // a.batch
    if only is not None and not only <= set(range(n_batches)):
        ap.error("--only contains an index outside this input's batches")
    journal = read_journal()
    print(f"records available: {len(turns)}")
    key = load_key()
    codes = collections.Counter()
    succeeded = failed = 0
    for i in range(0, len(turns), a.batch):
        idx = i // a.batch
        if only is not None and idx not in only:
            continue
        batch = turns[i:i + a.batch]
        code, body = post(batch, key)
        codes[code] += 1
        ok, failures = batch_result(idx, batch, code, body)
        journal = [row for row in journal if row["batch"] != idx] + failures
        write_journal(journal)
        succeeded += ok
        if failures:
            failed += 1
            print(f"batch {idx}: {len(failures)} failure records (status={code})")
    print(f"batch HTTP codes: {dict(codes)}")
    print(f"confirmed successful turns: {succeeded}; failed batches this run: {failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
