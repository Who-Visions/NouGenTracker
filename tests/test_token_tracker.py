"""Dependency-free tests for the pricing core + the audit rubric.

These import token_tracker.py as a module (its argparse is guarded behind
__name__ == '__main__', so importing does not consume argv) and exercise the
deterministic pricing logic — no reliance on any user's local logs.
"""
import importlib.util
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


tt = _load("token_tracker", "token_tracker.py")


def test_free_lanes_price_zero():
    assert tt.price_for("google/gemma-4-31b-it:free")[:3] == (0.0, 0.0, 0.0)
    assert tt.price_for("sol-ai:e4b")[:3] == (0.0, 0.0, 0.0)


def test_known_model_documented_price():
    inp, out, cache, src = tt.price_for("claude-opus-4-8")
    assert inp == 5.0 and out == 25.0 and cache == 0.5 and src == tt.DOC


def test_unknown_model_falls_back_to_estimate():
    assert tt.price_for("totally-made-up-model-9000")[3] == tt.EST


def test_estimated_suffix_is_stripped_before_lookup():
    # The catalog marks multimodal models "doc-text-only": still a documented rate.
    assert tt.price_for("gemini-3-flash-preview (estimated)")[3] in (tt.DOC, "doc-text-only")


def test_model_bill_prices_cache_read_cheaper_than_input():
    d = {
        "input_tokens": 1_000_000,
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 1_000_000,
        "output_tokens": 0,
        "reasoning_tokens": 0,
    }
    cost, _ = tt.model_bill("claude-opus-4-8", d)
    # 1M input @ $5/M + 1M cache-read @ $0.50/M = $5.50
    assert abs(cost - 5.50) < 1e-6


def test_reasoning_billed_at_output_rate():
    d = {
        "input_tokens": 0,
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 0,
        "output_tokens": 0,
        "reasoning_tokens": 1_000_000,
    }
    cost, _ = tt.model_bill("claude-opus-4-8", d)
    assert abs(cost - 25.0) < 1e-6  # output rate


def test_cold_boot_pricing_vs_realistic_and_absorbed():
    """Cold-boot prices all input-side tokens at base input rate (no cache discount)."""
    inp_rate, out_rate, _cr, _src = tt.price_for("claude-opus-4-8")
    d = {
        "input_tokens": 1_000_000,
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 1_000_000,
        "output_tokens": 100_000,
        "reasoning_tokens": 0,
    }
    realistic_cost, _ = tt.model_bill("claude-opus-4-8", d)
    # Realistic: 1M in ($5) + 1M cache ($0.5) + 0.1M out ($2.5) = $8.00
    assert abs(realistic_cost - 8.00) < 1e-6

    # Cold boot: (1M in + 1M cache) @ $5 in + 0.1M out ($2.5) = $12.50
    cold_cost = float(tt.calculate_cost(
        input_tokens=(1_000_000 + 1_000_000),
        output_tokens=100_000,
        inp_rate=inp_rate,
        out_rate=out_rate,
    ))
    assert abs(cold_cost - 12.50) < 1e-6
    assert cold_cost >= realistic_cost

    # Absorbed with paid = 2.50
    from decimal import Decimal
    paid_dec = Decimal("2.50")
    cold_dec = tt.round_to_cents(Decimal(str(cold_cost)))
    absorbed = float(cold_dec - paid_dec)
    assert abs(absorbed - 10.00) < 1e-6


def test_audit_rubric_is_ten_points_and_runs():
    ad = _load("audit_daemon", "audit_daemon.py")
    rep = ad.audit()
    assert rep["max"] == 10
    assert 0 <= rep["score"] <= 10
    assert all("check" in r and "pass" in r for r in rep["results"])



def test_antigravity_rpc_asks_about_archived_cascades_and_survives_one_failure(tmp_path, monkeypatch):
    """Cascades with a transcript on disk are asked over RPC too (not only the loaded ones); a cascade
    the server answers is counted exact and skipped by the characters/4 fallback; one that errors falls
    back to the transcript estimate without stopping the rest."""
    import io
    from datetime import datetime as _dt
    brain = tmp_path / "brain"
    when = "2026-12-01T12:00:00Z"
    for conv in ("archived-ok", "archived-err"):
        d = brain / conv / "a" / "b"
        d.mkdir(parents=True)
        (d / "transcript.jsonl").write_text(json.dumps({"source": "MODEL", "type": "PLANNER_RESPONSE", "content": "x" * 400, "timestamp": when}) + "\n")
    monkeypatch.setattr(tt, "ANTIGRAVITY_BRAIN_DIRS", [str(brain)])
    monkeypatch.setattr(tt, "locate_antigravity_rpc", lambda: [(1, "t")])
    monkeypatch.setattr(tt, "CUTOFF", _dt(2026, 11, 1).astimezone())
    monkeypatch.setattr(tt, "LIMIT_UPPER", _dt(2026, 12, 31).astimezone())

    class R(io.BytesIO):
        def __enter__(self): return self
        def __exit__(self, *a): return False

    asked = []
    def fake(req, context=None, timeout=None):
        body = json.loads(req.data.decode())
        if req.full_url.endswith("GetAllCascadeTrajectories"):
            return R(json.dumps({"trajectorySummaries": {}}).encode())
        asked.append(body["cascadeId"])
        if body["cascadeId"] == "archived-err":
            raise OSError("boom")
        usage = {"inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 100}
        return R(json.dumps({"generatorMetadata": [{"chatModel": {"model": "gemini-3-flash-preview", "usage": usage, "chatStartMetadata": {"createdAt": when}}}]}).encode())
    monkeypatch.setattr(tt.urllib.request, "urlopen", fake)

    by_day, by_model, totals, *_rest = tt.parse_antigravity()
    assert sorted(asked) == ["archived-err", "archived-ok"]
    exact = [k for k in by_model if "(estimated)" not in k]
    est = [k for k in by_model if "(estimated)" in k]
    assert exact and by_model[exact[0]]["cache_read_input_tokens"] == 100
    assert est, "the cascade the RPC could not answer still falls back to the transcript estimate"
