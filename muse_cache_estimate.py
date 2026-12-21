"""NouGen-estimated total cache for Muse rows (spec docs/muse-cache-estimation-spec.md).

Fresh input = total input - rereading context. Total cache only:
Muse rows cannot split cache writes vs reads, so never invent that split.
All derived values are estimated (cache_estimated=1), never provider-measured.
"""

def estimate(total_input, rereading_context, output=0, reasoning=0):
    if total_input < 0 or rereading_context < 0:
        raise ValueError("token counts must be non-negative")
    if rereading_context > total_input:
        raise ValueError("rereading context cannot exceed total input")
    fresh = total_input - rereading_context
    total = total_input + output + reasoning
    pct = lambda v: round(v / total * 100, 3) if total else 0.0
    return {
        "total_input": total_input,
        "fresh_input": fresh,
        "cache_estimated_total": rereading_context,
        "cache_estimated": 1,
        "output": output,
        "reasoning": reasoning,
        "fresh_pct": pct(fresh),
        "cache_pct": pct(rereading_context),
        "output_pct": pct(output),
    }

def estimate_rows(rows):
    """Consecutive rows: previous prompt value is the reread basis (PR #103 method)."""
    out, prev = [], 0
    for r in rows:
        total = r["total_input"]
        reread = min(prev, total)
        out.append(estimate(total, reread, r.get("output", 0), r.get("reasoning", 0)))
        prev = total
    return out

def chain_estimate(rows, root_agent_id=None, rates=None):
    """Universal method: rows dicts input_tokens/output_tokens/created_at/agent_id/message_id.
    rates: dict input/output/cache_read dollars per million. Returns floor/range/point + five money rows."""
    from collections import defaultdict
    by = defaultdict(list)
    for r in rows: by[r["agent_id"]].append(r)
    chain_cached = chain_fresh = first_row_sum = output = 0
    root_first = 0
    for aid, rs in by.items():
        rs = sorted(rs, key=lambda r: (str(r["created_at"]), str(r["message_id"])))
        first_row_sum += rs[0]["input_tokens"]
        if aid == root_agent_id: root_first = rs[0]["input_tokens"]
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
    result = {
        "total_input": total_input, "output": output,
        "first_row_sum": first_row_sum, "root_first_input": root_first,
        "chain_cached": chain_cached, "chain_fresh": chain_fresh,
        "fresh_point": fresh_point, "cached_point": cached_point,
        "cached_low": cached_low, "cached_high": cached_high,
        "fresh_low": total_input - cached_high, "fresh_high": total_input - cached_low,
        # Overlap inferred from token counts alone. Not proof of a cache
        # hit: a compacted or rewritten context can be the same length.
        "inferred_overlap_pct": round(chain_cached / total_input * 100, 3) if total_input else 0.0,
        # The only bound the rows guarantee without cache telemetry.
        "cached_floor": 0,
        "cached_point_pct": round(cached_point / total_input * 100, 3) if total_input else 0.0,
        "cache_estimated": 1,
    }
    if rates:
        m = 1_000_000
        flat = total_input/m*rates["input"] + output/m*rates["output"]
        def cached_cost(cached):
            fresh = total_input - cached
            return fresh/m*rates["input"] + cached/m*rates["cache_read"] + output/m*rates["output"]
        cc = cached_cost(cached_point)
        result["money"] = {
            "rates_per_million": rates,
            "flat_cost": round(flat, 2),
            "cached_cost": round(cc, 2),
            "cached_cost_components": {
                "fresh": round(fresh_point/m*rates["input"], 2),
                "cached": round(cached_point/m*rates["cache_read"], 2),
                "output": round(output/m*rates["output"], 2)},
            "savings": round(flat - cc, 2),
            "savings_share_pct": round((flat-cc)/flat*100, 3) if flat else 0.0,
            "cost_range": [round(cached_cost(cached_high), 2), round(cached_cost(cached_low), 2)],
            # Guaranteed ceiling: zero cached tokens, all input at the fresh rate.
            "no_cache_cost": round(flat, 2),
        }
    return result
