import type {
  ScreenerList,
  ScreenerSender,
  SenderDecision,
  SenderDecisionScope,
  SenderDecisionValue,
} from "@mailvault/shared";
import { newId, nowIso } from "../lib/util";
import { bumpMessagesSync } from "./sync";
import { visibleMessageSql } from "./visibility";
import {
  isPublicMailDomain,
  screenerExempt,
  senderDomainOfAddress,
  senderNameOf,
  type ScreenFacts,
  type ScreenOutcome,
} from "../mail/screener";

/**
 * The Screener's stored half. One owner per database (like rules and contacts), so a
 * decision is the mailbox owner's for every address and domain they receive on.
 */

/**
 * Migration 0041 switches it on; a database without the `screener_settings` row has it off,
 * so nothing is held unless the migration ran or the owner turned it on. Only first-time
 * senders are ever held.
 */
export async function screenerEnabled(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(`SELECT enabled FROM screener_settings WHERE id = 1`)
    .first<{ enabled: number }>();
  return Number(row?.enabled ?? 0) === 1;
}

interface DecisionRow {
  id: string;
  scope: SenderDecisionScope;
  value: string;
  decision: SenderDecisionValue;
  source: "user" | "history";
  created_at: string;
  updated_at: string;
}

function toDecision(r: DecisionRow): SenderDecision {
  return {
    id: r.id,
    scope: r.scope,
    value: r.value,
    decision: r.decision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The SQL that picks one sender's (or one domain's) mail by `m.sender_key`. */
function senderMatchSql(scope: SenderDecisionScope, p: number): string {
  return scope === "address"
    ? `m.sender_key = ?${p}`
    : `(substr(m.sender_key, instr(m.sender_key, '@') + 1) = ?${p} OR m.sender_key LIKE '%.' || ?${p})`;
}

/**
 * The decision that applies to a sender: an exact address decision outranks a domain one,
 * and a domain decision covers its subdomains (`mail.example.com` under `example.com`).
 */
export async function findDecisionFor(
  db: D1Database,
  senderKey: string,
): Promise<DecisionRow | null> {
  const domain = senderDomainOfAddress(senderKey);
  return db
    .prepare(
      `SELECT * FROM sender_decisions
        WHERE (scope = 'address' AND value = ?1)
           OR (scope = 'domain' AND (value = ?2 OR ?2 LIKE '%.' || value))
        ORDER BY CASE scope WHEN 'address' THEN 0 ELSE 1 END, length(value) DESC
        LIMIT 1`,
    )
    .bind(senderKey, domain)
    .first<DecisionRow>();
}

/** A sender the owner already deals with: a saved contact, or someone they wrote to. */
async function isKnownCorrespondent(db: D1Database, senderKey: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM contacts WHERE lower(address) = ?1
       UNION ALL
       SELECT 1 AS x FROM message_recipients WHERE address = ?1
       LIMIT 1`,
    )
    .bind(senderKey)
    .first<{ x: number }>();
  return !!row;
}

/** A reply in a conversation the owner wrote in. */
async function isReplyToOwner(db: D1Database, messageId: string, threadRootId: string | null): Promise<boolean> {
  if (!threadRootId || threadRootId === messageId) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM messages
        WHERE (thread_root_id = ?1 OR id = ?1) AND direction = 'OUT' AND id <> ?2
        LIMIT 1`,
    )
    .bind(threadRootId, messageId)
    .first<{ x: number }>();
  return !!row;
}

async function isOwnDomain(db: D1Database, senderKey: string): Promise<boolean> {
  const domain = senderDomainOfAddress(senderKey);
  const row = await db
    .prepare(`SELECT 1 AS x FROM domains WHERE lower(name) = ?1 LIMIT 1`)
    .bind(domain)
    .first<{ x: number }>();
  return !!row;
}

/**
 * What the Screener does with one freshly stored message. Pure reads; `applyScreenOutcome`
 * writes the answer. "deliver" leaves the message exactly as ingest stored it.
 */
export async function decideScreenOutcome(
  db: D1Database,
  input: ScreenFacts & { messageId: string; threadRootId: string | null },
): Promise<ScreenOutcome> {
  if (screenerExempt(input) || !input.senderKey) return "deliver";
  const senderKey = input.senderKey;
  const decision = await findDecisionFor(db, senderKey);
  // A block holds even when the Screener is switched off: the owner said no to this sender.
  if (decision?.decision === "block") return "blocked";
  if (decision?.decision === "allow") return decision.source === "user" ? "allowed" : "deliver";
  if (!(await screenerEnabled(db))) return "deliver";
  if (await isOwnDomain(db, senderKey)) return "deliver";
  if (await isKnownCorrespondent(db, senderKey)) return "deliver";
  if (await isReplyToOwner(db, input.messageId, input.threadRootId)) return "deliver";
  return "pending";
}

