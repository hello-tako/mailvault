-- 0027 — Core Mail Engine v2: Binary R2 attachment staging, BIMI brand verification cache, ARC (RFC 8617), Homograph anti-spoofing, Inbound DSN correlation, and RFC 8058 One-Click Unsubscribe

CREATE TABLE IF NOT EXISTS staged_attachments (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  safe_filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  is_inline INTEGER NOT NULL DEFAULT 0,
  cid_token TEXT,
  claimed_message_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staged_attachments_exp_idx ON staged_attachments (expires_at ASC);

CREATE TABLE IF NOT EXISTS bimi_cache (
  domain TEXT PRIMARY KEY,
  logo_url TEXT,
  vmc_url TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

ALTER TABLE messages ADD COLUMN arc_status TEXT;
ALTER TABLE messages ADD COLUMN arc_sealer TEXT;
ALTER TABLE messages ADD COLUMN bimi_logo_url TEXT;
ALTER TABLE messages ADD COLUMN spoof_risk_json TEXT;
ALTER TABLE messages ADD COLUMN unsubscribed_at TEXT;
ALTER TABLE messages ADD COLUMN dsn_for_message_id TEXT;
CREATE INDEX IF NOT EXISTS messages_dsn_target_idx ON messages (dsn_for_message_id);
