"""Audit total input from a closed runtime manifest and provider usage receipts.

The caller must obtain the complete call manifest from the host, not infer it
from history. This tool does not authenticate the source or send to Trckr.
Usage: python trckr_closed_run_input.py < closed_run.json
"""
import argparse
import json
import sys


def audit(document):
    if not isinstance(document, dict):
        raise ValueError("expected one closed-run document")
    manifest = document.get("manifest")
    receipts = document.get("receipts")
    if not isinstance(manifest, dict) or not isinstance(receipts, list):
        raise ValueError("manifest and receipts are required")
    run_id, source = manifest.get("run_id"), manifest.get("source")
    if not all(isinstance(s, str) and s.strip() for s in (run_id, source)):
        raise ValueError("run ID and source label are required")
    ids = manifest.get("request_ids")
    if (
        not isinstance(ids, list)
        or not ids
        or not all(isinstance(k, str) and k.strip() for k in ids)
        or len(set(ids)) != len(ids)
    ):
        raise ValueError("manifest must list nonempty, unique call IDs")
    expected = set(ids)
    counts, conflicts, foreign, invalid = {}, set(), set(), set()
    malformed = 0
    for row in receipts:
        if isinstance(row, dict) and row.get("type") == "response.completed":
            row = row.get("response")
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]:
            malformed += 1
            continue
        key = row["id"]
        if key not in expected:
            foreign.add(key)
            continue
        usage = row.get("usage")
        count = usage.get("input_tokens") if isinstance(usage, dict) else None
        if row.get("status") != "completed" or type(count) is not int or count < 0:
            invalid.add(key)
            continue
        if key in counts and counts[key] != count:
            conflicts.add(key)
        counts[key] = count
    valid = set(counts) - conflicts - invalid
    missing = expected - set(counts) - invalid
    closed = manifest.get("status") == "closed" and manifest.get("complete") is True
    complete = closed and not (missing or conflicts or foreign or invalid or malformed)
    return {
        "run_id": run_id, "manifest_source": source,
        "status": "reconciled_to_supplied_receipts" if complete else "unmeasured",
        "manifest_declared_closed_and_complete": closed,
        "expected_calls": len(expected), "valid_calls": len(valid),
        "total_input_tokens": sum(counts.values()) if complete else None,
        "matched_input_tokens_partial": sum(counts[key] for key in valid) if not complete else None,
        "missing_request_ids": sorted(missing),
        "conflicting_request_ids": sorted(conflicts),
        "invalid_request_ids": sorted(invalid),
        "foreign_request_ids": sorted(foreign),
        "malformed_receipts": malformed,
        "cache_split_computed": False,
    }


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    try:
        result = audit(json.load(sys.stdin))
    except ValueError as exc:
        print(f"Closed-run input not reconciled: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0 if result["total_input_tokens"] is not None else 1


if __name__ == "__main__":
    raise SystemExit(main())
