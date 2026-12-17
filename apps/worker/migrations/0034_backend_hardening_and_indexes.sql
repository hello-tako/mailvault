-- 0034: Backend hardening — suppression list, D1 fixed-window rate limits, and missing query indexes.
-- Strictly additive; safe to apply before deploying the upgraded Worker.

CREATE TABLE IF NOT EXISTS email_suppressions (
  address TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('BOUNCE_HARD', 'COMPLAINT', 'SUPPRESSED', 'MANUAL')),
  source TEXT NOT NULL CHECK (source IN ('DELIVERY_EVENT', 'INBOUND_DSN', 'PROVIDER_REFUSAL', 'ADMIN')),
  smtp_code TEXT,
  detail TEXT,
  bounce_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_email_suppressions_reason_seen
  ON email_suppressions (reason, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires
  ON rate_limit_buckets (expires_at ASC);

-- Missing hot-path indexes verified via EXPLAIN QUERY PLAN.
CREATE INDEX IF NOT EXISTS idx_workspace_members_user
  ON workspace_members (user_id, role, created_at ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_invoices_provider_ref
  ON billing_invoices (provider, provider_ref)
  WHERE provider_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_subscriptions_ext_sub
  ON workspace_subscriptions (external_subscription_id)
  WHERE external_subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_archived_received
  ON messages (archived, received_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_messages_outbound_status
  ON messages (direction, send_status, received_at DESC)
  WHERE direction = 'OUT';

CREATE INDEX IF NOT EXISTS idx_message_recipients_status_updated
  ON message_recipients (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_message_recipients_updated_status
  ON message_recipients (updated_at DESC, status);

CREATE INDEX IF NOT EXISTS idx_message_recipients_address
  ON message_recipients (address, status);

CREATE INDEX IF NOT EXISTS idx_user_sessions_expires
  ON user_sessions (expires_at ASC);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires
  ON auth_tokens (expires_at ASC);

CREATE INDEX IF NOT EXISTS idx_domains_lower_name
  ON domains (lower(name));

CREATE INDEX IF NOT EXISTS idx_messages_direction_received
  ON messages (direction, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_outbound_jobs_state_lease
  ON outbound_jobs (state, lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_messages_embedded_pending
  ON messages (received_at DESC)
  WHERE embedded_at IS NULL AND deletion_pending = 0;
