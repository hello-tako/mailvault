-- 0036: MailVault v5 — Security, Billing Lifecycle, Entitlements, Invitations, Multi-Domain BYOC & Indexes
-- Note: Safe to apply to both fresh databases and existing production databases (0001..0035).

-- 1. Webhook idempotency ledger (Dodo, SePay, and external email webhooks)
CREATE TABLE IF NOT EXISTS billing_webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX IF NOT EXISTS idx_billing_webhook_events_received
  ON billing_webhook_events (received_at ASC);

-- 2. Immediately disarm cross-provider SePay mismatch on existing non-SePay PENDING invoices
UPDATE billing_invoices
   SET payment_code = NULL
 WHERE provider <> 'sepay';

-- 3. Rebuild billing_invoices to add EXPIRED status, expires_at, provider_payment_id, and workspace FK
CREATE TABLE IF NOT EXISTS billing_invoices_v3 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('dodo', 'stripe', 'polar', 'sepay')),
  provider_ref TEXT,
  provider_payment_id TEXT,
  plan TEXT NOT NULL CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'REFUNDED', 'EXPIRED')),
  payment_code TEXT UNIQUE,
  checkout_url TEXT,
  qr_url TEXT,
  expires_at TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO billing_invoices_v3 (
  id, workspace_id, provider, provider_ref, provider_payment_id, plan, amount_cents,
  currency, status, payment_code, checkout_url, qr_url, expires_at, paid_at, created_at
)
SELECT
  b.id, b.workspace_id, b.provider, b.provider_ref, NULL, b.plan, b.amount_cents,
  b.currency, b.status,
  CASE WHEN b.provider = 'sepay' THEN b.payment_code ELSE NULL END,
  b.checkout_url, b.qr_url, NULL, b.paid_at, b.created_at
FROM billing_invoices b
WHERE b.workspace_id IN (SELECT id FROM workspaces);

DROP TABLE billing_invoices;
ALTER TABLE billing_invoices_v3 RENAME TO billing_invoices;

CREATE INDEX IF NOT EXISTS idx_billing_invoices_ws
  ON billing_invoices (workspace_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_invoices_provider_ref
  ON billing_invoices (provider, provider_ref)
  WHERE provider_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_billing_invoices_pending_exp
  ON billing_invoices (status, expires_at)
  WHERE status = 'PENDING';

-- 4. Subscription lifecycle & entitlement columns
ALTER TABLE workspace_subscriptions ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspace_subscriptions ADD COLUMN grace_until TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN aliases_limit INTEGER NOT NULL DEFAULT 5;
ALTER TABLE workspace_subscriptions ADD COLUMN ai_requests_per_day INTEGER NOT NULL DEFAULT 10;

-- 5. Per-workspace atomic daily usage counters (sends, ai_requests, test_emails)
CREATE TABLE IF NOT EXISTS workspace_usage_daily (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, day, metric)
);
CREATE INDEX IF NOT EXISTS idx_workspace_usage_daily_day
  ON workspace_usage_daily (day ASC);

-- 6. Auth & session hardening (password presence flag, OAuth state metadata, workspace invitations)
-- Keep DEFAULT 1 for existing users (strictly safer: prevents bypassing currentPassword on linked accounts).
ALTER TABLE users ADD COLUMN has_password INTEGER NOT NULL DEFAULT 1;

ALTER TABLE oauth_states ADD COLUMN return_to TEXT;
ALTER TABLE oauth_states ADD COLUMN plan_intent TEXT;
ALTER TABLE oauth_states ADD COLUMN purpose TEXT NOT NULL DEFAULT 'google_auth';
ALTER TABLE oauth_states ADD COLUMN workspace_id TEXT;

CREATE TABLE IF NOT EXISTS workspace_invitations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_invitations_ws_email
  ON workspace_invitations (workspace_id, email, created_at DESC);

-- 7. BYOC OAuth, sending limits, multi-domain support & step-by-step deployment state
UPDATE byoc_connections SET capabilities_json = '[]' WHERE capabilities_json = '{}';

