#!/usr/bin/env python3
"""Antigravity PreInvocation hook: per-turn NouGen token & cost telemetry.

Fast (<50ms), zero-network, zero-bloat ephemeral HUD injected on every turn.
Computes:
1. Per-turn token delta & estimated USD cost from the active conversation transcript.
2. Session cumulative tokens & estimated USD cost.
3. Today's Phoebus daily aggregate from NouGenTracker/dailies/phoebus/ if present.

Retry persistence (phase 1, Trckr #53 follow-up): every turn's rows are appended
to a daily local JSONL buffer first, then each run re-sends up to 50 oldest
unacked rows before the current turn's rows. Acked request_ids live in the
state file; re-sends are safe because the server upserts on
sha256(owner|lane|request_id).
"""
from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

HOME = Path.home()
BRAIN_DIR = HOME / ".gemini" / "antigravity" / "brain"
STATE_FILE = HOME / ".nougen" / "state" / "agy_turn_usage.json"
TRACKER_DIR = Path(
    os.environ.get("NOUGENTRACKER_DIR", str(HOME / "The Observatory" / "NouGenTracker"))
)
TRCKR_MCP_URL = os.environ.get("TRCKR_URL", "https://trckr.nougenai.com").rstrip("/") + "/mcp"
TRCKR_MODEL = os.environ.get("NOUGEN_AGY_MODEL", "gemini-2.5-flash")
TRCKR_PROVIDER = os.environ.get("NOUGEN_AGY_PROVIDER", "google")

# Default conservative Gemini/Antigravity blended estimation rates ($ per 1M tokens)
INPUT_RATE_PER_M = float(os.environ.get("NOUGEN_AGY_INPUT_RATE_PER_M", "0.30"))
CACHE_READ_RATE_PER_M = float(os.environ.get("NOUGEN_AGY_CACHE_READ_RATE_PER_M", "0.03"))
OUTPUT_RATE_PER_M = float(os.environ.get("NOUGEN_AGY_OUTPUT_RATE_PER_M", "2.50"))

# --- Trckr retry persistence, phase 1 (client-side replay) -----------------
# The hook appends every turn's rows to a daily local JSONL buffer first, then
# POSTs them to POST /v1/turns. The server upserts on
# sha256(owner|lane|request_id), so re-sending a row is safe. This section
# re-sends unacked rows on every hook run, acks only on a 200 whose per-turn
# array is all ok:true, and never silently drops unacked rows.
PRICES_URL = TRCKR_MCP_URL[: -len("/mcp")] + "/v1/prices"
PRICE_CACHE = Path(os.environ.get("TRCKR_HOME") or HOME / ".nougen" / "trckr") / "prices.json"
PRICE_TTL_S = float(os.environ.get("TRCKR_PRICE_TTL_S", "21600"))
PRICE_TIMEOUT_S = float(os.environ.get("TRCKR_PRICE_TIMEOUT_S", "1.8"))
RESELLERS = {"openrouter", "huggingface"}
EFFORT_SUFFIX = re.compile(r"(?:-tiered)?-(?:low|medium|high)$")
RATE_ENV_KEYS = (
    "NOUGEN_AGY_INPUT_RATE_PER_M",
    "NOUGEN_AGY_CACHE_READ_RATE_PER_M",
    "NOUGEN_AGY_OUTPUT_RATE_PER_M",
)

RETRY_STATE_KEY = "_trckr_retry"
RETRY_BATCH_SIZE = 50
CIRCUIT_BREAKER_401_THRESHOLD = 5
BUFFER_KEEP_DAYS = 7
BUFFER_PRUNE_AFTER_DAYS = 30
BUFFER_MAX_BYTES = 5 * 1024 * 1024


def _read_stdin_payload() -> dict[str, Any]:
    try:
        if not sys.stdin.isatty():
            raw = sys.stdin.read().strip()
            if raw:
                return json.loads(raw)
    except Exception:
        pass
    return {}


