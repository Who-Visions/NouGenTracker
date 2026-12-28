"""Export the prices fleet_summary bills the dailies at, for the Trckr worker's history port.

The worker (workers/trckr/src/history.js) reads the same committed dailies and must arrive at the
same dollars as fleet_summary._bill / _bill_cold. Rather than re-implement pricing_live's whole
resolver in JS, this script asks token_tracker.price_for for every (model, day) the dailies hold and
writes the answers as dated bands, plus the flat table the JS falls back to for a model that shows
up after the export (same rules: free lanes, synthetic, -thinking, variant suffixes, $1/$4 default).

It also writes a parity fixture: fleet_summary and canonical_summary totals for fixed windows, which
workers/trckr/test/history.test.mjs checks the JS against on the same files.

    python history_prices.py            # rewrite both files
    python history_prices.py --staged   # pre-commit: rebuild and stage them if a settled day is staged

An export that changes a settled day calls refresh_for(), so the files move with the day.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

import fleet_summary as fs
import token_tracker as tt

ROOT = Path(__file__).resolve().parent
OUT_JS = ROOT / "workers" / "trckr" / "src" / "history_prices.js"
OUT_FIXTURE = ROOT / "workers" / "trckr" / "test" / "fixtures" / "history_parity.json"

# Fixed, already-settled windows: the machines' scheduled exports only rewrite the last day or two.
PARITY_WINDOWS = [("2026-11-01", "2026-11-07"), ("2025-12-08", "2026-11-30")]


@lru_cache(maxsize=None)
def _rate(model: str, day: str):
    inp, out, cr, src = tt.price_for(model, day)
    return [float(inp), float(out), float(cr), str(src)]


def build_table(records):
    seen = {}
    for rec in records:
        for model in (rec.get("models") or {}):
            seen.setdefault(model, set()).add(rec["date"])
    table = {}
    for model in sorted(seen):
        bands = []
        for day in sorted(seen[model]):
            rate = _rate(model, day)
            if bands and bands[-1]["rate"] == rate:
                bands[-1]["until"] = day
            else:
                bands.append({"from": day, "until": day, "rate": rate})
        table[model] = bands
    flat = {k: _rate(k, None) for k in sorted(tt.MODEL_PRICING)}
    return table, flat


def parity(since: str, until: str):
    now = datetime(2026, 12, 8, 23, 0, tzinfo=timezone.utc)
    canon = fs.canonical_summary(since, until, now=now)
    records = [r for r in fs._read_dailies(fs.DAILIES) if since <= r["date"] <= until]
    cost = cold = 0.0
    for rec in records:
        for model, bucket in (rec.get("models") or {}).items():
            cost += fs._bill(model, bucket, rec["date"])
            cold += fs._bill_cold(model, bucket, rec["date"])
    cold_c, cost_c, _paid, _abs = fs.validate_and_clamp_accounting(cold, cost, 0.0)
    return {
        "since": since, "until": until,
        "list_cost_usd": cost_c, "no_cache_cost_usd": cold_c,
        "list_cost_raw": cost, "no_cache_cost_raw": cold,
        "exact_tokens": canon["exact_tokens"], "estimated_tokens": canon["estimated_tokens"],
        "blended_total": canon["blended_total"], "invocations": canon["invocations"],
        "confidence": canon["confidence"], "days_covered": canon["window"]["days_covered"],
        "lanes": [l["lane"] for l in canon["lanes"]],
    }


def committed_table():
    """The dated bands now in OUT_JS, or {} when it is missing or unreadable."""
    try:
        return json.loads(OUT_JS.read_text(encoding="utf-8").split("HISTORY_PRICES = ", 1)[1].rstrip().rstrip(";"))["dated"]
    except (OSError, IndexError, KeyError, ValueError):
        return {}


def changed_rates(old, records):
    """Published (model, day) rates this machine would now price differently."""
    out = []
    for rec in records:
        for model in (rec.get("models") or {}):
            band = next((b for b in old.get(model, []) if b["from"] <= rec["date"] <= b["until"]), None)
            if band and band["rate"][:3] != _rate(model, rec["date"])[:3]:
                out.append(f"{model} {rec['date']}")
    return sorted(set(out))


def refresh_for(days):
    """Rebuild both files if any of `days` is settled. Returns (paths written, problem or None).

    Rates come partly from this machine's price cache. A stale cache must not rewrite
    published prices as a side effect of an export, so that is refused and named.
    """
    if not any(since <= day <= until for day in days for since, until in PARITY_WINDOWS):
        return [], None
    records = fs._read_dailies(fs.DAILIES)
    changed = changed_rates(committed_table(), records)
    if changed:
        return [], (f"price files not rebuilt: {len(changed)} published rate(s) would change, "
                    f"first {changed[0]}. Check the prices, then run python history_prices.py")
    main(records)
    return [OUT_JS, OUT_FIXTURE], None


def staged() -> int:
    def git(*args):
        return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout

    daily = r"dailies/[^/]+/(\d{4}-\d{2}-\d{2})\.json$"
    days = re.findall("^" + daily, git("diff", "--cached", "--name-only", "--", "dailies/"), re.M)
    if not any(since <= day <= until for day in days for since, until in PARITY_WINDOWS):
        return 0
    # The rebuild reads the files on disk. Any daily that differs from what is being
    # committed would put numbers in the fixture that the commit does not hold.
    loose = [line[3:] for line in git("status", "--porcelain", "-uall", "--", "dailies/").splitlines()
             if line[1] != " " and re.search(daily, line)]
    if loose:
        print(f"price files not rebuilt: {len(loose)} daily file(s) have unstaged changes, first "
              f"{loose[0]}. Stage or stash them, then commit again.", file=sys.stderr)
        return 1
    paths, problem = refresh_for(days)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    if paths:
        git("add", "--", *map(str, paths))
    return 0


def main(records=None) -> int:
    records = records or fs._read_dailies(fs.DAILIES)
    table, flat = build_table(records)
    body = {
        "generated_by": "history_prices.py",
        "rule": "token_tracker.price_for(model, day): USD per 1M tokens [input, output, cache_read, source]",
        "default": list(tt.DEFAULT_PRICING[:3]) + ["default-unpriced"],
        "free": sorted(tt.FREE_LOCAL_MODELS),
        "variant_suffixes": list(tt._VARIANT_SUFFIXES),
        "dated": table,
        "flat": flat,
    }
    OUT_JS.write_text(
        "// Generated by history_prices.py from token_tracker.price_for. Do not edit by hand.\n"
        "// Dated bands per model the dailies hold, plus the flat table for later models.\n"
        f"export const HISTORY_PRICES = {json.dumps(body, indent=None, separators=(',', ':'))};\n",
        encoding="utf-8")
    OUT_FIXTURE.write_text(json.dumps([parity(a, b) for a, b in PARITY_WINDOWS], indent=2) + "\n",
                           encoding="utf-8")
    print(f"{OUT_JS.relative_to(ROOT)}: {len(table)} dated models, {len(flat)} flat")
    print(f"{OUT_FIXTURE.relative_to(ROOT)}: {len(PARITY_WINDOWS)} windows")
    return 0


if __name__ == "__main__":
    raise SystemExit(staged() if "--staged" in sys.argv[1:] else main())
