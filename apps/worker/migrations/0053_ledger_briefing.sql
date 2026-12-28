-- 0053 — Receipts & subscriptions ledger + daily briefing.
--
-- What the mailbox already received, read once at ingest: receipts, orders, renewals, trials
-- and deliveries. Rules run first (schema.org JSON-LD, then VI/JA/EN phrase rules), Workers AI
-- only reads the few messages the rules flagged but could not price, a handful per hour.
--
-- Numbered 0053 on purpose: open branches claim 0041 and 0051-0054. Wrangler applies any
-- migration missing from the ledger in filename order, so a gap is harmless.
--
-- Additive only: new tables, no change to an existing column.

-- One row per message that the extractor recognised. A message yields at most one entry:
-- the strongest reading wins (an order confirmation that also mentions a trial is a trial).
-- amount_minor is the amount in the currency's minor unit (JPY and VND have none, so 1200
-- yen is 1200, 9.99 USD is 999). evidence is the short line of the mail the amount came
-- from, shown beside the number so a wrong reading is visible at a glance.
-- kind: receipt | order | subscription | renewal | trial | refund | shipping
-- source: jsonld | rule | ai | user
-- status: active | dismissed
CREATE TABLE IF NOT EXISTS ledger_entries (
  id              TEXT PRIMARY KEY,
  message_id      TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  alias_id        TEXT REFERENCES aliases(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL,
  merchant        TEXT NOT NULL,
  merchant_key    TEXT NOT NULL,
  amount_minor    INTEGER,
  currency        TEXT,
  occurred_at     TEXT NOT NULL,
  period          TEXT,
  next_charge_at  TEXT,
  trial_ends_at   TEXT,
  order_ref       TEXT,
  tracking_ref    TEXT,
  source          TEXT NOT NULL,
  confidence      REAL NOT NULL DEFAULT 0.5,
  evidence        TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_occurred ON ledger_entries (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_merchant ON ledger_entries (merchant_key, occurred_at DESC);

-- What keeps charging: one row per (merchant, alias). Fed by subscription/renewal/trial
-- entries. reminded_for holds the date the last reminder was about, so a reminder goes out
-- once per upcoming charge and again for the next one.
-- status: trial | active | cancelled
CREATE TABLE IF NOT EXISTS ledger_subscriptions (
  id              TEXT PRIMARY KEY,
  merchant        TEXT NOT NULL,
  merchant_key    TEXT NOT NULL,
  alias_id        TEXT REFERENCES aliases(id) ON DELETE SET NULL,
  alias_key       TEXT NOT NULL DEFAULT '',
  amount_minor    INTEGER,
  currency        TEXT,
  period          TEXT,
  next_charge_at  TEXT,
  trial_ends_at   TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  last_entry_id   TEXT,
  last_message_id TEXT,
  reminded_for    TEXT,
  cancelled_at    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (merchant_key, alias_key)
);
CREATE INDEX IF NOT EXISTS idx_ledger_subscriptions_due ON ledger_subscriptions (status, next_charge_at);

-- Messages the rules flagged as money mail but could not price. The hourly job hands a few
-- to Workers AI and deletes the row either way, so the queue never grows without bound.
CREATE TABLE IF NOT EXISTS ledger_candidates (
  message_id   TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  hint_kind    TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  enqueued_at  TEXT NOT NULL
);

-- One briefing per local day. body_json is the rendered digest (sections + counts) in the
-- language it was written in. A regenerate replaces the row for the day.
CREATE TABLE IF NOT EXISTS briefing_digests (
  day          TEXT PRIMARY KEY,
  lang         TEXT NOT NULL,
  body_json    TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  pushed_at    TEXT,
  emailed_at   TEXT,
  seen_at      TEXT
);

-- Payload-free push needs somewhere to say what the ping was about. The service worker
-- asks for the newest unshown notice after a push and falls back to "new mail" when none.
-- kind: briefing | trial | renewal
CREATE TABLE IF NOT EXISTS ledger_notices (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  ref_id      TEXT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  url         TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  shown_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_notices_created ON ledger_notices (created_at DESC);
