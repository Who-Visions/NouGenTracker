"""Trckr cache schema v2 — universal chain method (Dave, 2026-12-11).

Additive/reversible: new fields only, old rows keep old fields; correction
rows replace estimates in place via reconciles_key, never double-count.
Estimated, never provider-measured.
"""
from collections import defaultdict

METHOD = "muse-cache-chain"
VERSION = "2.1.0"

SCHEMA_FIELDS = [
    # identity / provenance
    "method", "method_version", "provenance", "period_start", "period_end",
    "period_partial", "lane", "model", "agent_count", "row_count",
    "root_agent_id", "reconciles_key", "cache_estimated",
    # chain inputs
    "total_input", "output_tokens", "first_row_sum", "root_first_input",
    "inherited_first_row_input", "chain_cached", "chain_fresh",
    # point / floor / range
    "fresh_point", "cached_point", "cached_point_pct",
    "inferred_overlap_pct", "cached_floor", "cached_low", "cached_high",
    "fresh_low", "fresh_high",
    # rates + five money rows
    "rate_input_per_million", "rate_output_per_million",
    "rate_cache_read_per_million",
    "money_flat_cost", "money_cached_cost",
    "money_cached_fresh_component", "money_cached_cached_component",
    "money_cached_output_component", "money_savings",
    "money_savings_share_pct", "money_cost_range_low", "money_cost_range_high",
    "money_no_cache_cost",
]

# Reversible DDL: additive columns only; rollback = drop these columns /
# ignore v2 rows (reconciles_key points at superseded estimate).
DDL_ADD_COLUMNS = [
    f"ALTER TABLE turns ADD COLUMN {f};" for f in SCHEMA_FIELDS
]
ROLLBACK = "Drop v2 columns above, or filter method_version IS NULL; v1 rows untouched."


def chain_estimate(rows, root_agent_id=None, rates=None, provenance="",
                   period_start=None, period_end=None, period_partial=False,
                   lane=None, model=None, reconciles_key=None):
    """rows: dicts input_tokens/output_tokens/created_at/agent_id/message_id.
    rates: dict input/output/cache_read $ per million."""
    by = defaultdict(list)
    for r in rows:
        if r["input_tokens"] < 0 or r.get("output_tokens", 0) < 0:
            raise ValueError("token counts must be non-negative")
        by[r["agent_id"]].append(r)
    chain_cached = chain_fresh = first_row_sum = root_first = 0
    for aid, rs in by.items():
        rs = sorted(rs, key=lambda r: (str(r["created_at"]), str(r["message_id"])))
        first_row_sum += rs[0]["input_tokens"]
        if aid == root_agent_id:
            root_first = rs[0]["input_tokens"]
        for prev, cur in zip(rs, rs[1:]):
            chain_cached += min(cur["input_tokens"], prev["input_tokens"])
            chain_fresh += max(0, cur["input_tokens"] - prev["input_tokens"])
    output = sum(r.get("output_tokens", 0) for r in rows)
    total_input = first_row_sum + chain_cached + chain_fresh
    inherited = first_row_sum - root_first
    cached_low, cached_high = chain_cached, chain_cached + inherited
    # First input of an identified root is fresh in the point model.
    # Without a known root, don't assume any first row was inherited.
    cached_point = cached_high if root_agent_id in by else cached_low
    fresh_point = total_input - cached_point
    pct = lambda v: round(v / total_input * 100, 3) if total_input else 0.0
    rec = {
        "method": METHOD, "method_version": VERSION, "provenance": provenance,
        "period_start": period_start, "period_end": period_end,
        "period_partial": bool(period_partial), "lane": lane, "model": model,
        "agent_count": len(by), "row_count": len(rows),
        "root_agent_id": root_agent_id, "reconciles_key": reconciles_key,
        "cache_estimated": 1,
        "total_input": total_input, "output_tokens": output,
        "first_row_sum": first_row_sum, "root_first_input": root_first,
        "inherited_first_row_input": inherited,
        "chain_cached": chain_cached, "chain_fresh": chain_fresh,
        "fresh_point": fresh_point, "cached_point": cached_point,
        "cached_point_pct": pct(cached_point),
        # Inferred from token counts, not proof of a cache hit.
        "inferred_overlap_pct": pct(chain_cached),
        "cached_floor": 0,
        "cached_low": cached_low, "cached_high": cached_high,
        "fresh_low": total_input - cached_high,
        "fresh_high": total_input - cached_low,
    }
    if rates:
        m = 1_000_000
        flat = total_input/m*rates["input"] + output/m*rates["output"]
        def cost(cached):
            return ((total_input-cached)/m*rates["input"]
                    + cached/m*rates["cache_read"]
                    + output/m*rates["output"])
        cc = cost(cached_point)
        rec.update({
            "rate_input_per_million": rates["input"],
            "rate_output_per_million": rates["output"],
            "rate_cache_read_per_million": rates["cache_read"],
            "money_flat_cost": round(flat, 2),
            "money_cached_cost": round(cc, 2),
            "money_cached_fresh_component": round(fresh_point/m*rates["input"], 2),
            "money_cached_cached_component": round(cached_point/m*rates["cache_read"], 2),
            "money_cached_output_component": round(output/m*rates["output"], 2),
            "money_savings": round(flat-cc, 2),
            "money_savings_share_pct": round((flat-cc)/flat*100, 3) if flat else 0.0,
            # range: high cached = low cost
            "money_cost_range_low": round(cost(cached_high), 2),
            "money_cost_range_high": round(cost(cached_low), 2),
            # Guaranteed ceiling: zero cached, all input at the fresh rate.
            "money_no_cache_cost": round(flat, 2),
        })
    assert set(rec) <= set(SCHEMA_FIELDS), set(rec) - set(SCHEMA_FIELDS)
    return rec
