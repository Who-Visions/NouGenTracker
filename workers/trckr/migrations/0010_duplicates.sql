-- Why a row does not count in totals; NULL counts. Rows are marked, never deleted (src/dedupe.js):
--   copy:<lane>      the same request or session total is already counted under that lane
--   session:<lane>   as copy, but the counted one is in another session, so this session still spent it
--   live:<machine>   a backfilled daily whose machine, day and model the live turns already cover
--   daily:<machine>  live turns for a machine, day and model that a fuller daily covers
ALTER TABLE turns ADD COLUMN duplicate_of TEXT;
-- Lets the 5-minute pass find the days that changed without reading the whole table.
CREATE INDEX IF NOT EXISTS turns_received ON turns (received_at);
