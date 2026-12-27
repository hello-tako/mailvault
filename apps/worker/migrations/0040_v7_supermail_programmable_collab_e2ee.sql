-- V7 SuperMail: Programmable Mail extractions/webhooks, Shared Inbox SLA/Priority/Presence, Per-Alias RBAC.

ALTER TABLE message_assignments ADD COLUMN sla_due_at TEXT;
ALTER TABLE message_assignments ADD COLUMN priority TEXT NOT NULL DEFAULT 'NORMAL';

CREATE TABLE IF NOT EXISTS message_presence (
  message_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'viewing',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (message_id, actor_email)
);
CREATE INDEX IF NOT EXISTS idx_message_presence_updated ON message_presence(message_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS alias_member_permissions (
  alias_id TEXT NOT NULL,
  member_email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'responder',
  created_at TEXT NOT NULL,
  PRIMARY KEY (alias_id, member_email)
);
CREATE INDEX IF NOT EXISTS idx_alias_member_perms_member ON alias_member_permissions(member_email);

CREATE TABLE IF NOT EXISTS message_extractions (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  rule_id TEXT,
  mode TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  webhook_url TEXT,
  webhook_status INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_extractions_msg ON message_extractions(message_id, created_at DESC);
