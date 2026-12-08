-- When the re-pricing cron last tried this turn and still found no price. Retries go oldest-tried
-- first, so a block of turns that can never be priced cannot starve the ones behind it.
ALTER TABLE turns ADD COLUMN reprice_checked_at TEXT;
