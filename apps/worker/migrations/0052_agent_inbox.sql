-- 0052 — Agent & QA inbox with identity ("Hộp thư cho AI agent & kiểm thử").
--
-- Scoped API keys that open a chosen set of aliases (never more), CI namespaces on
-- plus-addresses that expire on their own, signed webhooks with retries, an approval queue so
-- an agent can only *ask* to send, and a per-message safety verdict for prompt injection.
--
-- Numbered 0052 on purpose: sibling branches claim 0041 and 0051. Wrangler applies any
-- migration missing from the ledger in filename order, so the gap is harmless.
--
-- Additive only: new tables, no change to an existing column.

-- One row per API key. The key itself is never stored: token_hash = SHA-256 of the full
-- 256-bit random token (mv_agent_…), which is shown once at creation. Revoking keeps the row.
-- scopes: comma list from a fixed vocabulary — read, wait, send (send = request approval only),
-- namespaces (create CI subaddresses).
CREATE TABLE IF NOT EXISTS agent_keys (
  id                 TEXT PRIMARY KEY,
  label              TEXT NOT NULL,
  token_hash         TEXT NOT NULL UNIQUE,
  token_hint         TEXT NOT NULL,
  scopes             TEXT NOT NULL DEFAULT 'read,wait',
  rate_limit_per_min INTEGER NOT NULL DEFAULT 120,
  daily_send_limit   INTEGER NOT NULL DEFAULT 20,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  expires_at         TEXT,
  last_used_at       TEXT,
  last_used_ip       TEXT,
  revoked_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_keys_active ON agent_keys (revoked_at, created_at);

-- Which aliases a key may touch. Every agent query joins through this table, so an alias
-- that is not listed here does not exist as far as the key is concerned.
CREATE TABLE IF NOT EXISTS agent_key_aliases (
  key_id   TEXT NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  alias_id TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  PRIMARY KEY (key_id, alias_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_key_aliases_alias ON agent_key_aliases (alias_id);

-- CI namespaces: base+tag@domain, accepted by the inbound handler only while active.
-- Mail lands on the base alias; envelope_to keeps the full address, which is the filter.
CREATE TABLE IF NOT EXISTS agent_namespaces (
  id          TEXT PRIMARY KEY,
  key_id      TEXT REFERENCES agent_keys(id) ON DELETE SET NULL,
  alias_id    TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  tag         TEXT NOT NULL,
  address     TEXT NOT NULL UNIQUE,
  label       TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  expired_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_namespaces_expiry ON agent_namespaces (expired_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_namespaces_key ON agent_namespaces (key_id, expired_at);

-- Outbound webhooks. secret_enc is the signing secret sealed with ENCRYPTION_MASTER_KEY
-- (AES-GCM, see saas/crypto); the plaintext is shown once. alias_ids_json: [] = every alias.
CREATE TABLE IF NOT EXISTS agent_webhooks (
  id              TEXT PRIMARY KEY,
  label           TEXT NOT NULL,
  url             TEXT NOT NULL,
  secret_enc      TEXT NOT NULL,
  secret_hint     TEXT NOT NULL,
  events          TEXT NOT NULL DEFAULT 'message.received',
  alias_ids_json  TEXT NOT NULL DEFAULT '[]',
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  disabled_at     TEXT,
  last_ok_at      TEXT,
  last_error      TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);

-- One row per (webhook, event). Retried with exponential backoff by the cron; the payload is
-- metadata only (never a body), so keeping it until delivered leaks nothing new.
CREATE TABLE IF NOT EXISTS agent_webhook_deliveries (
  id               TEXT PRIMARY KEY,
  webhook_id       TEXT NOT NULL REFERENCES agent_webhooks(id) ON DELETE CASCADE,
  event            TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'PENDING',
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT NOT NULL,
  last_status_code INTEGER,
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  delivered_at     TEXT,
  dedupe_key       TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_agent_webhook_deliveries_due
  ON agent_webhook_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_agent_webhook_deliveries_hook
  ON agent_webhook_deliveries (webhook_id, created_at);

-- Send requests. An agent can only ask; a person approves in the web app, and only then is
-- the message handed to the normal send path. status: PENDING | APPROVED | SENT | FAILED |
-- REJECTED | EXPIRED | CANCELLED.
CREATE TABLE IF NOT EXISTS agent_send_requests (
  id            TEXT PRIMARY KEY,
  key_id        TEXT REFERENCES agent_keys(id) ON DELETE SET NULL,
  key_label     TEXT,
  alias_id      TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  from_address  TEXT NOT NULL,
  to_json       TEXT NOT NULL,
  cc_json       TEXT NOT NULL DEFAULT '[]',
  subject       TEXT NOT NULL,
  text_body     TEXT NOT NULL,
  reply_to_message_id TEXT,
  reason        TEXT,
  status        TEXT NOT NULL DEFAULT 'PENDING',
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  decided_at    TEXT,
  decided_by    TEXT,
  outbound_message_id TEXT,
  error_code    TEXT,
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_send_requests_status ON agent_send_requests (status, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_send_requests_key ON agent_send_requests (key_id, created_at);

-- Prompt-injection verdict per message, computed once from the stored body. risk: none | low |
-- high; quarantined = 1 means agents get only safe_text, marked untrusted.
CREATE TABLE IF NOT EXISTS agent_message_safety (
  message_id    TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  risk          TEXT NOT NULL,
  score         INTEGER NOT NULL DEFAULT 0,
  quarantined   INTEGER NOT NULL DEFAULT 0,
  hidden_chars  INTEGER NOT NULL DEFAULT 0,
  reasons_json  TEXT NOT NULL DEFAULT '[]',
  computed_at   TEXT NOT NULL,
  released_at   TEXT,
  released_by   TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_message_safety_q ON agent_message_safety (quarantined, computed_at);
