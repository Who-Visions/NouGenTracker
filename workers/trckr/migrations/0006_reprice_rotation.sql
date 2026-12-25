-- When the re-pricer last tried a turn that is still unpriced. It takes the least recently tried
-- turns first, so turns that can never be priced cannot hold its batch forever and starve newer
-- turns whose price has since appeared.
ALTER TABLE turns ADD COLUMN reprice_tried_at TEXT;
CREATE INDEX IF NOT EXISTS turns_reprice ON turns (status, reprice_tried_at, at);
