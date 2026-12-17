"""Batch-post backfilled turns to the trckr ingest endpoint.

Reads one or more turn jsonl files, dedupes on (lane, request_id), sorts by `at`, and posts
up to --batch turns per request (the endpoint limit is 500). Retries 5xx, 429 and network
errors up to 4 attempts. Ingest is idempotent on (lane, request_id), so re-posting is safe.

Failures are appended to readouts/trckr_backfill_errors.jsonl (never truncated, so a partial
--only retry cannot erase earlier failures): per-item ok:false results with the batch index, and
a batch-level record when a batch got no usable response. Each run starts with a run marker line.
Exit status is 1 if any selected turn was not accepted, else 0.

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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--batch", type=int, default=500)
    ap.add_argument("--only", default="", help="comma-separated batch indexes to post (retry failed batches)")
    a = ap.parse_args()

    if not 1 <= a.batch <= 500:
        ap.error("--batch must be between 1 and 500")
    only = None
    if a.only:
        try:
            only = {int(x) for x in a.only.split(",")}
        except ValueError:
            ap.error("--only must be a comma-separated list of batch indexes")
    turns = read_turns(a.inputs)
    batch_count = (len(turns) + a.batch - 1) // a.batch
    if only is not None and any(i < 0 or i >= batch_count for i in only):
        ap.error("--only contains a batch index outside this input")
    print(f"records to post: {len(turns)}")
    key = load_key()

    codes = collections.Counter()
    results = collections.Counter()
    os.makedirs(os.path.dirname(ERR_LOG), exist_ok=True)
    failed_batches = 0
    with open(ERR_LOG, "a", encoding="utf-8") as err_log:
        err_log.write(json.dumps({"run": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                  "only": sorted(only) if only is not None else None}) + "\n")
        for i in range(0, len(turns), a.batch):
            idx = i // a.batch
            if only is not None and idx not in only:
                continue
            batch = turns[i:i + a.batch]
            code, body = post(batch, key)
            codes[code] += 1
            if not isinstance(code, int) or not 200 <= code < 300 or not isinstance(body, dict):
                print(f"batch {idx}: no usable response (last={code})")
                failed_batches += 1
                err_log.write(json.dumps({"batch": idx, "ok": False,
                                          "error": f"no usable response (last={code})",
                                          "turns": len(batch)}) + "\n")
                continue
            items = body.get("turns")
            if (not isinstance(items, list) or len(items) != len(batch)
                    or any(not isinstance(item, dict) or type(item.get("ok")) is not bool for item in items)):
                failed_batches += 1
                err_log.write(json.dumps({"batch": idx, "ok": False,
                                          "error": "invalid or incomplete per-turn response"}) + "\n")
                continue
            for item in items:
                if item.get("ok"):
                    results["ok"] += 1
                else:
                    results["err"] += 1
                    err_log.write(json.dumps({**item, "batch": idx}) + "\n")
    print(f"batch HTTP codes: {dict(codes)}")
    print(f"per-turn results: {dict(results)}")
    if failed_batches or results["err"]:
        print(f"INCOMPLETE: {failed_batches} batch(es) failed, {results['err']} turn(s) rejected; see {ERR_LOG}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