def _find_transcript(payload: dict[str, Any]) -> tuple[str, Path | None]:
    conv_id = (
        payload.get("conversation_id")
        or payload.get("conversationId")
        or payload.get("session_id")
        or ""
    )
    if conv_id:
        p = BRAIN_DIR / str(conv_id) / ".system_generated" / "logs" / "transcript.jsonl"
        if p.exists():
            return str(conv_id), p

    # Fallback: most recently modified transcript.jsonl in BRAIN_DIR
    best_path: Path | None = None
    best_mtime = -1.0
    if BRAIN_DIR.exists():
        for entry in BRAIN_DIR.iterdir():
            if not entry.is_dir():
                continue
            cand = entry / ".system_generated" / "logs" / "transcript.jsonl"
            try:
                st = cand.stat()
                if st.st_mtime > best_mtime:
                    best_mtime = st.st_mtime
                    best_path = cand
                    conv_id = entry.name
            except OSError:
                continue
    return str(conv_id), best_path


def _estimate_transcript_tokens(path: Path) -> tuple[int, int, int, int, dict[str, dict[str, int]]]:
    """Return (uncached_input_tokens, cache_read_tokens, output_tokens, step_count, per_model_usage) from transcript.jsonl."""
    in_chars = 0
    out_chars = 0
    exact_in = 0
    exact_cr = 0
    exact_out = 0
    steps = 0
    by_model: dict[str, dict[str, int]] = {}
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                steps += 1
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                stype = str(obj.get("type") or "")
                content = str(obj.get("content") or "")
                thinking = str(obj.get("thinking") or "")
                model = str(obj.get("model") or "").strip()
                if stype == "PLANNER_RESPONSE":
                    out_chars += len(content) + len(thinking)
                    m_in = int(obj.get("input_tokens") or 0)
                    m_out = int(obj.get("output_tokens") or 0)
                    m_cr = int(obj.get("cache_read_tokens") or 0)
                    if model and (m_in or m_out or m_cr):
                        bucket = by_model.setdefault(model, {"in": 0, "out": 0, "cache_read": 0})
                        bucket["in"] += m_in
                        bucket["out"] += m_out
                        bucket["cache_read"] += m_cr
                        exact_in += m_in
                        exact_cr += m_cr
                        exact_out += m_out
                else:
                    in_chars += len(content)
    except OSError:
        pass
    # Prefer exact model token counts recorded on PLANNER_RESPONSE steps; fall back to ~4 chars/token
    tot_in = exact_in if (exact_in > 0 or exact_cr > 0) else (in_chars // 4)
    tot_out = exact_out if exact_out > 0 else (out_chars // 4)
    return tot_in, exact_cr, tot_out, steps, by_model


def _load_state() -> dict[str, Any]:
    try:
        if STATE_FILE.exists():
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _save_state(state: dict[str, Any]) -> None:
    try:
        STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        tmp.replace(STATE_FILE)
    except Exception:
        pass


def _norm_model(name: str) -> str:
    return re.sub(r"[\s_.]+", "-", str(name or "").strip().lower())


def _load_price_table() -> dict[str, Any] | None:
    """Trckr's public /v1/prices, cached on disk. Never raises; None means no table."""
    cache = PRICE_CACHE
    data = None
    try:
        data = json.loads(cache.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    if not isinstance(data, dict):
        data = None
    now = time.time()
    if data is not None and now - float(data.get("_read") or 0) <= PRICE_TTL_S:
        return data
    # The hook keeps its own backoff mark. trckr_watch.py reads the shared cache's _read
    # as "refreshed", so a failed fetch must never write or re-stamp that file.
    retry = cache.with_name("prices.hook-retry")
    try:
        if 0 <= now - float(retry.read_text(encoding="utf-8")) <= PRICE_TTL_S:
            return data
    except (OSError, ValueError):
        pass
    try:
        req = urllib.request.Request(PRICES_URL, headers={"User-Agent": "NouGenTrckrHook/1.2"})
        with urllib.request.urlopen(req, timeout=PRICE_TIMEOUT_S) as resp:
            fresh = json.loads(resp.read().decode("utf-8"))
        if not isinstance(fresh, dict) or not fresh.get("providers"):
            raise ValueError("price board has no providers")
    except Exception:
        # Back off for a full TTL so an offline machine does not wait on every turn.
        try:
            retry.parent.mkdir(parents=True, exist_ok=True)
            retry.write_text(str(now), encoding="utf-8")
        except OSError:
            pass
        return data
    fresh["_read"] = now
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache.with_suffix(".tmp")
        tmp.write_text(json.dumps(fresh), encoding="utf-8")
        tmp.replace(cache)
    except OSError:
        pass
    return fresh


def _rates_for(model: str, table: dict[str, Any] | None) -> tuple[float, float, float] | None:
    """(input, cache_read, output) USD per million for an exact model or alias match.

    Rates set through NOUGEN_AGY_*_RATE_PER_M win, so this returns None then.
    Only today's base band counts (no long-prompt tier).
    """
    if any(os.environ.get(k) for k in RATE_ENV_KEYS):
        return None
    want = _norm_model(model)
    if not want or not isinstance(table, dict):
        return None
    # Antigravity appends the effort setting to the id (gemini-4-neon-low); the price does not.
    base = EFFORT_SUFFIX.sub("", want)
    exact = _band_rates(want, table)
    return exact if exact or base == want else _band_rates(base, table)


def _band_rates(want: str, table: dict[str, Any]) -> tuple[float, float, float] | None:
    today = datetime.date.today().isoformat()
    for provider in table.get("providers") or []:
        # Resellers list the same ids at their own prices; use first-party rows only.
        if str(provider.get("provider") or "") in RESELLERS:
            continue
        for entry in provider.get("models") or []:
            names = [entry.get("model"), *(entry.get("aliases") or [])]
            if want not in {_norm_model(n) for n in names if n}:
                continue
            for band in entry.get("bands") or []:
                if band.get("quarantined") or band.get("min_prompt_tokens"):
                    continue
                if band.get("valid_from") and today < str(band["valid_from"]):
                    continue
                if band.get("valid_until") and today >= str(band["valid_until"]):
                    continue
                inp, out, cached = band.get("input"), band.get("output"), band.get("cache_read")
                if inp is None or out is None:
                    continue
                return float(inp), float(inp if cached is None else cached), float(out)
    return None


def _cost_usd(
    in_tok: int,
    out_tok: int,
    cache_read_tok: int = 0,
    rates: tuple[float, float, float] | None = None,
) -> float:
    in_rate, cr_rate, out_rate = rates or (
        INPUT_RATE_PER_M, CACHE_READ_RATE_PER_M, OUTPUT_RATE_PER_M
    )
    return (
        (in_tok / 1_000_000.0) * in_rate
        + (cache_read_tok / 1_000_000.0) * cr_rate
        + (out_tok / 1_000_000.0) * out_rate
    )


def _cost_by_model(
    in_tok: int,
    out_tok: int,
    cache_read_tok: int,
    by_model: dict[str, dict[str, int]],
    table: dict[str, Any] | None,
) -> float:
    """Price each model's tokens at its own rates; the unattributed rest at the default model's."""
    total = 0.0
    rest_in, rest_out, rest_cr = in_tok, out_tok, cache_read_tok
    for model, use in by_model.items():
        m_in, m_out, m_cr = (int(use.get(k, 0)) for k in ("in", "out", "cache_read"))
        total += _cost_usd(m_in, m_out, m_cr, _rates_for(model, table))
        rest_in, rest_out, rest_cr = rest_in - m_in, rest_out - m_out, rest_cr - m_cr
    return total + _cost_usd(
        max(0, rest_in), max(0, rest_out), max(0, rest_cr), _rates_for(TRCKR_MODEL, table)
    )


def _today_daily_summary() -> str:
    today = datetime.date.today().isoformat()
    for node_dir in ("phoebus", "Who_Mac_Mini", "local"):
        p = TRACKER_DIR / "dailies" / node_dir / f"{today}.json"
        if p.exists():
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
                tot = data.get("totals") or data
                t_in = int(tot.get("input_tokens") or tot.get("input") or 0)
                t_out = int(tot.get("output_tokens") or tot.get("output") or 0)
                if t_in or t_out:
                    return f"{t_in:,} in / {t_out:,} out"
            except Exception:
                pass
    return "local-est"


def _get_trckr_token() -> str:
    tok = os.environ.get("TRCKR_INGEST_KEY") or os.environ.get("TRCKR_ACCESS_TOKEN") or ""
    if tok:
        return tok
    try:
        sys.path.insert(0, str(HOME / "The Observatory" / "NouGen" / "nougenshards" / "src"))
        from nougen_shards import keymaker  # type: ignore
        tok = keymaker.get_secret("TRCKR_INGEST_KEY") or keymaker.get_secret("TRCKR_ACCESS_TOKEN") or ""
        if tok:
            return tok
    except Exception:
        pass
    try:
        env_p = HOME / "The Observatory" / ".env"
        if env_p.exists():
            for line in env_p.read_text(encoding="utf-8").splitlines():
                if line.startswith("TRCKR_INGEST_KEY="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception:
        pass
    return ""


def _retry_state(state: dict[str, Any]) -> dict[str, Any]:
    """Retry-persistence sub-state inside the state file (key "_trckr_retry").

    {"acked": [request_id, ...], "poisoned": {request_id: reason},
     "consec_401": int, "key_fp": str, "last_probe": "YYYY-MM-DD",
     "last_prune": "YYYY-MM-DD"}
    """
    retry = state.get(RETRY_STATE_KEY)
    if not isinstance(retry, dict):
        retry = {}
        state[RETRY_STATE_KEY] = retry
    retry.setdefault("acked", [])
    retry.setdefault("poisoned", {})
    retry.setdefault("consec_401", 0)
    if not isinstance(retry["acked"], list):
        retry["acked"] = []
    if not isinstance(retry["poisoned"], dict):
        retry["poisoned"] = {}
    if not isinstance(retry["consec_401"], int):
        retry["consec_401"] = 0
    return retry


def _buffer_dir() -> Path:
    return HOME / ".nougen" / "trckr"


def _buffer_files() -> list[Path]:
    """Buffer JSONL files, oldest first: legacy agy_turns.jsonl, then dated."""
    d = _buffer_dir()
    if not d.exists():
        return []
    names = sorted(
        p.name
        for p in d.iterdir()
        if p.is_file()
        and (p.name == "agy_turns.jsonl" or (p.name.startswith("agy_turns_") and p.name.endswith(".jsonl")))
    )
    return [d / n for n in names]


def _today_buffer_path() -> Path:
    return _buffer_dir() / f"agy_turns_{datetime.date.today().strftime('%Y%m%d')}.jsonl"


def _append_buffer_rows(rows: list[dict[str, Any]]) -> None:
    d = _buffer_dir()
    d.mkdir(parents=True, exist_ok=True)
    with _today_buffer_path().open("a", encoding="utf-8") as lf:
        for r in rows:
            lf.write(json.dumps(r) + "\n")


def _read_buffer_rows() -> list[dict[str, Any]]:
    """All buffered rows, oldest first. Malformed lines are skipped, not deleted."""
    rows: list[dict[str, Any]] = []
    for path in _buffer_files():
        try:
            with path.open("r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(obj, dict) and obj.get("request_id"):
                        rows.append(obj)
        except OSError:
            continue
    return rows


def _backlog_suffix(n_unacked: int) -> str:
    return f"+backlog({n_unacked})" if n_unacked > 0 else ""


def _parse_ingest_result(body: bytes, sent_rids: list[str]) -> tuple[bool, dict[str, str], int] | None:
    """Parse a 200 body against the rows just sent.

    The Worker answers {"recorded": n, "turns": [{"ok": bool, "request_id": ...,
    "error": ...}, ...]}. Returns (all_ok, failed{rid: reason}, n_ok), or None
    when the body is unusable — never guess an ack from an unreadable body.
    """
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception:
        return None
    turns = data.get("turns") if isinstance(data, dict) else None
    if not isinstance(turns, list):
        return None
    by_rid: dict[str, dict[str, Any]] = {}
    for entry in turns:
        if isinstance(entry, dict) and entry.get("request_id") is not None:
            by_rid[str(entry["request_id"])] = entry
    failed: dict[str, str] = {}
    n_ok = 0
    all_ok = True
    for rid in sent_rids:
        entry = by_rid.get(rid)
        if entry is None or not entry.get("ok"):
            all_ok = False
            if entry is not None:
                failed[rid] = str(entry.get("error") or "ok:false")
        else:
            n_ok += 1
    return all_ok, failed, n_ok


def _post_turns(rows: list[dict[str, Any]], token: str, ingest_url: str, _split_ok: bool = True) -> dict[str, Any]:
    """POST {turns: rows}; judge by the response body, not just the status.

    Returns {"kind": ..., "acked": [...], "poisoned": {rid: reason},
             "status": int|None, "error": str|None}.
    kinds: ok | partial (200, some ok:false) | poison (single-row 413) |
           http (non-200) | error (transport failure / unreadable 200 body).
    """
    result: dict[str, Any] = {"kind": "error", "acked": [], "poisoned": {}, "status": None, "error": None}
    if not rows:
        result["kind"] = "ok"
        return result
    try:
        req = urllib.request.Request(
            ingest_url,
            data=json.dumps({"turns": rows}).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "nougen-usage-turn-hook/1.3",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                status, body = resp.status, resp.read()
        except urllib.error.HTTPError as e:
            try:
                body = e.read()
            except Exception:
                body = b""
            status = e.code
    except Exception as exc:  # timeout / DNS / connection refused / ...
        result["error"] = str(exc)
        return result

    if status == 413 and _split_ok and len(rows) > 1:
        return _merge_post_outcomes(
            _post_turns(rows[: len(rows) // 2], token, ingest_url, _split_ok=False),
            _post_turns(rows[len(rows) // 2:], token, ingest_url, _split_ok=False),
        )
    if status == 413 and len(rows) == 1:
        result["kind"] = "poison"
        result["status"] = 413
        result["poisoned"] = {str(rows[0].get("request_id")): "413 payload too large"}
        return result
    if status == 401:
        result["kind"] = "http"
        result["status"] = 401
        return result
    if status != 200:
        result["kind"] = "http"
        result["status"] = status
        return result
    parsed = _parse_ingest_result(body, [str(r.get("request_id")) for r in rows])
    if parsed is None:
        result["error"] = "unparseable 200 body"
        return result
    all_ok, failed, n_ok = parsed
    if all_ok:
        result["kind"] = "ok"
        result["acked"] = [str(r.get("request_id")) for r in rows]
        return result
    # Partial: poison only rows that failed while other rows succeeded — that
    # proves the key and the network are fine, so the fault is the row itself.
    # A 401 is a key failure and is never per-row poison (handled above).
    result["kind"] = "partial"
    if failed and n_ok > 0:
        result["poisoned"] = failed
    return result


def _merge_post_outcomes(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    """Merge two half-batch outcomes after a 413 split. Each half is judged on
    its own response: a half that was all-ok acks its rows even if the other
    half was not."""
    acked = list(a.get("acked") or []) + list(b.get("acked") or [])
    poisoned = {**(a.get("poisoned") or {}), **(b.get("poisoned") or {})}
    kinds = [a["kind"], b["kind"]]
    if all(k == "ok" for k in kinds):
        kind, status, error = "ok", 200, None
    elif "error" in kinds:
        bad = a if a["kind"] == "error" else b
        kind, status, error = "error", bad.get("status"), bad.get("error")
    elif "http" in kinds:
        bad = a if a["kind"] == "http" else b
        kind, status, error = "http", bad.get("status"), None
    elif "partial" in kinds:
        kind, status, error = "partial", 200, None
    else:
        kind, status, error = "poison", 413, None
    return {"kind": kind, "acked": acked, "poisoned": poisoned, "status": status, "error": error}


def _apply_post_outcome(retry: dict[str, Any], outcome: dict[str, Any]) -> tuple[int, int]:
    """Fold a POST outcome into the retry state. Returns (n_newly_acked, n_poisoned)."""
    acked = set(retry.get("acked") or [])
    n_new = 0
    for rid in outcome.get("acked") or []:
        if rid not in acked:
            acked.add(rid)
            n_new += 1
    retry["acked"] = sorted(acked)
    poisoned = retry.get("poisoned") or {}
    for rid, reason in (outcome.get("poisoned") or {}).items():
        poisoned.setdefault(rid, reason)
    retry["poisoned"] = poisoned
    if outcome["kind"] in ("ok", "partial", "poison"):
        # A 200 (or a 413, which is past auth) proves the key works.
        retry["consec_401"] = 0
    elif outcome["kind"] == "http" and outcome.get("status") == 401:
        retry["consec_401"] = int(retry.get("consec_401") or 0) + 1
    return n_new, len(outcome.get("poisoned") or {})


def _row_age_days(row: dict[str, Any], now: datetime.datetime) -> int | None:
    try:
        at = datetime.datetime.fromisoformat(str(row.get("at")))
    except Exception:
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=datetime.timezone.utc)
    return (now - at).days


def _buffer_file_age_days(path: Path, today: datetime.date) -> int:
    if path.name == "agy_turns.jsonl":
        return 10**9  # legacy file predates rotation: always "old"
    try:
        day = datetime.date(int(path.name[10:14]), int(path.name[14:16]), int(path.name[16:18]))
    except Exception:
        return 0
    return (today - day).days


def _prune_buffer(retry: dict[str, Any]) -> None:
    """Daily buffer housekeeping. Runs at most once per calendar day."""
    today = datetime.date.today()
    if retry.get("last_prune") == today.isoformat():
        return
    retry["last_prune"] = today.isoformat()
    try:
        _prune_buffer_now(retry, today)
    except Exception:
        pass


def _prune_buffer_now(retry: dict[str, Any], today: datetime.date) -> None:
    """Drop stale acked/poisoned rows, enforce the size cap, prune the ack set.

    Never silently drops unacked rows: rows older than 30 days and files older
    than 7 days lose only their acked/poisoned rows, and at the cap the oldest
    acked rows go first, then the oldest poisoned rows. Malformed lines are
    kept verbatim. The ack set and poison map are pruned to surviving rows.
    """
    acked = set(retry.get("acked") or [])
    poisoned = retry.get("poisoned") or {}
    now = datetime.datetime.now(datetime.timezone.utc)
    files = _buffer_files()
    keep: dict[Path, list[tuple[bytes, str | None]]] = {}
    surviving: set[str] = set()
    for path in files:
        try:
            raw_lines = path.read_bytes().splitlines(keepends=True)
        except OSError:
            continue
        kept_lines: list[tuple[bytes, str | None]] = []
        for raw in raw_lines:
            rid: str | None = None
            obj: dict[str, Any] | None = None
            try:
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict) and parsed.get("request_id"):
                    obj = parsed
                    rid = str(parsed["request_id"])
            except Exception:
                pass
            if rid is not None and obj is not None:
                age = _row_age_days(obj, now)
                file_old = _buffer_file_age_days(path, today) > BUFFER_KEEP_DAYS
                stale = (age is not None and age > BUFFER_PRUNE_AFTER_DAYS) or file_old
                if stale and (rid in acked or rid in poisoned):
                    continue  # dropped; not counted as surviving
                surviving.add(rid)
            kept_lines.append((raw, rid))
        keep[path] = kept_lines
    total = sum(len(raw) for lines in keep.values() for raw, _ in lines)
    if total > BUFFER_MAX_BYTES:
        for drop_rids in (acked, set(poisoned)):
            if total <= BUFFER_MAX_BYTES:
                break
            for path in files:
                if total <= BUFFER_MAX_BYTES or path not in keep:
                    break
                kept_lines = []
                for raw, rid in keep[path]:
                    if rid is not None and rid in drop_rids and total > BUFFER_MAX_BYTES:
                        total -= len(raw)
                        surviving.discard(rid)
                        continue
                    kept_lines.append((raw, rid))
                keep[path] = kept_lines
    # Write back only files that changed; delete files left empty.
    for path in files:
        if path not in keep:
            continue
        try:
            orig = path.read_bytes().splitlines(keepends=True)
        except OSError:
            continue
        lines = keep[path]
        if [raw for raw, _ in lines] == orig:
            continue
        try:
            if not lines:
                path.unlink()
            else:
                path.write_bytes(b"".join(raw for raw, _ in lines))
        except OSError:
            pass
    # Prune the ack set and poison map together with the buffer.
    retry["acked"] = sorted(set(retry.get("acked") or []) & surviving)
    retry["poisoned"] = {k: v for k, v in poisoned.items() if k in surviving}


def _record_turn_trckr(
    conv_id: str,
    turn_num: int,
    deltas_by_model: dict[str, dict[str, int]],
    fallback_in: int,
    fallback_out: int,
) -> str:
    """Post per-turn delta to Trckr split per model (lane=antigravity, never lumped). Never blocks or raises.

    Phase 1 retry persistence: rows are appended to the daily local JSONL buffer
    first; every run then re-sends up to 50 oldest unacked rows (oldest first)
    before the current turn's rows, and acks only on a 200 whose per-turn array
    is all ok:true. Re-sends are safe: the server upserts on
    sha256(owner|lane|request_id).
    """
    rows = []
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    if deltas_by_model:
        for model_id, d in sorted(deltas_by_model.items()):
            di, do, dcr = int(d.get("in", 0)), int(d.get("out", 0)), int(d.get("cache_read", 0))
            if di <= 0 and do <= 0 and dcr <= 0:
                continue
            prov = "anthropic" if model_id.startswith("claude") else ("openai" if model_id.startswith("gpt") else TRCKR_PROVIDER)
            rows.append({
                "lane": "antigravity",
                "session_id": conv_id,
                "request_id": f"agy-{conv_id[:8]}-t{turn_num}-{model_id}",
                "model": model_id,
                "provider": prov,
                "input_tokens": di,
                "output_tokens": do,
                "cache_read_tokens": dcr,
                "at": now_iso,
                # Counted from the transcript, not reported by the provider: Trckr keeps it apart from billed spend.
                "accounting": "estimated",
                "unknown": ["reasoning"],
            })
    elif fallback_in > 0 or fallback_out > 0:
        rows.append({
            "lane": "antigravity",
            "session_id": conv_id,
            "request_id": f"agy-{conv_id[:8]}-t{turn_num}",
            "model": TRCKR_MODEL,
            "provider": TRCKR_PROVIDER,
            "input_tokens": fallback_in,
            "output_tokens": fallback_out,
            "cache_read_tokens": 0,
            "at": now_iso,
            "accounting": "estimated",
            "unknown": ["reasoning", "cache"],
        })
    if not rows:
        return "skip"

    state = _load_state()
    retry = _retry_state(state)
    try:
        _append_buffer_rows(rows)
    except Exception:
        pass
    _prune_buffer(retry)

    # One scan of the buffer serves replay + backlog count.
    buffered = _read_buffer_rows()
    acked = set(retry.get("acked") or [])
    poisoned = retry.get("poisoned") or {}
    unacked = [
        r for r in buffered
        if str(r.get("request_id")) not in acked and str(r.get("request_id")) not in poisoned
    ]

    tok = _get_trckr_token()
    ingest_url = os.environ.get("TRCKR_URL", "https://trckr.nougenai.com").rstrip("/") + "/v1/turns"
    if not tok:
        _save_state(state)
        return f"local({len(rows)}m)" + _backlog_suffix(len(unacked))
    # A rotated ingest key gets a fresh chance: the 401 breaker is per-key.
    key_fp = hashlib.sha256(tok.encode("utf-8")).hexdigest()[:12]
    if retry.get("key_fp") != key_fp:
        retry["key_fp"] = key_fp
        retry["consec_401"] = 0
    # Key-level circuit breaker: after ~5 consecutive 401s, stop attempting
    # cloud POSTs and surface that the ingest key needs renewal. One probe
    # attempt per day is allowed so a fixed key can recover without manual
    # state edits.
    if int(retry.get("consec_401") or 0) >= CIRCUIT_BREAKER_401_THRESHOLD:
        today = datetime.date.today().isoformat()
        if retry.get("last_probe") == today:
            _save_state(state)
            return "key-renewal" + _backlog_suffix(len(unacked))
        retry["last_probe"] = today

    batch = unacked[:RETRY_BATCH_SIZE]
    batch_ids = {str(r.get("request_id")) for r in batch}
    outcome = _post_turns(batch, tok, ingest_url)
    n_acked, n_poisoned = _apply_post_outcome(retry, outcome)

    current_ids = {str(r.get("request_id")) for r in rows}
    current_acked = 0
    current_outcome: dict[str, Any] | None = None
    if current_ids & batch_ids:
        current_outcome = outcome
        if outcome["kind"] == "ok":
            current_acked += len(current_ids & batch_ids)
    remaining = [r for r in rows if str(r.get("request_id")) not in batch_ids]
    if remaining and outcome["kind"] in ("ok", "partial", "poison"):
        # Network and key are fine; the current rows get their own attempt.
        # If the batch POST failed at transport/HTTP level instead, the
        # current rows stay buffered and ride the next run's replay batch.
        outcome2 = _post_turns(remaining, tok, ingest_url)
        a2, p2 = _apply_post_outcome(retry, outcome2)
        n_acked += a2
        n_poisoned += p2
        current_outcome = outcome2
        if outcome2["kind"] == "ok":
            current_acked += len(remaining)
    if current_outcome is None:
        current_outcome = outcome

    _save_state(state)
    if current_acked == len(rows):
        status = f"live({len(rows)})"
    elif current_outcome["kind"] == "http":
        status = f"http-{current_outcome.get('status')}"
    elif current_outcome["kind"] in ("partial", "poison"):
        status = f"{current_outcome['kind']}({len(rows)})"
    else:
        status = "local-buffered"
    n_replay_acked = max(0, n_acked - current_acked)
    unacked_left = max(0, len(unacked) - n_acked - n_poisoned)
    suffix = ""
    if n_replay_acked:
        suffix += f"+replay({n_replay_acked})"
    if n_poisoned:
        suffix += f"+poison({n_poisoned})"
    suffix += _backlog_suffix(unacked_left)
    return status + suffix


def main() -> int:
    payload = _read_stdin_payload()
    conv_id, transcript = _find_transcript(payload)
    if not transcript:
        print(json.dumps({"injectSteps": []}))
        return 0

    in_tok, cr_tok, out_tok, steps, by_model = _estimate_transcript_tokens(transcript)
    state = _load_state()
    prev = state.get(conv_id) if isinstance(state.get(conv_id), dict) else {}
    prev_models = prev.get("by_model") if isinstance(prev.get("by_model"), dict) else {}

    turn_num = int(prev.get("turn", 0)) + 1
    d_in = max(0, in_tok - int(prev.get("in_tok", 0)))
    d_cr = max(0, cr_tok - int(prev.get("cr_tok", 0)))
    d_out = max(0, out_tok - int(prev.get("out_tok", 0)))

    deltas_by_model: dict[str, dict[str, int]] = {}
    for m, cur in by_model.items():
        pm = prev_models.get(m) if isinstance(prev_models.get(m), dict) else {}
        dm = {
            "in": max(0, int(cur.get("in", 0)) - int(pm.get("in", 0))),
            "out": max(0, int(cur.get("out", 0)) - int(pm.get("out", 0))),
            "cache_read": max(0, int(cur.get("cache_read", 0)) - int(pm.get("cache_read", 0))),
        }
        if dm["in"] or dm["out"] or dm["cache_read"]:
            deltas_by_model[m] = dm

    state[conv_id] = {
        "turn": turn_num,
        "in_tok": in_tok,
        "cr_tok": cr_tok,
        "out_tok": out_tok,
        "steps": steps,
        "by_model": by_model,
    }
    # Keep state bounded to last 50 conversations. Retry-persistence keys are
    # "_"-prefixed and exempt — dropping them would re-send the whole backlog.
    conv_keys = [k for k in state if not k.startswith("_")]
    if len(conv_keys) > 50:
        for k in conv_keys[:-50]:
            state.pop(k, None)
    _save_state(state)

    trckr_status = _record_turn_trckr(conv_id, turn_num, deltas_by_model, d_in, d_out)
    table = _load_price_table()
    turn_cost = _cost_by_model(d_in, d_out, d_cr, deltas_by_model, table)
    sess_cost = _cost_by_model(in_tok, out_tok, cr_tok, by_model, table)
    daily = _today_daily_summary()

    msg = (
        f"📊 [NOUGEN-USAGE | TURN #{turn_num}] "
        f"Δturn: ~{d_in:,} in / ~{d_out:,} out (~${turn_cost:.4f}) · "
        f"Session: ~{in_tok:,} in / ~{out_tok:,} out (~${sess_cost:.4f}) · "
        f"Daily: {daily} · Trckr: {trckr_status}"
    )
    print(json.dumps({"injectSteps": [{"ephemeralMessage": msg}]}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        print(json.dumps({"injectSteps": []}))
        sys.exit(0)