ALTER TABLE byoc_connections ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'api_token';
ALTER TABLE byoc_connections ADD COLUMN encrypted_refresh_token TEXT;
ALTER TABLE byoc_connections ADD COLUMN token_expires_at TEXT;
ALTER TABLE byoc_connections ADD COLUMN oauth_scope TEXT;
ALTER TABLE byoc_connections ADD COLUMN recipient_mode TEXT;
ALTER TABLE byoc_connections ADD COLUMN sending_quota_daily INTEGER;
ALTER TABLE byoc_connections ADD COLUMN workers_dev_url TEXT;
ALTER TABLE byoc_connections ADD COLUMN zone_id TEXT;
ALTER TABLE byoc_connections ADD COLUMN sending_domain TEXT;
ALTER TABLE byoc_connections ADD COLUMN sending_status TEXT;
ALTER TABLE byoc_connections ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS byoc_domains (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  byoc_connection_id TEXT NOT NULL REFERENCES byoc_connections(id) ON DELETE CASCADE,
  cf_zone_id TEXT NOT NULL,
  name TEXT NOT NULL,
  zone_status TEXT NOT NULL DEFAULT 'active',
  worker_name TEXT NOT NULL DEFAULT 'mail-vault',
  custom_domain TEXT,
  workers_dev_url TEXT,
  mail_status TEXT NOT NULL DEFAULT 'PENDING',
  sending_domain TEXT,
  sending_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  event_subscription_id TEXT,
  tls_status TEXT NOT NULL DEFAULT 'PENDING',
  primary_alias TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, name)
);
CREATE INDEX IF NOT EXISTS idx_byoc_domains_ws
  ON byoc_domains (workspace_id, updated_at DESC);

ALTER TABLE byoc_deployments ADD COLUMN current_step TEXT;
ALTER TABLE byoc_deployments ADD COLUMN total_steps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE byoc_deployments ADD COLUMN updated_at TEXT;
ALTER TABLE byoc_deployments ADD COLUMN config_json TEXT;

-- 8. Passkeys, step-up grants & shared inbox scoping
ALTER TABLE passkeys ADD COLUMN user_id TEXT;
ALTER TABLE passkeys ADD COLUMN rp_id TEXT;

ALTER TABLE step_up_grants ADD COLUMN actor_email TEXT;
ALTER TABLE step_up_grants ADD COLUMN session_id TEXT;
ALTER TABLE step_up_grants ADD COLUMN operation TEXT;

ALTER TABLE message_assignments ADD COLUMN workspace_id TEXT;
ALTER TABLE message_internal_notes ADD COLUMN workspace_id TEXT;
CREATE INDEX IF NOT EXISTS idx_message_assignments_ws
  ON message_assignments (workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_message_internal_notes_ws
  ON message_internal_notes (workspace_id, message_id);

-- 9. Missing uniqueness constraints & index cleanup
CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_templates_shortcut
  ON mail_templates (shortcut)
  WHERE shortcut IS NOT NULL AND shortcut <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_pgp_keys_ws_fp
  ON pgp_keys (workspace_id, fingerprint);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pgp_keys_primary
  ON pgp_keys (workspace_id, owner_email)
  WHERE is_primary = 1;

DROP INDEX IF EXISTS idx_jmap_tokens_hash;
DROP INDEX IF EXISTS idx_messages_subject;
DROP INDEX IF EXISTS idx_messages_sender;

CREATE INDEX IF NOT EXISTS idx_messages_trashed_partial
  ON messages (trashed_at)
  WHERE trashed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_snoozed_partial
  ON messages (snoozed_until)
  WHERE snoozed_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_working_v5
  ON messages (direction, deletion_pending, ingest_status, trashed_at, is_spam, archived, received_at DESC, id DESC);

-- 10. Multi-tenant BYOC provisioning audit trail (e.g. deleted MX record backups)
CREATE TABLE IF NOT EXISTS byoc_provisioning_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  deployment_id TEXT,
  cf_zone_id TEXT,
  domain_name TEXT,
  event_type TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_byoc_prov_events_ws
  ON byoc_provisioning_events (workspace_id, created_at DESC);
