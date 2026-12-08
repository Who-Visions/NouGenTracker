-- Accounting state per turn. verified: the provider reported the token counts. estimated: counted
-- locally (a hosted chat app that cannot see its own usage, Antigravity transcripts, the Chrome
-- extension). reconciled: an estimated row later matched to provider-reported usage, which replaced
-- its numbers in place so the turn is never counted twice.
ALTER TABLE turns ADD COLUMN accounting TEXT NOT NULL DEFAULT 'verified';
-- JSON list of the fields with no telemetry for this turn (e.g. ["reasoning","cache"]).
ALTER TABLE turns ADD COLUMN unknown_json TEXT;
-- An estimate's cost range, nano-USD. NULL on verified and reconciled rows.
ALTER TABLE turns ADD COLUMN cost_low_nano INTEGER;
ALTER TABLE turns ADD COLUMN cost_high_nano INTEGER;
-- NouGen receipt id ("ngr_..."), the handle a caller uses to reconcile an estimate later.
ALTER TABLE turns ADD COLUMN receipt_id TEXT;
-- The provider request id of the verified turn that reconciled this row.
ALTER TABLE turns ADD COLUMN reconciled_request_id TEXT;
-- The lane that verified turn arrived on: lane + request_id is the provider turn's identity.
ALTER TABLE turns ADD COLUMN reconciled_lane TEXT;

-- Backfill: rows the data already marks as locally counted are estimates. The Chrome extension
-- uploads as client "trckr-ext-est" with request ids "ext:..."; the Antigravity hook posts lane
-- "antigravity" with request ids "agy-...". Everything else was provider-reported.
UPDATE turns SET accounting = 'estimated'
 WHERE client LIKE '%-est' OR lane = 'antigravity' OR request_id LIKE 'agy-%' OR request_id LIKE 'ext:%';
UPDATE turns SET cost_low_nano = cost_nano, cost_high_nano = cost_nano WHERE accounting = 'estimated';
UPDATE turns SET receipt_id = 'ngr_' || substr(id, 1, 24) WHERE receipt_id IS NULL;

CREATE INDEX IF NOT EXISTS turns_owner_receipt ON turns (owner, receipt_id);
CREATE INDEX IF NOT EXISTS turns_owner_reconciled ON turns (owner, reconciled_lane, reconciled_request_id);
