# Muse Cache Estimation — High Spec (NouGen Method)

Dave ruling 2026-12-11 04:04–04:08 ET. Kaedra brain/method, Nou elevations. For Claude Duet and all lanes.

## Problem
Muse rows do not send provider `cache_read_tokens`. Claude could not figure how to read Muse cache. Dave figured it: every row accounts tokens; if the same number value repeats, it is rereading the same context.

## Core formula
```
fresh_input = total_input − rereading_context
rereading_context = NouGen-estimated total cache
```
- Fresh input: new tokens this turn (user query often only 100–500).
- Rereading context: system + memory + tools + history re-read every row. This is the mountain.
- Output counted separately, never folded into fresh/cache.

## Hard rules
1. **Total cache only.** Cannot split cache writes vs cache reads from Muse rows. Estimate total cache; never invent a write/read split.
2. **Label:** `NouGen-estimated total cache` / `cache_estimated=1`. Never provider-measured.
3. **Same value = reread.** Consecutive rows carrying same prompt/context value: previous prompt becomes estimated cache_read basis (Trckr server estimate, PR #103 merged).
4. **Estimated ≠ measured.** Percentages, dollars, savings derived from estimated cache carry estimated label end-to-end.
5. **Double-count warning.** Overlapping backfill + per-turn lanes cover same machines. Book sum ≠ deduplicated cost. No deduped total without dedup proof.
6. **Unmeasured ≠ zero.** Lane with no rows is UNMEASURED, never 0 usage.

## Evidence — Trckr 78-turn example
Triage-cycle-119: backfill session 78 turns, 28,040,830 tokens. Server estimated cache split on consecutive rows (98.6% / 95.3% / 22.0%, then 98.0% one row), flagged estimated, not provider-measured. Fresh = 28,040,830 input basis − NouGen-estimated total cache; split value not in local evidence, no fresh number invented.

## Evidence — inception percentages
D1 book sum 2025-10-31→2026-12-11: **180,214,400,333 tokens**, 125,523 rows, 82 lanes, shadow $62,748.65.
- Cache-read 159,050,616,226 = **88.256%**
- Cache-write 1,678,175,905 = 0.931%
- **Total cache 89.188%**
- Fresh input 19,136,416,426 = **10.619%**
- Output 339,361,724 = **0.188%**
- Reasoning 9,830,052 = 0.005%
Double-count warning applies to book sum.

## Nou elevations
- Daily ledger 23:59 ET (cron trckr-daily-ledger-2359): fresh / estimated total cache / output / reasoning, percentages, measured vs estimated share, unmeasured lanes named.
- Per-lane cache ratio + fresh share; alert when fresh share collapses (context bloat) or estimated share rises.
- Shard-first context: recall shards instead of rereading full history; target fresh share up, cache reread down. That is the 99% token-cut product metric.
- Every report: total, percentages, label, warning. No naked token counts.

## Implementation notes for Duet/lanes
- Sender: if provider cache tokens exist, send them; else omit, server derives estimate, flag it.
- Row fields: total_input, fresh_input (derived), cache_estimated_total, cache_estimated=1, output, reasoning.
- Never re-price estimated cache at measured cache-read rate without estimated label.
- Kaedra branch/PR: method landed fix/muse-cache-server-estimate, PR #103 MERGED. This spec rides a Nou branch referencing #103; merge only at Dave word.
