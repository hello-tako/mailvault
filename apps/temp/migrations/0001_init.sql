-- MailVault Temp control plane (DESIGN.md §9.2). Message content never lives in D1:
-- each inbox is its own SQLite Durable Object (TempInbox).
CREATE TABLE IF NOT EXISTS domains (
  domain TEXT PRIMARY KEY,
  pool TEXT NOT NULL DEFAULT 'public',
  status TEXT NOT NULL,             -- probing|active|cooldown|retired|blocked
  weight INTEGER NOT NULL DEFAULT 100,
  zone_id TEXT,
  added_at TEXT NOT NULL, activated_at TEXT, cooldown_at TEXT, retired_at TEXT,
  listed_at TEXT, listed_sources TEXT, last_dns_ok_at TEXT, last_probe_at TEXT, health REAL
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL); -- mode, mode_override, kill_switch, budget_snapshot
CREATE TABLE IF NOT EXISTS budget_day (
  day TEXT PRIMARY KEY, worker_req INTEGER, do_req INTEGER,
  rows_written INTEGER, rows_read INTEGER, gbs REAL, inboxes INTEGER, mails INTEGER,
  mode TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS waitlist (
  email TEXT PRIMARY KEY, lang TEXT, source TEXT, marketing INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, exported_at TEXT, confirmed_at TEXT
);
CREATE TABLE IF NOT EXISTS bans (subject TEXT PRIMARY KEY, kind TEXT NOT NULL, reason TEXT, until TEXT NOT NULL, strikes INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, address TEXT, reason TEXT, details TEXT, created_at TEXT NOT NULL, status TEXT DEFAULT 'open');
