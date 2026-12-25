# Handoff: trckr backfill, 77 per-turn errors (2026-12-09)

## State
- Backfill of whoart-claude-code turns is posted: 56,447 records, 4 failed batches (4, 21, 38, 40) re-posted, 2,000 ok. Ledger since 2026-06-01: 158.3B tokens, 120,433 turns.
- First run: 54,370 ok, 77 err. Error reasons were not logged.
- Local data does not explain the errors: 0 records missing model or request_id, all token fields valid ints, all timestamps strings. Ingest in workers/trckr/src/worker.js only returns ok:false for a missing model/request_id or an exception in priceTurn/recordTurn. Suspected: server-side exceptions.

## Re-post result (full re-post, completed)
- Full re-post of 56,447 records in 113 batches: HTTP 200 on all 113. Per-turn results: 56,447 ok, 0 err.
- readouts/trckr_backfill_errors.jsonl is empty (0 lines).
- So the 77 per-turn errors from the first run did not reproduce. Cause is not identified: the first run's error text was never logged, and a re-run against the same ledger may return ok for already-stored turns. Not verified whether the 77 were transient worker exceptions or a state change in the ledger.
- Caveat: a 200 with ok:true does not prove the 77 turns now carry the same cost/status.

## Spot-check (2026-12-09, analysis/spotcheck_trckr_sample.py)
- Re-posted a random sample of 20 turns from readouts/trckr_backfill.jsonl (SEED=7). Result: 20 ok, 20 status "priced", 0 errors. Response reported recorded=20.
- Limit: the 77 failing turns were never logged, so this sample cannot confirm they are present. The worker has no public GET by request_id (only /v1/turns POST, /v1/prices, /v1/budget, and the OAuth MCP). A check of the 77 needs their request_ids, which the first run did not save.
- Limit: "recorded=20" does not show whether these turns were newly stored or already present; the idempotent response does not say which.

## Next
- To confirm the 77, re-run the backfill with per-item status logging (analysis/backfill_trckr_batch.py writes ok:false items to readouts/trckr_backfill_errors.jsonl), or query the ledger via the MCP (trckr_usage / trckr_session) for a specific session.
- The 85B gap is still unreconciled. blade1tb and phoebus transcripts are not on this machine. Needs a per-lane token breakdown.

## Scripts in this PR
- analysis/backfill_trckr_batch.py: batch poster (500 per request, dedupe on (lane, request_id), retries, per-item error log). Rebuilt from the documented behaviour after the original was not on disk; review before relying on it.
- analysis/spotcheck_trckr_sample.py: random-sample re-post and per-item report.

## Not in this PR
- readouts/*.jsonl (large backfill data; kept local).
- Nothing pushed from the earlier local commits; they are no longer present on local main.
