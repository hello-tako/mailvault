-- 0051 — Alias Firewall ("Tường lửa alias").
--
-- Each alias learns who it was made for: the sender domains that rightfully write to it
-- (the first authenticated domains it hears from, or the site the owner names). Mail from
-- anyone else on that alias is held in that alias's lane in the Screener with a "may have
-- leaked" warning. The owner can let the sender in on that alias, send their mail to Trash,
-- or burn the alias: it then refuses mail at SMTP and a replacement takes its place.
--
-- Additive only. Mail already stored never moves. Aliases that already received mail start
-- out armed with every domain that already wrote to them (outside spam and spoofed mail)
-- recorded as rightful, so turning this on never holds a sender the owner already gets.
-- One-time codes are never held. Nothing is ever deleted by the firewall.

-- One row per alias, created on first use. No row = firewall on, still learning.
CREATE TABLE IF NOT EXISTS alias_firewall (
  alias_id        TEXT PRIMARY KEY REFERENCES aliases(id) ON DELETE CASCADE,
  -- 0 = the owner switched the firewall off for this alias (nothing is ever held).
  enabled         INTEGER NOT NULL DEFAULT 1,
  -- The site the owner says this alias was made for (bare domain), when they said.
  made_for        TEXT,
  -- Learning window: authenticated sender domains seen before this time become rightful.
  -- NULL = not started (no authenticated mail yet). Past = armed.
  learn_until     TEXT,
  -- Burned: the alias refuses mail at SMTP (aliases.status = 'DISABLED') and was replaced.
  burned_at       TEXT,
  replaced_by     TEXT,
  replaces        TEXT,
  updated_at      TEXT NOT NULL
);

-- Who writes to each alias, by sender domain (as seen; compared by registrable domain).
CREATE TABLE IF NOT EXISTS alias_senders (
  id              TEXT PRIMARY KEY,
  alias_id        TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  domain          TEXT NOT NULL,
  -- owner   = rightful sender (learned, declared, from history or a one-time code)
  -- allowed = the owner let this sender in on this alias after it was held
  -- blocked = the owner sent this sender's mail on this alias to Trash
  -- foreign = wrote to this alias without being a rightful sender (a possible leak)
  status          TEXT NOT NULL CHECK (status IN ('owner', 'allowed', 'blocked', 'foreign')),
  source          TEXT NOT NULL DEFAULT 'learned'
                    CHECK (source IN ('learned', 'history', 'declared', 'otp', 'user', 'inherited', 'seen')),
  authenticated   INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0,
  first_seen_at   TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  UNIQUE (alias_id, domain)
);
CREATE INDEX IF NOT EXISTS idx_alias_senders_status ON alias_senders (alias_id, status);

-- NULL = never touched by the firewall. 'held' = waiting in the alias's lane (the message
-- also has screener_state = 'pending', so every surface that hides Screener mail — inbox,
-- counters, notifications, the IMAP gateway — hides it too). 'released' = let in on this
-- alias. 'blocked' = sent to Trash on this alias. Kept so each move can be undone.
ALTER TABLE messages ADD COLUMN firewall_hold TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_firewall
  ON messages (firewall_hold, alias_id, received_at DESC)
  WHERE firewall_hold IS NOT NULL;

-- Rightful senders from history: every domain that already wrote to each alias.
INSERT OR IGNORE INTO alias_senders
  (id, alias_id, domain, status, source, authenticated, message_count, first_seen_at, last_seen_at)
SELECT lower(hex(randomblob(16))), alias_id, dom, 'owner', 'history', 0, n, first_at, last_at
  FROM (
    SELECT alias_id, dom, COUNT(*) AS n, MIN(received_at) AS first_at, MAX(received_at) AS last_at
      FROM (
        SELECT m.alias_id, m.received_at,
               lower(trim(rtrim(substr(addr, instr(addr, '@') + 1), '>. '))) AS dom
          FROM (
            SELECT alias_id, received_at,
                   CASE
                     WHEN instr(src, '<') > 0 AND instr(src, '>') > instr(src, '<')
                       THEN substr(src, instr(src, '<') + 1, instr(src, '>') - instr(src, '<') - 1)
                     ELSE src
                   END AS addr
              FROM (
                SELECT alias_id, received_at, COALESCE(NULLIF(trim(header_from), ''), envelope_from) AS src
                  FROM messages
                 WHERE direction = 'IN' AND is_spam = 0 AND alias_id IS NOT NULL
                   AND auth_verdict <> 'SPOOFED'
              )
             WHERE src IS NOT NULL
          ) m
         WHERE instr(addr, '@') > 1
      )
     WHERE dom LIKE '_%._%' AND dom NOT LIKE '% %' AND length(dom) <= 253
     GROUP BY alias_id, dom
  );

-- Aliases that already received mail are armed from now on (their history is their owners).
INSERT OR IGNORE INTO alias_firewall (alias_id, enabled, learn_until, updated_at)
SELECT DISTINCT alias_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM alias_senders;
