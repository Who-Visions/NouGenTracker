-- The cache split on a turn, estimated rather than measured. Some senders cannot read a
-- cache breakdown from their runtime at all (Muse: the runtime reports input/output per
-- turn but no cache column), so they compute the split from the re-read pattern instead:
-- the repeated prefix is the cache read, the growth since the previous turn is fresh input.
-- The rates stay real (live provider pages only); the flag labels the split, never the price.
-- A turn that reports a measured split leaves this 0.
ALTER TABLE turns ADD COLUMN cache_estimated INTEGER NOT NULL DEFAULT 0;