/**
 * Writes the outcome onto the message. Only while the message is still in its rules stage,
 * so a redelivered job can never move mail the owner has already handled.
 */
export async function applyScreenOutcome(
  db: D1Database,
  messageId: string,
  outcome: ScreenOutcome,
): Promise<void> {
  if (outcome === "deliver") return;
  if (outcome === "blocked") {
    await db
      .prepare(
        `UPDATE messages SET screener_state = 'blocked', trashed_at = COALESCE(trashed_at, ?2)
          WHERE id = ?1 AND ingest_status = 'RULES_PENDING'`,
      )
      .bind(messageId, nowIso())
      .run();
    return;
  }
  await db
    .prepare(`UPDATE messages SET screener_state = ?2 WHERE id = ?1 AND ingest_status = 'RULES_PENDING'`)
    .bind(messageId, outcome)
    .run();
}

interface PendingGroupRow {
  sender_key: string;
  n: number;
  unread: number;
  latest: string;
}

interface PendingMessageRow {
  id: string;
  sender_key: string;
  header_from: string | null;
  subject: string | null;
  preview: string | null;
  received_at: string;
  is_read: number;
  alias_address: string | null;
}

const PENDING_SQL = `m.screener_state = 'pending' AND m.trashed_at IS NULL AND m.is_spam = 0 AND m.sender_key IS NOT NULL`;

/** Everyone waiting in the Screener, newest sender first, with up to three of their messages. */
export async function listScreener(db: D1Database, limit = 100): Promise<ScreenerList> {
  const [groups, totals, recent] = await db.batch([
    db
      .prepare(
        `SELECT m.sender_key, COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END), 0) AS unread,
                MAX(m.received_at) AS latest
           FROM messages m
          WHERE ${PENDING_SQL} AND ${visibleMessageSql()}
          GROUP BY m.sender_key
          ORDER BY latest DESC
          LIMIT ?1`,
      )
      .bind(limit),
    db.prepare(
      `SELECT COUNT(DISTINCT m.sender_key) AS senders, COUNT(*) AS messages
         FROM messages m WHERE ${PENDING_SQL} AND ${visibleMessageSql()}`,
    ),
    db
      .prepare(
        `SELECT m.id, m.sender_key, m.header_from, m.subject, m.preview, m.received_at, m.is_read,
                a.address AS alias_address
           FROM messages m LEFT JOIN aliases a ON a.id = m.alias_id
          WHERE ${PENDING_SQL} AND ${visibleMessageSql()}
          ORDER BY m.received_at DESC, m.id DESC
          LIMIT ?1`,
      )
      .bind(Math.min(limit * 6, 600)),
  ]);
  const bySender = new Map<string, PendingMessageRow[]>();
  for (const r of (recent?.results ?? []) as PendingMessageRow[]) {
    const list = bySender.get(r.sender_key) ?? [];
    list.push(r);
    bySender.set(r.sender_key, list);
  }
  const senders: ScreenerSender[] = ((groups?.results ?? []) as PendingGroupRow[]).map((g) => {
    const rows = bySender.get(g.sender_key) ?? [];
    const domain = senderDomainOfAddress(g.sender_key);
    return {
      sender: g.sender_key,
      name: senderNameOf(rows[0]?.header_from ?? null),
      domain,
      count: Number(g.n),
      unread: Number(g.unread),
      latestAt: g.latest,
      messages: rows.slice(0, 3).map((r) => ({
        id: r.id,
        subject: r.subject,
        preview: r.preview,
        receivedAt: r.received_at,
        isRead: r.is_read === 1,
        aliasAddress: r.alias_address,
      })),
      domainDecisionAllowed: !isPublicMailDomain(domain),
    };
  });
  const t = (totals?.results?.[0] ?? {}) as { senders?: number; messages?: number };
  return {
    enabled: await screenerEnabled(db),
    senders,
    totalSenders: Number(t.senders ?? 0),
    totalMessages: Number(t.messages ?? 0),
  };
}

/**
 * The owner's yes or no. Upserts the decision (an earlier opposite one is replaced) and moves
 * the sender's waiting mail: to the inbox for an allow, to Trash for a block.
 */
