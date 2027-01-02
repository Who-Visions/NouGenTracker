"""Convert native Codex rollout counters to usage-only Trckr turns.

No prompts, completions, paths or account IDs leave the machine. Never use a
thread's lifetime total as a new request. A locally derived ID is stable across
replays, but is not a provider response ID; report that provenance explicitly.
"""
import hashlib
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

FIELDS = ('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
          'output_tokens', 'reasoning_output_tokens', 'total_tokens')


def timestamp(value):
    if not isinstance(value, str):
        raise ValueError('missing timestamp')
    at = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if at.tzinfo is None:
        raise ValueError('timestamp needs offset')
    return at.astimezone(timezone.utc)


def counts(value):
    if not isinstance(value, dict):
        raise ValueError('missing usage counters')
    # Older native logs omit the cache-write bucket, but normally include the
    # nested cache/read and reasoning subtotals. Refuse missing measured totals.
    out = {f: value.get(f, 0) if f == 'cache_write_input_tokens' else value.get(f) for f in FIELDS}
    if any(type(v) is not int or v < 0 for v in out.values()):
        raise ValueError('invalid usage counter')
    i, c, w, o, r, t = (out[f] for f in FIELDS)
    if c + w > i or r > o or i + o != t:
        raise ValueError('unreconciled nested usage counters')
    return out


def rollout(lines, lane, start, end):
    """Yield measured increments and a count of gaps, not fabricated zeros.

    Only trust a first snapshot with a matching last call, or an increment that
    exactly equals the reported last call. Repeated totals are no-ops. When a
    delta covers multiple calls or a resumed prefix is unavailable, report a
    gap rather than assign the whole delta to the wrong model/time/request.
    """
    rows, gaps = [], Counter()
    session = provider = model = turn_id = None
    previous = None
    for line in lines:
        try:
            rec = json.loads(line)
            if not isinstance(rec, dict):
                raise ValueError('invalid row')
        except (ValueError, UnicodeError):
            gaps['malformed_row'] += 1
            continue
        p = rec.get('payload')
        if not isinstance(p, dict):
            continue
        kind = rec.get('type')
        if kind == 'session_meta':
            sid = p.get('id') or p.get('session_id')
            if session is not None and sid != session:
                gaps['mixed_sessions'] += 1
                return [], gaps
            session, provider = sid, p.get('model_provider')
        elif kind == 'turn_context':
            model, turn_id = p.get('model'), p.get('turn_id')
        elif kind == 'event_msg' and p.get('type') == 'token_count':
            info = p.get('info')
            if info is None:  # rate-limit-only event, not an observed call
                continue
            try:
                at = timestamp(rec.get('timestamp'))
            except (ValueError, OverflowError):
                gaps['invalid_timestamp'] += 1
                previous = None
                continue
            in_window = start <= at < end
            try:
                total = counts(info.get('total_token_usage') if isinstance(info, dict) else None)
            except ValueError:
                if in_window:
                    gaps['invalid_total'] += 1
                previous = None
                continue
            base, previous = previous, total
            if base == total:
                continue
            try:
                last = counts(info.get('last_token_usage'))
                delta = total if base is None else {f: total[f] - base[f] for f in FIELDS}
                if delta != last or last['total_tokens'] <= 0:
                    raise ValueError('not an exact single-call increment')
                if not all(isinstance(v, str) and v.strip() for v in (session, turn_id, model)) or provider != 'openai':
                    raise ValueError('unknown session, turn, model or provider')
                # OpenAI cache writes are not normally reported by these logs.
                # A nonzero write is held until its pricing tier is known.
                if last['cache_write_input_tokens']:
                    raise ValueError('unknown cache-write tier')
            except ValueError:
                if in_window:
                    gaps['unmeasured_increment'] += 1
                continue
            if not in_window:
                continue
            identity = json.dumps([session, turn_id, [total[f] for f in FIELDS]], separators=(',', ':'))
            rid = 'codex-rollout:' + hashlib.sha256(identity.encode()).hexdigest()
            rows.append({'request_id': rid, 'session_id': session, 'lane': lane,
                         'client': 'codex', 'provider': 'openai', 'model': model,
                         'at': at.isoformat(), 'input_tokens': last['input_tokens'] - last['cached_input_tokens'],
                         'cache_read_tokens': last['cached_input_tokens'], 'output_tokens': last['output_tokens'],
                         'reasoning_tokens': last['reasoning_output_tokens'], 'accounting': 'verified',
                         'unknown': ['provider_request_id']})
    return rows, gaps


def collect(root, lane, start, end):
    if not isinstance(lane, str) or not lane.endswith('-codex') or not lane[:-6].strip():
        raise ValueError('use the canonical machine-codex lane')
    root = Path(root)
    by_id, gaps, conflicts = {}, Counter(), set()
    files = 0
    if not root.is_dir():
        return [], {'source_unavailable': 1}, 0
    for path in sorted(root.rglob('rollout-*.jsonl')):
        try:
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                gaps['out_of_scope_file'] += 1
                continue
            if path.stat().st_mtime < start.timestamp():
                continue
            files += 1
            with path.open(encoding='utf-8') as f:
                rows, local_gaps = rollout(f, lane, start, end)
            gaps.update(local_gaps)
        except (OSError, UnicodeError):
            gaps['unreadable_file'] += 1
            continue
        for row in rows:
            rid = row['request_id']
            if rid in by_id and by_id[rid] != row:
                conflicts.add(rid)
            by_id[rid] = row
    for rid in conflicts:
        del by_id[rid]
    if conflicts:
        gaps['conflicting_receipt'] += len(conflicts)
    return sorted(by_id.values(), key=lambda r: (r['at'], r['request_id'])), dict(gaps), files


def send(rows, key):
    """Only exact request-ID acknowledgments count; no redirect or 200 fallback.

    Keep all source receipts on disk, so retrying the same range is idempotent.
    A partial or rejected response fails the run and remains visible.
    """
    import urllib.request
    from trckr_openai_receipt import INGEST, NoRedirect

    accepted, rejected = set(), set()
    for i in range(0, len(rows), 20):
        batch = rows[i:i + 20]
        expected = {t['request_id'] for t in batch}
        req = urllib.request.Request(INGEST, json.dumps({'turns': batch}).encode(), method='POST',
                                     headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
        try:
            with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as response:
                body = json.load(response)
            items = body.get('turns') if isinstance(body, dict) else None
            ack = {r['request_id'] for r in items if isinstance(r, dict) and r.get('ok') is True
                   and isinstance(r.get('request_id'), str)} if isinstance(items, list) else set()
        except (OSError, ValueError):
            ack = set()
        accepted.update(expected & ack)
        rejected.update(expected - ack)
    return accepted, rejected
