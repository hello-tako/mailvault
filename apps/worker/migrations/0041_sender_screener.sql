-- 0041 — the Screener ("Sàng lọc").
--
-- Mail from a sender this mailbox has never dealt with waits in its own tab until the owner
-- says yes (allow: this sender's mail goes to the inbox from now on) or no (block: this
-- sender's mail goes straight to Trash). The decision is remembered per sender address, or
-- per domain when the owner chooses the whole domain.
--
-- Additive only. Nothing that is already in the mailbox moves: every sender who already
-- wrote in (outside spam), everyone the owner wrote to, and every saved contact is recorded
-- here as already allowed (source = 'history'), so turning this on never dumps the past
-- into the Screener. Only a first-time sender after this migration is ever screened.

CREATE TABLE IF NOT EXISTS sender_decisions (
  id          TEXT PRIMARY KEY,
  -- 'address' = one exact sender address; 'domain' = every address at that domain.
  scope       TEXT NOT NULL CHECK (scope IN ('address', 'domain')),
  -- Lower-cased address (a@b.example) or bare domain (b.example).
  value       TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('allow', 'block')),
  -- 'user' = the owner decided; 'history' = known before the Screener existed.
  source      TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'history')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (scope, value)
);
CREATE INDEX IF NOT EXISTS idx_sender_decisions_source ON sender_decisions (source, updated_at DESC);

-- The sender the Screener reasons about, lower-cased, written at ingest. NULL on mail stored
-- before this migration — none of it is ever screened.
ALTER TABLE messages ADD COLUMN sender_key TEXT;
-- NULL = never held. 'pending' = waiting in the Screener (not in the inbox).
-- 'allowed' = was held, released by an allow (kept so the allow can be undone).
-- 'blocked' = held or arrived after a block, moved to Trash (kept so the block can be undone).
ALTER TABLE messages ADD COLUMN screener_state TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_screener
  ON messages (screener_state, sender_key, received_at DESC)
  WHERE screener_state IS NOT NULL;

-- Known senders: everyone who already wrote in, except mail the owner marked as spam.
-- `header_from` is "Name <a@b>" or a bare "a@b"; the angle-addr is taken when present.
INSERT OR IGNORE INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
SELECT lower(hex(randomblob(16))), 'address', addr, 'allow', 'history',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (
    SELECT DISTINCT lower(trim(
             CASE
               WHEN instr(src, '<') > 0 AND instr(src, '>') > instr(src, '<')
                 THEN substr(src, instr(src, '<') + 1, instr(src, '>') - instr(src, '<') - 1)
               ELSE src
             END)) AS addr
      FROM (
        SELECT COALESCE(NULLIF(trim(header_from), ''), envelope_from) AS src
          FROM messages
         WHERE direction = 'IN' AND is_spam = 0
      )
     WHERE src IS NOT NULL
  )
 WHERE addr LIKE '_%@_%' AND addr NOT LIKE '% %' AND length(addr) <= 320;

-- Everyone the owner wrote to.
INSERT OR IGNORE INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
SELECT lower(hex(randomblob(16))), 'address', addr, 'allow', 'history',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT DISTINCT lower(trim(address)) AS addr FROM message_recipients)
 WHERE addr LIKE '_%@_%' AND addr NOT LIKE '% %' AND length(addr) <= 320;

-- Every saved contact.
INSERT OR IGNORE INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
SELECT lower(hex(randomblob(16))), 'address', addr, 'allow', 'history',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT DISTINCT lower(trim(address)) AS addr FROM contacts)
 WHERE addr LIKE '_%@_%' AND addr NOT LIKE '% %' AND length(addr) <= 320;

-- The switch. One row; a database without it has the Screener off, so nothing is ever held
-- unless this migration ran or the owner turned it on. On for this mailbox from now on.
CREATE TABLE IF NOT EXISTS screener_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  enabled     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
);
INSERT OR IGNORE INTO screener_settings (id, enabled, updated_at)
VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
