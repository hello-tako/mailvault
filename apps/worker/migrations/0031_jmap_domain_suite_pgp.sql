-- Phase 6: JMAP (RFC 8620/8621) App Tokens, Domain Reputation Suite (MTA-STS, TLS-RPT, DMARC XML), and OpenPGP E2E Keyring

CREATE TABLE IF NOT EXISTS jmap_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'mail:read,mail:write,mail:send',
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jmap_tokens_ws ON jmap_tokens(workspace_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_jmap_tokens_hash ON jmap_tokens(token_hash);

CREATE TABLE IF NOT EXISTS domain_security_policies (
  domain_id TEXT PRIMARY KEY REFERENCES domains(id) ON DELETE CASCADE,
  mta_sts_mode TEXT NOT NULL DEFAULT 'testing' CHECK (mta_sts_mode IN ('none', 'testing', 'enforce')),
  mta_sts_max_age INTEGER NOT NULL DEFAULT 604800,
  mta_sts_id TEXT NOT NULL,
  mta_sts_mx_json TEXT NOT NULL DEFAULT '[]',
  tls_rpt_rua TEXT,
  dmarc_rua TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dmarc_reports (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  org_name TEXT NOT NULL,
  report_id TEXT NOT NULL,
  date_begin TEXT NOT NULL,
  date_end TEXT NOT NULL,
  total_count INTEGER NOT NULL DEFAULT 0,
  pass_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  dkim_pass_count INTEGER NOT NULL DEFAULT 0,
  spf_pass_count INTEGER NOT NULL DEFAULT 0,
  records_json TEXT NOT NULL DEFAULT '[]',
  source_message_id TEXT,
  ingested_at TEXT NOT NULL,
  UNIQUE(org_name, report_id)
);

CREATE INDEX IF NOT EXISTS idx_dmarc_reports_domain ON dmarc_reports(domain, date_end DESC);

CREATE TABLE IF NOT EXISTS pgp_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_pgp_keys_owner ON pgp_keys(owner_email, is_primary DESC);
