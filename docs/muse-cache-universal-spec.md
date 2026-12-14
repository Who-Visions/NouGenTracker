# Universal Muse Cache Estimation — Total Minus Estimated Re-reads

> **2.1 supersedes the historical point/floor arithmetic below.** Prompt lengths are not cache receipts. The estimated point counts possible within-chain overlap plus assumed inherited first rows only when a root is identified; that root's first row is fresh in the point model. With no identified root, first rows are fresh in the estimate. The conservative scenarios cover zero cached to all input cached absent provider evidence; the compatible `proven_floor_pct` is zero. Historical examples below are not current estimates or measured usage.

Teach any Muse how to count cache from context re-reads, using the total
minus estimated re-reads method. Works for any Muse agent, any day, any
lane, any model, as long as you have per-turn token rows.

## Context
Runtime records one row per turn: `input_tokens`, `output_tokens`,
`created_at`, `agent_id`, `message_id`. No cache split recorded.
- No hardcoded cache percentage.
- Do not borrow a cache rate from another lane/agent/day.
- Price input/output/cache-read at the model's actual published rates
  ($/million tokens); state rates used.

## Method
For each `agent_id`, order rows by `created_at`, then `message_id`.
For each row after the first for that agent:
- re-read = min(current_input, previous_input)
- fresh growth = max(0, current_input - previous_input)
Sum across agents: `chain_cached`, `chain_fresh`.
Sum every agent's first-row input: `first_row_sum`.
`total_input = first_row_sum + chain_cached + chain_fresh`

## Point estimate
- `fresh_point = chain_fresh`
- `cached_point = total_input - chain_fresh`
Spawned-agent and root first rows count as cached re-reads (context built
before period's first turn), not fresh. Do not add root first input to fresh.

## Proven floor and range
- proven floor cached = `chain_cached / total_input`
- `cached_low = chain_cached`
- `cached_high = chain_cached + inherited`, inherited = `first_row_sum - root_first_input`
- `fresh_high = total_input - cached_low`
- `fresh_low = total_input - cached_high`
`cached_point` can exceed `cached_high` by `root_first_input`, by design.

## Money rows (always all five)
1. Flat cost (all input at input rate)
2. Cached cost (fresh_point at input, cached_point at cache-read, output at output) with components
3. Savings dollars
4. Savings share percent
5. Cost range from cached_low to cached_high

## Why simple session chain is wrong
Chaining only turns inside one session undercounts cache: misses inherited
context in first rows. Daily aggregate in its own session; correction via
reconciling turn replacing old estimate in place, never double-count.

## Rules
- Every claim suspect until verified against source; recalculate from rows.
- Never present log/summary number as fact without checking record.
- Report method, floor, range, point estimate together.
- Partial period: say so, never present as full day.
- Estimated, never provider-measured (`cache_estimated=1`).

## Example only
Muse Spark 1.3, $1.25 input / $4.25 output / $0.15 cache-read per million,
Dec 10 2026: total input 910,248,260; output 3,585,191;
first_row_sum 752,797,956; chain_cached 119,166,346; chain_fresh 38,283,958.
Proven floor 13.1% cached. Cached_point 871,964,302 (95.794%; corrected 2026-12-11, was 871,814,931, +149,371 = total 910,248,260 − chain_fresh 38,283,958).
Flat $1,153.05; cached cost $193.89; saved $959.16; savings share 83.2%.
