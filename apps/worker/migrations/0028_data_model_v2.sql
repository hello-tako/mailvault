-- 0028 — Data Model v2: Multi-Labels, 30-day Trash with Undo, Spam/Quarantine, Snooze, Jev Follow-up Nudges, Denormalized Threads, and mod_seq Delta Sync

CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#6366f1',
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_labels (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, label_id)
);
CREATE INDEX IF NOT EXISTS message_labels_label_idx ON message_labels (label_id, message_id);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  subject TEXT,
  snippet TEXT,
  participants_json TEXT NOT NULL DEFAULT '[]',
  message_count INTEGER NOT NULL DEFAULT 1,
  unread_count INTEGER NOT NULL DEFAULT 0,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  ai_category TEXT,
  last_message_at TEXT NOT NULL,
  mod_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS threads_mod_seq_idx ON threads (mod_seq DESC);
CREATE INDEX IF NOT EXISTS threads_last_msg_idx ON threads (last_message_at DESC);

CREATE TABLE IF NOT EXISTS sync_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('message', 'thread', 'label')),
  entity_id TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('upsert', 'delete')),
  changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_log_entity_idx ON sync_log (entity_type, entity_id);

ALTER TABLE messages ADD COLUMN trashed_at TEXT;
ALTER TABLE messages ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN snoozed_until TEXT;
ALTER TABLE messages ADD COLUMN nudge_dismissed_at TEXT;
ALTER TABLE messages ADD COLUMN mod_seq INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS messages_trash_idx ON messages (trashed_at);
CREATE INDEX IF NOT EXISTS messages_spam_idx ON messages (is_spam, received_at DESC);
CREATE INDEX IF NOT EXISTS messages_snooze_idx ON messages (snoozed_until);
CREATE INDEX IF NOT EXISTS messages_mod_seq_idx ON messages (mod_seq DESC);
