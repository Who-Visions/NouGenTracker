-- Built vs burned. Burned is a session's spend (turns). Built is the receipts it left: merged PR
-- shas, deploy ids, shards captured, budgets closed, pushed commits. Re-sending a receipt is a no-op
-- (unique on owner + session + kind + ref), so hooks can post every turn without double counting.
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pr_merged', 'deploy', 'shard', 'budget_closed', 'commit', 'other')),
  ref TEXT NOT NULL,
  title TEXT,
  at TEXT NOT NULL,
  source TEXT,
  received_at TEXT NOT NULL,
  UNIQUE (owner, session_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS receipts_owner_at ON receipts (owner, at);
