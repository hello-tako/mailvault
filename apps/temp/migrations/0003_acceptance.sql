-- T2 Acceptance Map: aggregate counts only (no address, no content). One row per
-- (brand label, sender site, pool domain, UTC day); WITHOUT ROWID so an upsert writes one
-- row and no separate index entry. Kept 8 days by the cron.
CREATE TABLE IF NOT EXISTS acceptance (
  label TEXT NOT NULL,
  site TEXT NOT NULL,
  domain TEXT NOT NULL,
  day TEXT NOT NULL,
  inboxes INTEGER NOT NULL DEFAULT 0,
  mails INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (label, site, domain, day)
) WITHOUT ROWID;
