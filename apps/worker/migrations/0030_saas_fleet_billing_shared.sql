-- Phase 5: BYOC Fleet Worker Bundle Uploader, Commercial SaaS Billing, Shared Team Inbox, and SQLite DO Sharding

CREATE TABLE IF NOT EXISTS fleet_releases (
  version TEXT PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'stable' CHECK (channel IN ('stable', 'beta', 'canary')),
  sha256 TEXT NOT NULL,
  bundle_r2_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  changelog TEXT,
  published_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_nodes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE,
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

CREATE INDEX IF NOT EXISTS idx_fleet_nodes_status ON fleet_nodes(rollout_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_subscriptions (
  workspace_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  provider TEXT NOT NULL DEFAULT 'manual' CHECK (provider IN ('manual', 'stripe', 'polar', 'sepay')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELLED')),
  external_customer_id TEXT,
  external_subscription_id TEXT,
  current_period_end TEXT,
  seats_limit INTEGER NOT NULL DEFAULT 1,
  domains_limit INTEGER NOT NULL DEFAULT 1,
  sends_per_day_limit INTEGER NOT NULL DEFAULT 50,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_invoices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'polar', 'sepay')),
  provider_ref TEXT,
  plan TEXT NOT NULL CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED')),
  payment_code TEXT UNIQUE,
  checkout_url TEXT,
  qr_url TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_billing_invoices_ws ON billing_invoices(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_invoices_code ON billing_invoices(payment_code);

CREATE TABLE IF NOT EXISTS message_assignments (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  assignee_email TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PENDING', 'RESOLVED')),
  assigned_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_message_assignments_status ON message_assignments(status, assignee_email);

CREATE TABLE IF NOT EXISTS message_internal_notes (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  author_email TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_message_internal_notes_msg ON message_internal_notes(message_id, created_at ASC);

CREATE TABLE IF NOT EXISTS mailbox_shards (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  shard_name TEXT NOT NULL UNIQUE,
  engine TEXT NOT NULL DEFAULT 'D1' CHECK (engine IN ('D1', 'DO_SQLITE')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'MIGRATING', 'READY')),
  message_count INTEGER NOT NULL DEFAULT 0,
  bytes_estimated INTEGER NOT NULL DEFAULT 0,
  last_synced_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mailbox_shards_ws ON mailbox_shards(workspace_id, owner_email);
