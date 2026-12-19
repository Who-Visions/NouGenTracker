"""Trckr cache schema v2 — universal chain method (Dave, 2026-12-11).

Additive/reversible: new fields only, old rows keep old fields; correction
rows replace estimates in place via reconciles_key, never double-count.
Estimated, never provider-measured.
"""
from muse_cache_estimate import chain_estimate as _base_chain_estimate

METHOD = "muse-cache-chain"
VERSION = "2.0.0"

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
    agents = set()
    for r in rows:
        if r["input_tokens"] < 0 or r.get("output_tokens", 0) < 0:
            raise ValueError("token counts must be non-negative")
        agents.add(r["agent_id"])
    base = _base_chain_estimate(rows, root_agent_id=root_agent_id, rates=rates)
    rec = {
        "method": METHOD, "method_version": VERSION, "provenance": provenance,
        "period_start": period_start, "period_end": period_end,
        "period_partial": bool(period_partial), "lane": lane, "model": model,
        "agent_count": len(agents), "row_count": len(rows),
        "root_agent_id": root_agent_id, "reconciles_key": reconciles_key,
        "cache_estimated": base["cache_estimated"],
        "total_input": base["total_input"], "output_tokens": base["output"],
        "first_row_sum": base["first_row_sum"],
        "root_first_input": base["root_first_input"],
        "inherited_first_row_input": base["first_row_sum"] - base["root_first_input"],
        "chain_cached": base["chain_cached"], "chain_fresh": base["chain_fresh"],
        "fresh_point": base["fresh_point"], "cached_point": base["cached_point"],
        "cached_point_pct": base["cached_point_pct"],
        # Inferred from token counts, not proof of a cache hit.
        "inferred_overlap_pct": base["inferred_overlap_pct"],
        "cached_floor": base["cached_floor"],
        "cached_low": base["cached_low"], "cached_high": base["cached_high"],
        "fresh_low": base["fresh_low"],
        "fresh_high": base["fresh_high"],
    }
    if rates:
        money = base["money"]
        comp = money["cached_cost_components"]
        rec.update({
            "rate_input_per_million": rates["input"],
            "rate_output_per_million": rates["output"],
            "rate_cache_read_per_million": rates["cache_read"],
            "money_flat_cost": money["flat_cost"],
            "money_cached_cost": money["cached_cost"],
            "money_cached_fresh_component": comp["fresh"],
            "money_cached_cached_component": comp["cached"],
            "money_cached_output_component": comp["output"],
            "money_savings": money["savings"],
            "money_savings_share_pct": money["savings_share_pct"],
            # range: high cached = low cost
            "money_cost_range_low": money["cost_range"][0],
            "money_cost_range_high": money["cost_range"][1],
            # Guaranteed ceiling: zero cached, all input at the fresh rate.
            "money_no_cache_cost": money["no_cache_cost"],
        })
    assert set(rec) <= set(SCHEMA_FIELDS), set(rec) - set(SCHEMA_FIELDS)
    return rec
