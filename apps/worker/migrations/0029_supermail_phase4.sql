-- Phase 4: Super-Webmail (Per-Alias HTML Signatures, VIP Contacts, Canned Mail Templates, Calendar RSVP iMIP)

ALTER TABLE aliases ADD COLUMN signature_html TEXT;

ALTER TABLE contacts ADD COLUMN is_vip INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contacts ADD COLUMN org TEXT;
ALTER TABLE contacts ADD COLUMN phone TEXT;
CREATE INDEX IF NOT EXISTS idx_contacts_vip ON contacts(is_vip DESC, address ASC);

CREATE TABLE IF NOT EXISTS mail_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT,
  shortcut TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mail_templates_name ON mail_templates(name ASC);

CREATE TABLE IF NOT EXISTS calendar_rsvps (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  event_uid TEXT NOT NULL,
  organizer TEXT,
  summary TEXT,
  starts_at TEXT,
  ends_at TEXT,
  location TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACCEPTED', 'TENTATIVE', 'DECLINED')),
  reply_message_id TEXT,
  responded_at TEXT NOT NULL,
  UNIQUE(message_id, event_uid)
);

CREATE INDEX IF NOT EXISTS idx_calendar_rsvps_responded ON calendar_rsvps(responded_at DESC);