export async function decideSender(
  db: D1Database,
  input: { scope: SenderDecisionScope; value: string; decision: SenderDecisionValue },
): Promise<{ decision: SenderDecision; moved: number }> {
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'user', ?5, ?5)
       ON CONFLICT(scope, value) DO UPDATE SET
         decision = excluded.decision, source = 'user', updated_at = excluded.updated_at
       RETURNING *`,
    )
    .bind(newId(), input.scope, input.value, input.decision, now)
    .first<DecisionRow>();
  if (!row) throw new Error("sender_decision_not_saved");

  const match = senderMatchSql(input.scope, 1);
  const moved =
    input.decision === "allow"
      ? await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'allowed'
              WHERE m.screener_state = 'pending' AND ${match}
              RETURNING id`,
          )
          .bind(input.value)
          .all<{ id: string }>()
      : await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'blocked', trashed_at = COALESCE(m.trashed_at, ?2)
              WHERE m.screener_state IN ('pending', 'allowed') AND ${match}
              RETURNING id`,
          )
          .bind(input.value, now)
          .all<{ id: string }>();
  const ids = (moved.results ?? []).map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { decision: toDecision(row), moved: ids.length };
}

/**
 * Takes a decision back: the sender is undecided again and everything the decision moved
 * returns to the Screener — mail an allow let into the inbox, and mail a block sent to Trash.
 * Mail that was known before the Screener existed is never touched.
 */
export async function undoDecision(
  db: D1Database,
  where: { id: string } | { scope: SenderDecisionScope; value: string },
): Promise<{ removed: boolean; returned: number }> {
  const row =
    "id" in where
      ? await db
          .prepare(`SELECT * FROM sender_decisions WHERE id = ?1 AND source = 'user'`)
          .bind(where.id)
          .first<DecisionRow>()
      : await db
          .prepare(`SELECT * FROM sender_decisions WHERE scope = ?1 AND value = ?2 AND source = 'user'`)
          .bind(where.scope, where.value)
          .first<DecisionRow>();
  if (!row) return { removed: false, returned: 0 };
  await db.prepare(`DELETE FROM sender_decisions WHERE id = ?1`).bind(row.id).run();
  const match = senderMatchSql(row.scope, 1);
  const res =
    row.decision === "allow"
      ? await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'pending'
              WHERE m.screener_state = 'allowed' AND ${match}
              RETURNING id`,
          )
          .bind(row.value)
          .all<{ id: string }>()
      : await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'pending', trashed_at = NULL
              WHERE m.screener_state = 'blocked' AND ${match}
              RETURNING id`,
          )
          .bind(row.value)
          .all<{ id: string }>();
  const ids = (res.results ?? []).map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { removed: true, returned: ids.length };
}

/** The owner's own decisions (history rows are not decisions anyone made), newest first. */
export async function listDecisions(db: D1Database, limit = 500): Promise<SenderDecision[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM sender_decisions WHERE source = 'user' ORDER BY updated_at DESC, id DESC LIMIT ?1`,
    )
    .bind(limit)
    .all<DecisionRow>();
  return (results ?? []).map(toDecision);
}

/**
 * Turning the Screener off releases everything waiting in it to the inbox (and turning it on
 * again only affects mail that arrives afterwards). Blocks stay in force either way.
 */
export async function setScreenerEnabled(
  db: D1Database,
  enabled: boolean,
): Promise<{ enabled: boolean; released: number }> {
  await db
    .prepare(
      `INSERT INTO screener_settings (id, enabled, updated_at) VALUES (1, ?1, ?2)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
    )
    .bind(enabled ? 1 : 0, nowIso())
    .run();
  if (enabled) {
    // Everyone whose mail was delivered while the Screener was off is known by now; turning
    // it back on must not send them to the Screener as if they were strangers.
    await db
      .prepare(
        `INSERT OR IGNORE INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
         SELECT lower(hex(randomblob(16))), 'address', sender_key, 'allow', 'history', ?1, ?1
           FROM (SELECT DISTINCT sender_key FROM messages
                  WHERE direction = 'IN' AND is_spam = 0 AND sender_key IS NOT NULL
                    AND screener_state IS NULL)`,
      )
      .bind(nowIso())
      .run();
    return { enabled, released: 0 };
  }
  const res = await db
    .prepare(`UPDATE messages SET screener_state = NULL WHERE screener_state = 'pending' RETURNING id`)
    .all<{ id: string }>();
  const ids = (res.results ?? []).map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { enabled, released: ids.length };
}
