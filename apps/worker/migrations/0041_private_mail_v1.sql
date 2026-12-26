-- 0041 — private authenticated inbox MVP. Addresses remain reserved as tombstones forever.
-- Content is parsed-only D1 data; raw EML and attachments are never persisted for this surface.

CREATE TABLE IF NOT EXISTS private_mailboxes (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  domain_id             TEXT REFERENCES domains(id) ON DELETE SET NULL,
  generation            TEXT NOT NULL UNIQUE,
  address               TEXT NOT NULL UNIQUE COLLATE NOCASE,
  idempotency_key_hash  TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  expires_at            TEXT NOT NULL,
  state                 TEXT NOT NULL DEFAULT 'ACTIVE'
                        CHECK (state IN ('ACTIVE', 'EXPIRED', 'REVOKED', 'PURGED')),
  UNIQUE (id, generation),
  CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS private_mailboxes_workspace_idempotency_idx
  ON private_mailboxes (workspace_id, idempotency_key_hash)
  WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS private_mailboxes_expiry_idx
  ON private_mailboxes (state, expires_at ASC);
CREATE INDEX IF NOT EXISTS private_mailboxes_workspace_active_idx
  ON private_mailboxes (workspace_id, state, expires_at DESC);

CREATE TABLE IF NOT EXISTS private_mail_staging (
  id           TEXT PRIMARY KEY,
  inbox_id     TEXT NOT NULL,
  generation   TEXT NOT NULL,
  dedupe_key   TEXT NOT NULL,
  sender       TEXT,
  subject      TEXT,
  preview      TEXT NOT NULL DEFAULT '',
  body_text    TEXT,
  body_html    TEXT,
  received_at  TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'STAGED' CHECK (state IN ('STAGED', 'COMMITTED', 'EXPIRED')),
  created_at   TEXT NOT NULL,
  UNIQUE (inbox_id, dedupe_key),
  FOREIGN KEY (inbox_id, generation) REFERENCES private_mailboxes(id, generation) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS private_mail_staging_inbox_idx
  ON private_mail_staging (inbox_id, state, received_at DESC);

CREATE TABLE IF NOT EXISTS private_mail_messages (
  id           TEXT PRIMARY KEY,
  inbox_id     TEXT NOT NULL,
  generation   TEXT NOT NULL,
  dedupe_key   TEXT NOT NULL,
  sender       TEXT,
  subject      TEXT,
  preview      TEXT NOT NULL DEFAULT '',
  body_text    TEXT,
  body_html    TEXT,
  received_at  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  UNIQUE (inbox_id, dedupe_key),
  FOREIGN KEY (inbox_id, generation) REFERENCES private_mailboxes(id, generation) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS private_mail_messages_inbox_idx
  ON private_mail_messages (inbox_id, received_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS private_mail_purge_jobs (
  id                   TEXT PRIMARY KEY,
  inbox_id             TEXT NOT NULL UNIQUE REFERENCES private_mailboxes(id) ON DELETE RESTRICT,
  reason               TEXT NOT NULL CHECK (reason IN ('EXPIRED', 'REVOKED')),
  state                TEXT NOT NULL DEFAULT 'PENDING'
                       CHECK (state IN ('PENDING', 'PROCESSING', 'RETRY', 'DONE')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  requested_at         TEXT NOT NULL,
  started_at           TEXT,
  completed_at         TEXT,
  content_rows_removed INTEGER NOT NULL DEFAULT 0,
  error_code           TEXT,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS private_mail_purge_jobs_due_idx
  ON private_mail_purge_jobs (state, requested_at ASC);

-- A generated address is a permanent tombstone and cannot be reassigned to a durable alias.
CREATE TRIGGER IF NOT EXISTS private_mail_address_reserved_for_alias_insert
BEFORE INSERT ON aliases
WHEN EXISTS (SELECT 1 FROM private_mailboxes WHERE lower(address) = lower(NEW.address))
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_ADDRESS_RESERVED');
END;

CREATE TRIGGER IF NOT EXISTS private_mail_address_reserved_for_alias_update
BEFORE UPDATE OF address ON aliases
WHEN EXISTS (SELECT 1 FROM private_mailboxes WHERE lower(address) = lower(NEW.address))
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_ADDRESS_RESERVED');
END;

CREATE TRIGGER IF NOT EXISTS private_mail_address_reserved_against_alias_insert
BEFORE INSERT ON private_mailboxes
WHEN EXISTS (SELECT 1 FROM aliases WHERE lower(address) = lower(NEW.address))
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_ADDRESS_RESERVED');
END;

CREATE TRIGGER IF NOT EXISTS private_mailbox_workspace_required
BEFORE INSERT ON private_mailboxes
WHEN NEW.workspace_id IS NULL OR NEW.domain_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_WORKSPACE_AND_DOMAIN_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS private_mailbox_fixed_ttl
BEFORE INSERT ON private_mailboxes
WHEN ABS((julianday(NEW.expires_at) - julianday(NEW.created_at)) * 86400000.0 - 600000.0) > 2.0
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_TTL_MUST_BE_600_SECONDS');
END;

CREATE TRIGGER IF NOT EXISTS private_mail_staging_active_expiry_gate
BEFORE INSERT ON private_mail_staging
WHEN NOT EXISTS (
  SELECT 1 FROM private_mailboxes b
   WHERE b.id = NEW.inbox_id AND b.generation = NEW.generation
     AND b.state = 'ACTIVE'
     AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_INBOX_EXPIRED');
END;

CREATE TRIGGER IF NOT EXISTS private_mail_message_active_expiry_gate
BEFORE INSERT ON private_mail_messages
WHEN NOT EXISTS (
  SELECT 1 FROM private_mailboxes b
   WHERE b.id = NEW.inbox_id AND b.generation = NEW.generation
     AND b.state = 'ACTIVE'
     AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAIL_INBOX_EXPIRED');
END;

CREATE TRIGGER IF NOT EXISTS private_mailbox_identity_immutable
BEFORE UPDATE OF address, generation, idempotency_key_hash, created_at, expires_at ON private_mailboxes
WHEN NEW.address <> OLD.address
  OR NEW.generation <> OLD.generation
  OR NEW.idempotency_key_hash <> OLD.idempotency_key_hash
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAILBOX_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS private_mailbox_state_transition_guard
BEFORE UPDATE OF state ON private_mailboxes
WHEN NEW.state <> OLD.state AND NOT (
  (OLD.state = 'ACTIVE' AND NEW.state IN ('EXPIRED', 'REVOKED'))
  OR (OLD.state IN ('EXPIRED', 'REVOKED') AND NEW.state = 'PURGED')
)
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_MAILBOX_INVALID_STATE_TRANSITION');
END;
