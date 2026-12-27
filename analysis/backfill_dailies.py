"""Backfill the trckr ledger (D1 turns) from committed dailies for machine-days it has no rows for.

One turn per (machine, day, model). request_id is deterministic
(dailies:<machine>:<day>:<model>), so a re-run is idempotent. Days the ledger already has rows
for are skipped, so live per-turn data is never double counted.

Usage: python analysis/backfill_dailies.py ledger_snapshot.json [--post] [--machine=<name>]
Key: TRCKR_INGEST_KEY env, else keymaker TRCKR_KEY_NAME (never printed).
"""
import json, os, pathlib, sys, time, urllib.error, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent / "dailies"
URL = os.environ.get("TRCKR_URL", "https://trckr.nougenai.com").rstrip("/") + "/v1/turns"
BATCH = 20


def provider(model):
    m = model.lower()
    if "claude" in m or "opus" in m or "sonnet" in m or "haiku" in m or "fable" in m:
        return "anthropic"
    if "gemini" in m:
        return "google"
    if "gpt" in m or m.startswith("o3") or m.startswith("o4") or "codex" in m:
        return "openai"
    return None


def turns_for(machine, day, doc):
    out = []
    for model, b in sorted((doc.get("models") or {}).items()):
        tok = {k: int(b.get(k, 0) or 0) for k in ("input_tokens", "output_tokens", "cache_read", "cache_creation", "reasoning")}
        if not any(tok.values()):
            continue
        clean = model.replace(" (estimated)", "").strip()
        t = {
            # A day can list "X" and "X (estimated)" separately; keep both ids distinct.
            "request_id": f"dailies:{machine}:{day}:{clean}{':est' if clean != model.strip() else ''}"[:200],
            "lane": f"{machine}-dailies-backfill",
            "session_id": f"dailies:{machine}:{day}",
            "client": "dailies-backfill",
            "model": clean,
            "at": f"{day}T12:00:00Z",
            "input_tokens": tok["input_tokens"],
            "output_tokens": tok["output_tokens"],
            "cache_read_tokens": tok["cache_read"],
            "cache_write_5m_tokens": tok["cache_creation"],
            "cache_write_1h_tokens": 0,
            "reasoning_tokens": tok["reasoning"],
            # Muse's cache split is a real estimate; every other count is real, "(estimated)" label or not.
            "accounting": "estimated" if "muse" in clean.lower() else "verified",
        }
        p = provider(clean)
        if p:
            t["provider"] = p
        out.append(t)
    return out


def key():
    k = os.environ.get("TRCKR_INGEST_KEY")
    if k:
        return k
    sys.path.insert(0, r"C:\Users\super\Outpost\NouGen\src")
    os.environ.setdefault("NOUGEN_SECRETS_VAULT_DIR", str(pathlib.Path.home() / ".nougen" / "secrets"))
    os.environ.setdefault("NOUGEN_VAULT_DIR", str(pathlib.Path.home() / ".nougen" / "shards"))
    from nougen_shards.keymaker import get_secret
    return get_secret(os.environ.get("TRCKR_KEY_NAME", "TRCKR_INGEST_KEY_WHOART_CLAUDE_CODE_20261207"))


def post(batch, k):
    req = urllib.request.Request(URL, data=json.dumps({"turns": batch}).encode(), method="POST",
                                 headers={"authorization": f"Bearer {k}", "content-type": "application/json",
                                          "user-agent": "trckr-dailies-backfill/1"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = json.loads(r.read() or b"{}")
    res = body.get("results") or []
    return sum(1 for x in res if x.get("ok")), [x for x in res if not x.get("ok")][:3]


def main():
    ledger = {(r["mach"], r["d"]) for r in json.loads(pathlib.Path(sys.argv[1]).read_text())}
    turns = []
    only = next((a.split('=',1)[1] for a in sys.argv if a.startswith('--machine=')), None)
    for mdir in sorted(p for p in ROOT.iterdir() if p.is_dir() and (only is None or p.name == only)):
        for f in sorted(mdir.glob("????-??-??.json")):
            if (mdir.name, f.stem) in ledger:
                continue
            turns += turns_for(mdir.name, f.stem, json.loads(f.read_text(encoding="utf-8")))
    total = sum(t["input_tokens"] + t["output_tokens"] + t["cache_read_tokens"] + t["cache_write_5m_tokens"] for t in turns)
    print(f"{len(turns)} turns, {total/1e9:.2f}B tokens")
    if "--post" not in sys.argv:
        return
    k, ok, bad = key(), 0, []
    for i in range(0, len(turns), BATCH):
        for attempt in range(3):
            try:
                n, errs = post(turns[i:i + BATCH], k)
                ok += n
                bad += errs
                break
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                if attempt == 2:
                    print(f"batch {i} failed: {e}")
                time.sleep(2 * (attempt + 1))
    print(f"accepted {ok}/{len(turns)}; sample rejects {bad[:3]}")


if __name__ == "__main__":
    main()
