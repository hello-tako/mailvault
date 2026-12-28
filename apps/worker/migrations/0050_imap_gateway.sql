-- 0050 — IMAP/SMTP gateway ("Thêm vào Gmail/Outlook").
--
-- A stateless gateway on a VPS speaks IMAP and SMTP to mail apps and talks to this Worker
-- over the signed gateway API (/gw/v1/*). Everything a mail app needs to remember lives here,
-- so the VPS keeps nothing but a cache it can lose.
--
-- Numbered 0050 on purpose: other open branches already claim 0041 (screener, hardening) and
-- may take the next few. Wrangler applies any migration missing from the ledger in filename
-- order, so a gap is harmless and 0041–0049 can still land after this one.
--
-- Additive only: new tables, no change to an existing column.

-- Per-alias app passwords. The password itself is never stored: secret_hash is
-- HMAC-SHA256(pepper or "", salt || password), and the plaintext is shown once at creation.
-- Revoking sets revoked_at; a revoked row is kept for the audit trail.
CREATE TABLE IF NOT EXISTS gateway_app_passwords (
  id               TEXT PRIMARY KEY,
  alias_id         TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  label            TEXT NOT NULL,
  salt             TEXT NOT NULL,
  secret_hash      TEXT NOT NULL,
  -- Last four characters, so the owner can tell two passwords apart in Settings.
  hint             TEXT NOT NULL,
  -- Comma list from a fixed vocabulary: imap, smtp.
  scopes           TEXT NOT NULL DEFAULT 'imap,smtp',
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT,
  last_used_ip     TEXT,
  last_used_proto  TEXT,
  revoked_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_gateway_app_passwords_alias
  ON gateway_app_passwords (alias_id, revoked_at);

-- One row per (alias, mailbox) the gateway has ever shown. uidvalidity is fixed at creation
-- and never changes unless the row is deleted; uidnext only grows, so a UID is never reused.
-- mailbox_key: INBOX | Sent | Archive | Trash | Junk | label:<labels.id>
-- synced_seq: sync_log.seq at the last reconcile — an unchanged mailbox skips the work.
CREATE TABLE IF NOT EXISTS imap_mailboxes (
  alias_id     TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  mailbox_key  TEXT NOT NULL,
  uidvalidity  INTEGER NOT NULL,
  uidnext      INTEGER NOT NULL DEFAULT 1,
  synced_seq   INTEGER NOT NULL DEFAULT -1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (alias_id, mailbox_key)
);

-- Which message holds which UID in which mailbox. A message that leaves a mailbox loses its
-- row (the gateway reports EXPUNGE); if it comes back it gets a fresh, larger UID, as IMAP
-- requires. ON DELETE CASCADE keeps permanently deleted mail from leaving dangling UIDs.
CREATE TABLE IF NOT EXISTS imap_uids (
  alias_id     TEXT NOT NULL,
  mailbox_key  TEXT NOT NULL,
  uid          INTEGER NOT NULL,
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (alias_id, mailbox_key, uid),
  UNIQUE (alias_id, mailbox_key, message_id),
  FOREIGN KEY (alias_id, mailbox_key) REFERENCES imap_mailboxes (alias_id, mailbox_key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_imap_uids_message ON imap_uids (message_id);

-- IMAP-only flags MailVault itself has no column for (\Answered, $Forwarded, \Draft), kept
-- per message so every device sees the same reply arrow. \Seen and \Flagged are NOT here:
-- they are messages.is_read and messages.starred, shared with the web app.
CREATE TABLE IF NOT EXISTS imap_message_flags (
  message_id  TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  flags       INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
);

-- Sign-in attempts through the gateway: the audit trail Settings shows, and the counter the
-- brute-force lockout reads. Never holds a password, only who/where/when/outcome.
CREATE TABLE IF NOT EXISTS gateway_auth_events (
  id            TEXT PRIMARY KEY,
  at            TEXT NOT NULL,
  username      TEXT NOT NULL,
  alias_id      TEXT,
  password_id   TEXT,
  proto         TEXT NOT NULL CHECK (proto IN ('imap', 'smtp')),
  remote_ip     TEXT,
  outcome       TEXT NOT NULL CHECK (outcome IN ('ok', 'bad_password', 'unknown_user', 'locked', 'revoked', 'scope', 'inactive')),
  client        TEXT
);
CREATE INDEX IF NOT EXISTS idx_gateway_auth_events_at ON gateway_auth_events (at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_auth_events_user ON gateway_auth_events (username, at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_auth_events_ip ON gateway_auth_events (remote_ip, at DESC);

-- Replay guard for signed gateway requests that change something. Pruned by the hourly cron.
CREATE TABLE IF NOT EXISTS gateway_nonces (
  nonce       TEXT PRIMARY KEY,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_nonces_expiry ON gateway_nonces (expires_at);
