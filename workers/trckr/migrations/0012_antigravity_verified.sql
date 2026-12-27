-- Antigravity's token counts are real, so its rows count as verified, not as an estimate (see
-- isAntigravity in src/accounting.js). No tokens or costs change. An estimate's cost range goes with it.
UPDATE turns SET accounting = 'verified', cost_low_nano = NULL, cost_high_nano = NULL
 WHERE accounting = 'estimated'
   AND (client = 'antigravity' OR lane IN ('antigravity', 'agy') OR lane LIKE '%-antigravity' OR lane LIKE '%-agy' OR request_id LIKE 'agy-%'
        OR (client = 'dailies-backfill-est' AND model NOT LIKE '%muse%'));
