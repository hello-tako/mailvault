-- 0037: MailVault v5 — Workspace CASCADE foreign keys on 0030–0032 tables & index cleanup
-- None of the 5 rebuilt tables are referenced as a parent by any other table, so each can be
-- rebuilt cleanly inside D1's migration transaction while dropping any pre-existing orphan rows.

-- 1. fleet_nodes: add REFERENCES workspaces(id) ON DELETE CASCADE
CREATE TABLE IF NOT EXISTS fleet_nodes_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  cf_account_id TEXT NOT NULL,
  worker_name TEXT NOT NULL DEFAULT 'mail-vault',
  custom_domain TEXT,
  current_version TEXT,
  target_version TEXT,
  rollout_status TEXT NOT NULL DEFAULT 'IDLE' CHECK (rollout_status IN ('IDLE', 'DEPLOYING', 'HEALTHY', 'FAILED')),
  last_deployed_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO fleet_nodes_v2 (
  id, workspace_id, cf_account_id, worker_name, custom_domain, current_version,
  target_version, rollout_status, last_deployed_at, last_error, created_at, updated_at
)
SELECT
  id, workspace_id, cf_account_id, worker_name, custom_domain, current_version,
  target_version, rollout_status, last_deployed_at, last_error, created_at, updated_at
FROM fleet_nodes
WHERE workspace_id IN (SELECT id FROM workspaces);

DROP TABLE fleet_nodes;
ALTER TABLE fleet_nodes_v2 RENAME TO fleet_nodes;

CREATE INDEX IF NOT EXISTS idx_fleet_nodes_status
  ON fleet_nodes (rollout_status, updated_at DESC);

-- 2. workspace_subscriptions: preserve all 15 columns (incl. 0036 additions) and add workspace FK
CREATE TABLE IF NOT EXISTS workspace_subscriptions_v3 (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  provider TEXT NOT NULL DEFAULT 'manual' CHECK (provider IN ('manual', 'dodo', 'stripe', 'polar', 'sepay')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELLED')),
  external_customer_id TEXT,
  external_subscription_id TEXT,
  current_period_end TEXT,
  seats_limit INTEGER NOT NULL DEFAULT 1,
  domains_limit INTEGER NOT NULL DEFAULT 1,
  sends_per_day_limit INTEGER NOT NULL DEFAULT 50,
  updated_at TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  grace_until TEXT,
  aliases_limit INTEGER NOT NULL DEFAULT 5,
  ai_requests_per_day INTEGER NOT NULL DEFAULT 10
);

INSERT INTO workspace_subscriptions_v3 (
  workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
  current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at,
  cancel_at_period_end, grace_until, aliases_limit, ai_requests_per_day
)
SELECT
  workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
  current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at,
  cancel_at_period_end, grace_until, aliases_limit, ai_requests_per_day
FROM workspace_subscriptions
WHERE workspace_id IN (SELECT id FROM workspaces);

DROP TABLE workspace_subscriptions;
ALTER TABLE workspace_subscriptions_v3 RENAME TO workspace_subscriptions;

CREATE INDEX IF NOT EXISTS idx_workspace_subscriptions_ext_sub
  ON workspace_subscriptions (external_subscription_id)
  WHERE external_subscription_id IS NOT NULL;

-- 3. mailbox_shards: add REFERENCES workspaces(id) ON DELETE CASCADE
CREATE TABLE IF NOT EXISTS mailbox_shards_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  shard_name TEXT NOT NULL UNIQUE,
  engine TEXT NOT NULL DEFAULT 'D1' CHECK (engine IN ('D1', 'DO_SQLITE')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'MIGRATING', 'READY')),
  message_count INTEGER NOT NULL DEFAULT 0,
  bytes_estimated INTEGER NOT NULL DEFAULT 0,
  last_synced_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

INSERT INTO mailbox_shards_v2 (
  id, workspace_id, owner_email, shard_name, engine, status,
  message_count, bytes_estimated, last_synced_seq, updated_at
)
SELECT
  id, workspace_id, owner_email, shard_name, engine, status,
  message_count, bytes_estimated, last_synced_seq, updated_at
FROM mailbox_shards
WHERE workspace_id IN (SELECT id FROM workspaces);

DROP TABLE mailbox_shards;
ALTER TABLE mailbox_shards_v2 RENAME TO mailbox_shards;

CREATE INDEX IF NOT EXISTS idx_mailbox_shards_ws
  ON mailbox_shards (workspace_id, owner_email);

-- 4. jmap_tokens: add REFERENCES workspaces(id) ON DELETE CASCADE
-- (idx_jmap_tokens_hash was intentionally dropped in 0036; token_hash is already UNIQUE.)
CREATE TABLE IF NOT EXISTS jmap_tokens_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'mail:read,mail:write,mail:send',
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO jmap_tokens_v2 (
  id, workspace_id, owner_email, label, token_hash, token_hint,
  scopes, last_used_at, revoked_at, created_at
)
SELECT
  id, workspace_id, owner_email, label, token_hash, token_hint,
  scopes, last_used_at, revoked_at, created_at
FROM jmap_tokens
WHERE workspace_id IN (SELECT id FROM workspaces);

DROP TABLE jmap_tokens;
ALTER TABLE jmap_tokens_v2 RENAME TO jmap_tokens;

CREATE INDEX IF NOT EXISTS idx_jmap_tokens_ws
  ON jmap_tokens (workspace_id, revoked_at);

-- 5. pgp_keys: add REFERENCES workspaces(id) ON DELETE CASCADE
CREATE TABLE IF NOT EXISTS pgp_keys_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'Primary E2E Key',
  fingerprint TEXT NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'RSA-OAEP-2048/AES-256-GCM',
  armored_public_key TEXT NOT NULL,
  encrypted_private_key TEXT,
  is_primary INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO pgp_keys_v2 (
  id, workspace_id, owner_email, label, fingerprint, algorithm,
  armored_public_key, encrypted_private_key, is_primary, created_at, updated_at
)
SELECT
  id, workspace_id, owner_email, label, fingerprint, algorithm,
  armored_public_key, encrypted_private_key, is_primary, created_at, updated_at
FROM pgp_keys
WHERE workspace_id IN (SELECT id FROM workspaces);

DROP TABLE pgp_keys;
ALTER TABLE pgp_keys_v2 RENAME TO pgp_keys;

CREATE INDEX IF NOT EXISTS idx_pgp_keys_owner
  ON pgp_keys (owner_email, is_primary DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pgp_keys_ws_fp
  ON pgp_keys (workspace_id, fingerprint);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pgp_keys_primary
  ON pgp_keys (workspace_id, owner_email)
  WHERE is_primary = 1;

-- 6. Drop lingering redundant indexes (if present) and add partial thread index for follow-up nudges.
--    `messages_trash_idx` (0028, un-partialized) was superseded by `idx_messages_trashed_partial`
--    (0036) and otherwise misleads SQLite into scanning all `trashed_at IS NULL` rows instead of
--    seeking `idx_messages_thread_dir_rec`.
DROP INDEX IF EXISTS idx_billing_invoices_code;
DROP INDEX IF EXISTS messages_trash_idx;

CREATE INDEX IF NOT EXISTS idx_messages_thread_dir_rec
  ON messages (thread_root_id, direction, received_at DESC)
  WHERE trashed_at IS NULL;
