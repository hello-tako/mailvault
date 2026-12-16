-- Commercial SaaS Auth v2: Email Verification, Password Reset Tokens & Google OAuth 2.0 PKCE

ALTER TABLE users ADD COLUMN email_verified_at TEXT;
ALTER TABLE users ADD COLUMN google_sub TEXT;
ALTER TABLE users ADD COLUMN avatar_url TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
  ON users(google_sub) WHERE google_sub IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'password_reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_purpose
  ON auth_tokens(user_id, purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  redirect_origin TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
  ON oauth_states(expires_at);

-- Rebuild billing tables to include `'dodo'` in provider CHECK constraints while preserving all existing rows.
CREATE TABLE IF NOT EXISTS workspace_subscriptions_v2 (
  workspace_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  provider TEXT NOT NULL DEFAULT 'manual' CHECK (provider IN ('manual', 'dodo', 'stripe', 'polar', 'sepay')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELLED')),
  external_customer_id TEXT,
  external_subscription_id TEXT,
  current_period_end TEXT,
  seats_limit INTEGER NOT NULL DEFAULT 1,
  domains_limit INTEGER NOT NULL DEFAULT 1,
  sends_per_day_limit INTEGER NOT NULL DEFAULT 50,
  updated_at TEXT NOT NULL
);

INSERT INTO workspace_subscriptions_v2 (
  workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
  current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at
)
SELECT
  workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
  current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at
FROM workspace_subscriptions;

DROP TABLE workspace_subscriptions;
ALTER TABLE workspace_subscriptions_v2 RENAME TO workspace_subscriptions;

CREATE TABLE IF NOT EXISTS billing_invoices_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('dodo', 'stripe', 'polar', 'sepay')),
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

INSERT INTO billing_invoices_v2 (
  id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
  payment_code, checkout_url, qr_url, paid_at, created_at
)
SELECT
  id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
  payment_code, checkout_url, qr_url, paid_at, created_at
FROM billing_invoices;

DROP TABLE billing_invoices;
ALTER TABLE billing_invoices_v2 RENAME TO billing_invoices;

CREATE INDEX IF NOT EXISTS idx_billing_invoices_ws ON billing_invoices(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_invoices_code ON billing_invoices(payment_code);
