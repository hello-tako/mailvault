-- REVIEW.md H2/M3: rows that pending purges will write are reserved when the data is
-- created (purge_reserve); D1's own writes and waitlist inserts are metered too.
ALTER TABLE budget_day ADD COLUMN purge_reserve INTEGER;
ALTER TABLE budget_day ADD COLUMN d1_writes INTEGER;
ALTER TABLE budget_day ADD COLUMN waitlist INTEGER;
