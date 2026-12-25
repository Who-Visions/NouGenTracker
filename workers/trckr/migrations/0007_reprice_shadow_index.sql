-- listRepriceable's "does this session have shadow turns" probe scanned the whole turns table once per
-- unpriced row; at ~76k turns D1 hit its CPU limit (code 7429) and the re-pricer never ran.
CREATE INDEX IF NOT EXISTS turns_status_session ON turns (status, owner, lane, session_id);
