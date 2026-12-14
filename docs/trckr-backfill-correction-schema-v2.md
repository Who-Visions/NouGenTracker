# Trckr Backfill Correction + Schema v2 — 2026-12-11 ~05:09 ET

> **2.1 supersedes the historical point/floor arithmetic below.** Prompt lengths are not cache receipts. The estimated point counts possible within-chain overlap plus assumed inherited first rows only when a root is identified; that root's first row is fresh in the point model. With no identified root, first rows are fresh in the estimate. The conservative scenarios cover zero cached to all input cached absent provider evidence; the compatible `proven_floor_pct` is zero. Historical examples below are not current estimates or measured usage.

Dave: correct your backfills and expand schema.

## Correction 1 — cached_point arithmetic (verified from rows' aggregates)
Dec 10 example: total_input 910,248,260 = first_row_sum 752,797,956 +
chain_cached 119,166,346 + chain_fresh 38,283,958 ✓.
cached_point = total − chain_fresh = **871,964,302 (95.794%)**, not
871,814,931. Diff **+149,371**. Proven floor 119,166,346/910,248,260 =
13.092%. Money at $1.25/$4.25/$0.15 per M: flat $1,153.05, cached $193.89,
saved $959.16, share 83.185% — unchanged at cent rounding.
Universal spec corrected in place.

## Correction 2 — backfill scope (inception)
Universal chain method applies ONLY where per-turn rows exist with no
provider cache split (Muse lanes). Provider-measured lanes (Claude Code
dailies/per-turn cache_read/cache_write) keep measured splits — applying
chain estimate on top would double-count cache. Therefore inception
headline stands as deduped canonical **129,817,950,307 tokens / $33,585.33**
(book 180,223,265,465, overlap removed 27.97%), with Muse-lane slices
re-estimated under v2 fields when their per-turn rows are pulled; no
inception-wide chain number is claimed without those rows. Residual gaps
unchanged: duet/kaedra overlap unprovable, Sep cache-read anomaly 70.79B,
today Muse unmeasured, root_first_input for Dec 10 example not in evidence
(so cached_high/fresh_low for that day not invented).

## Schema v2 (additive, reversible — no destructive migration)
Fields: method, method_version, provenance, period_start/end,
period_partial, lane, model, agent_count, row_count, root_agent_id,
reconciles_key, cache_estimated, total_input, output_tokens,
first_row_sum, root_first_input, inherited_first_row_input, chain_cached,
chain_fresh, fresh_point, cached_point, cached_point_pct, proven_floor_pct,
cached_low, cached_high, fresh_low, fresh_high, rate_input/output/
cache_read_per_million, money_flat_cost, money_cached_cost,
money_cached_{fresh,cached,output}_component, money_savings,
money_savings_share_pct, money_cost_range_low/high.
Migration: ADD COLUMN only; corrections are reconciling rows with
reconciles_key superseding prior estimate in place (never double-count);
rollback = drop v2 columns or filter method_version IS NULL; v1 untouched.
Implementation + tests: trckr_cache_schema_v2.py,
tests/test_trckr_cache_schema_v2.py — **3/3 OK** (chain/floor/range/point,
cached_point−cached_high=root_first, five money rows, Dec10 correction).

## PR status
Applied to PR #107 (nou/muse-cache-estimation-spec) 2026-12-11 at Dave's plain go-ahead. No merge.
