-- REVIEW.md H2/M3: rows that pending purges will write are reserved when the data is
-- created (purge_reserve); D1's own writes and waitlist inserts are metered too.
ALTER TABLE budget_day ADD COLUMN purge_reserve INTEGER;
ALTER TABLE budget_day ADD COLUMN d1_writes INTEGER;
ALTER TABLE budget_day ADD COLUMN waitlist INTEGER;
-- REVIEW.md M6: purges whose alarm failed (e.g. DO rows-written quota exhausted) are parked
-- here by the DO and re-driven by the cron, so expired mail cannot outlive a lost alarm.
CREATE TABLE IF NOT EXISTS purge_retry (address TEXT PRIMARY KEY, due_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
