"""Compare dailies/<machine>/<date>.json totals against the trckr D1 ledger.

Usage: python analysis/ledger_gap.py ledger.json
ledger.json = [{"mach": ..., "d": "YYYY-MM-DD", "t": tokens}, ...] from D1.
A machine-day counts as missing only when the ledger has no rows at all for it
(partial days are reported, never backfilled, so live turns are never double counted).
"""
import json, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent / "dailies"
FIELDS = ("input_tokens", "output_tokens", "cache_read", "cache_creation")


def day_total(doc):
    tot = 0
    for part in ("exact", "estimated"):
        p = doc.get(part) or {}
        tot += sum(int(p.get(f, 0) or 0) for f in FIELDS)
    return tot


def load_dailies():
    out = {}
    for mdir in ROOT.iterdir():
        if not mdir.is_dir():
            continue
        for f in mdir.glob("????-??-??.json"):
            out[(mdir.name, f.stem)] = day_total(json.loads(f.read_text(encoding="utf-8")))
    return out


def main():
    ledger = {(r["mach"], r["d"]): r["t"] for r in json.loads(pathlib.Path(sys.argv[1]).read_text())}
    dailies = load_dailies()
    missing = {k: v for k, v in dailies.items() if k not in ledger and v > 0}
    partial = sum(max(0, dailies[k] - ledger[k]) for k in dailies if k in ledger)
    by_m = {}
    for (m, _), v in missing.items():
        by_m[m] = by_m.get(m, 0) + v
    print(f"dailies total {sum(dailies.values())/1e9:.2f}B  ledger total {sum(ledger.values())/1e9:.2f}B")
    print(f"missing machine-days {len(missing)} = {sum(missing.values())/1e9:.2f}B  {({m: round(v/1e9,2) for m,v in by_m.items()})}")
    print(f"under-count on days present in both: {partial/1e9:.2f}B (not backfilled)")
    if missing:
        ds = sorted(d for _, d in missing)
        print(f"missing range {ds[0]} .. {ds[-1]}")


if __name__ == "__main__":
    main()
