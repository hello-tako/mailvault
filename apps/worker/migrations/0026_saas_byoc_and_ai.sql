-- 0026 — Commercial BYOC SaaS control plane, self-service accounts, AES-GCM vault, and Dual-Brain AI (Workers AI + FPT AI Factory + TypeSafe AI Jev)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE', 'PRO', 'TEAM', 'AGENCY')),
  mode TEXT NOT NULL DEFAULT 'BYOC' CHECK (mode IN ('BYOC', 'SELF_HOSTED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_agent TEXT,
  ip_hint TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions (user_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS byoc_connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  cf_account_id TEXT NOT NULL,
  cf_account_name TEXT,
  storage_mode TEXT NOT NULL DEFAULT 'MANAGED' CHECK (storage_mode IN ('MANAGED', 'EPHEMERAL')),
  encrypted_token TEXT,
  token_hint TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  zones_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'CONNECTED' CHECK (status IN ('CONNECTED', 'EPHEMERAL_READY', 'NEEDS_REAUTH', 'ERROR')),
  last_verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS byoc_deployments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  cf_account_id TEXT NOT NULL,
  target_zone_id TEXT,
  target_domain TEXT,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED')),
  steps_json TEXT NOT NULL DEFAULT '[]',
  resources_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS byoc_deployments_ws_idx ON byoc_deployments (workspace_id, started_at DESC);

CREATE TABLE IF NOT EXISTS workspace_ai_configs (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  generation_mode TEXT NOT NULL DEFAULT 'parallel' CHECK (generation_mode IN ('parallel', 'fpt-primary', 'workers-primary', 'workers-only', 'fpt-only')),
  fpt_base_url TEXT NOT NULL DEFAULT 'https://mkp-api.fptcloud.com/v1',
  fpt_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-72B-Instruct',
  encrypted_fpt_key TEXT,
  fpt_key_hint TEXT,
  decision_enabled INTEGER NOT NULL DEFAULT 1,
  typesafe_base_url TEXT NOT NULL DEFAULT 'https://api.typesafe.ai/v1/systemone',
  typesafe_model TEXT NOT NULL DEFAULT 'jev-latest',
  encrypted_typesafe_key TEXT,
  typesafe_key_hint TEXT,
  auto_triage_inbound INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

ALTER TABLE messages ADD COLUMN ai_category TEXT;
ALTER TABLE messages ADD COLUMN ai_urgency REAL;
ALTER TABLE messages ADD COLUMN ai_phishing_prob REAL;
ALTER TABLE messages ADD COLUMN ai_needs_reply INTEGER;
ALTER TABLE messages ADD COLUMN ai_decisions_json TEXT;
CREATE INDEX IF NOT EXISTS messages_ai_category_idx ON messages (ai_category, received_at DESC);
