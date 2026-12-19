-- 0038: MailVault v6 — Domain Metadata (accent_color, display_label) & Counter Performance Indexes
-- Additive only: safe on both fresh and existing databases (0001..0037).

ALTER TABLE domains ADD COLUMN accent_color TEXT;
ALTER TABLE domains ADD COLUMN display_label TEXT;

ALTER TABLE byoc_domains ADD COLUMN accent_color TEXT;
ALTER TABLE byoc_domains ADD COLUMN display_label TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_active_counters
  ON messages (domain_id, direction, archived, is_read, ai_category, snoozed_until, alias_id)
  WHERE deletion_pending = 0 AND trashed_at IS NULL AND is_spam = 0;

CREATE INDEX IF NOT EXISTS idx_messages_alias_unread
  ON messages (alias_id, is_read)
  WHERE deletion_pending = 0 AND trashed_at IS NULL AND is_spam = 0 AND archived = 0 AND direction = 'IN';
