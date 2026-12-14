"""Spot-check: re-post a random sample of backfilled turns to trckr and report per-item results.

Idempotent on (lane, request_id). Reports how many sampled turns the ledger accepts,
their status, and any per-item error. Does not print the key.
"""
import collections
import json
import os
import random
import sys
import urllib.request

URL = "https://trckr.nougenai.com/v1/turns"
SRC = "readouts/trckr_backfill.jsonl"
SAMPLE = int(os.environ.get("SAMPLE", "20"))
SEED = int(os.environ.get("SEED", "7"))

sys.path.insert(0, "C:/Users/super/Outpost/NouGen/src")


def load_key() -> str:
    key = os.environ.get("TRCKR_INGEST_KEY")
    if key:
        return key
    from nougen_shards.keymaker import get_secret
    name = os.environ.get("TRCKR_KEY_NAME", "TRCKR_INGEST_KEY_WHOART_CLAUDE_CODE_20261207")
    return get_secret(name)


def main() -> int:
    with open(SRC, encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if line.strip()]
    random.seed(SEED)
    sample = random.sample(rows, min(SAMPLE, len(rows)))
    key = load_key()
    req = urllib.request.Request(
        URL,
        data=json.dumps(sample).encode(),
        method="POST",
        headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
            "User-Agent": "NouGenTracker-spotcheck/1.0",  # default urllib UA is blocked (CF 1010)
        },
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        body = json.loads(resp.read().decode())
    if isinstance(body, dict):
        print("response keys:", sorted(body.keys()))
        print("recorded:", body.get("recorded"))
        results = body.get("results") or body.get("items") or body.get("turns") or []
    else:
        results = body
    if results and not isinstance(results[0], dict):
        print("response shape:", type(body).__name__, json.dumps(body)[:400])
        return 2
    ok = sum(1 for r in results if r.get("ok"))
    statuses = collections.Counter(r.get("status", "-") for r in results if r.get("ok"))
    errors = [r for r in results if not r.get("ok")]
    print(f"sampled={len(sample)} ok={ok} err={len(errors)}")
    print("statuses:", dict(statuses))
    for e in errors[:10]:
        print("error:", json.dumps(e)[:300])
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
