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
