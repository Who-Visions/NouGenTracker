"""Reconcile a closed local daily with a same-window Trckr lane readback.

Run with a saved `trckr_usage(group_by=lane, since=..., until=...)` response.
Only compares measured aggregate buckets; a match is not request-ID parity.
No writes or network calls. Nonzero exit means incomplete/mismatched coverage.
"""
import argparse
import json
from datetime import date, datetime, time, timedelta
from pathlib import Path

from trckr_nightly_sweep import ET
from trckr_codex_sweep import timestamp


def number(row, key):
    v = row.get(key)
    if type(v) is not int or v < 0:
        raise ValueError(f'missing or invalid {key}')
    return v


def reconcile(daily, usage, lane, source):
    day = date.fromisoformat(daily['date'])
    start = datetime.combine(day, time.min, tzinfo=ET)
    end = datetime.combine(day + timedelta(days=1), time.min, tzinfo=ET)
    if daily.get('partial') is not False:
        raise ValueError('local daily is partial or unverified')
    if usage.get('group_by') != 'lane' or timestamp(usage.get('since')) != start or timestamp(usage.get('until')) != end:
        raise ValueError('readback must use the same full Eastern day grouped by lane')
    suffixes = {"Claude Code": "claude-code", "OpenAI Codex": "codex", "Antigravity": "agy", "Gemini CLI": "gemini-cli"}
    if source not in suffixes or lane != f"{daily['machine']}-{suffixes[source]}":
        raise ValueError('lane is not bound to the local daily machine')
    source_row = daily.get('sources', {}).get(source)
    if not isinstance(source_row, dict):
        return {'status': 'local_source_unknown', 'lane': lane, 'date': str(day), 'source': source}
    expected = {'input': number(source_row, 'input_tokens'), 'cache_read': number(source_row, 'cache_read'),
                'cache_write': number(source_row, 'cache_creation'),
                'output': number(source_row, 'output_tokens') + number(source_row, 'reasoning')}
    rows = usage.get('rows')
    if not isinstance(rows, list) or any(not isinstance(r, dict) for r in rows):
        raise ValueError('invalid lane readback rows')
    matches = [r for r in rows if r.get('key') == lane]
    if not matches:
        return {'status': 'central_lane_missing', 'lane': lane, 'date': str(day), 'expected': expected}
    if len(matches) != 1:
        raise ValueError('ambiguous lane readback')
    r = matches[0]
    observed = {k: number(r, k) for k in expected}
    unknown = number(r, 'unknown_turns')
    fields = r.get('unknown_fields', {})
    # Derived native receipt identity is not a missing token counter. Preserve
    # that caveat separately; any missing usage field still makes parity unknown.
    only_identity_unknown = (isinstance(fields, dict) and set(fields) == {'provider_request_id'}
                             and fields['provider_request_id'] == unknown)
    if number(r, 'estimated_turns') or (unknown and not only_identity_unknown):
        state = 'central_uncertain'
    else:
        state = 'aggregate_match' if expected == observed else 'aggregate_mismatch'
    return {'status': state, 'lane': lane, 'date': str(day), 'expected': expected, 'observed': observed,
            'delta': {k: observed[k] - expected[k] for k in expected}, 'request_id_parity': False,
            'unpriced_turns': number(r, 'unpriced'), 'unknown_provider_ids': unknown if only_identity_unknown else None}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--daily', required=True, type=Path)
    ap.add_argument('--usage', required=True, type=Path)
    ap.add_argument('--lane', required=True)
    ap.add_argument('--source', required=True)
    args = ap.parse_args()
    try:
        result = reconcile(json.loads(args.daily.read_text(encoding='utf-8-sig')),
                           json.loads(args.usage.read_text(encoding='utf-8-sig')), args.lane, args.source)
    except (ValueError, TypeError, KeyError, OSError) as exc:
        print(json.dumps({'status': 'unverified', 'reason': str(exc)}))
        return 2
    print(json.dumps(result))
    return 0 if result['status'] == 'aggregate_match' else 1


if __name__ == '__main__':
    raise SystemExit(main())
