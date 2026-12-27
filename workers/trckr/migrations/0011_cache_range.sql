-- Both ends of an unmeasured cache read. Meta reports a Muse turn's input with no cache breakdown, so
-- a sender works out two figures and must send both (src/cacheRange.js):
--   low   only what a chain of turns proves was read again
--   high  low plus the context an agent inherited before its first turn
-- cache_read_tokens and cost_nano hold the high end; the columns below hold the low end's money, so a
-- reader picks either one without re-pricing. NULL: the row has one cache figure, not a range.
ALTER TABLE turns ADD COLUMN cache_read_low_tokens INTEGER;
ALTER TABLE turns ADD COLUMN cache_read_high_tokens INTEGER;
ALTER TABLE turns ADD COLUMN cost_cache_low_nano INTEGER;
ALTER TABLE turns ADD COLUMN savings_cache_low_nano INTEGER;
