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
  domainCandidates,
  isPublicMailDomain,
  screenerExempt,
  senderDomainOfAddress,
  senderAddressOf,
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
 * Which decision wins for one sender, in one order everywhere (ingest, decide, undo):
 *  1. the owner's own decision on that exact address;
 *  2. the owner's decision on its domain, the most specific domain first
 *     (`mail.corp.example` before `corp.example`);
 *  3. a `history` allow (known before the Screener existed) — weaker than anything the
 *     owner decided since, so blocking a whole domain also covers its old newsletters.
 */
const DECISION_RANK_SQL = `CASE WHEN d.scope = 'address' AND d.source = 'user' THEN 0 WHEN d.scope = 'domain' THEN 1 ELSE 2 END, length(d.value) DESC`;

/**
 * A correlated sub-select: the column `col` of the decision that wins for `m.sender_key`
 * (NULL when no decision applies). Used where a statement moves many messages at once, so
 * each one goes where its own winning decision says — never where a weaker decision says.
 */
function winningDecisionSql(col: "id" | "decision" | "source"): string {
  const dom = `substr(m.sender_key, instr(m.sender_key, '@') + 1)`;
  return `(SELECT d.${col} FROM sender_decisions d
            WHERE (d.scope = 'address' AND d.value = m.sender_key)
               OR (d.scope = 'domain' AND (d.value = ${dom} OR ${dom} LIKE '%.' || d.value))
            ORDER BY ${DECISION_RANK_SQL} LIMIT 1)`;
}

function rankOf(r: DecisionRow): number {
  if (r.scope === "address" && r.source === "user") return 0;
  return r.scope === "domain" ? 1 : 2;
}

/**
 * The decision that applies to a sender (see DECISION_RANK_SQL). One indexed lookup: the
 * exact address plus each parent domain, so it never scans the decision table, which holds
 * one history row per known sender and can be large.
 */
export async function findDecisionFor(
  db: D1Database,
  senderKey: string,
): Promise<DecisionRow | null> {
  const domains = domainCandidates(senderDomainOfAddress(senderKey));
  const marks = domains.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT * FROM sender_decisions
        WHERE (scope = 'address' AND value = ?1)${domains.length > 0 ? ` OR (scope = 'domain' AND value IN (${marks}))` : ""}`,
    )
    .bind(senderKey, ...domains)
    .all<DecisionRow>();
  const rows = results ?? [];
  if (rows.length === 0) return null;
  rows.sort((x, y) => rankOf(x) - rankOf(y) || y.value.length - x.value.length);
  return rows[0] ?? null;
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
  if (!input.senderKey) return "deliver";
  const senderKey = input.senderKey;
  const decision = await findDecisionFor(db, senderKey);
  // A block holds whatever else is true — the Screener switched off, a code in the body, a
  // rule that filed it, a failed spoof check: the owner said no to this sender, and Trash is
  // recoverable. Checked before the exemptions so "Your code is 123456" is no way past it.
  if (decision?.decision === "block") return "blocked";
  if (screenerExempt(input)) return "deliver";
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
 *
 * The write re-checks the decision it rests on in the same statement: mail that arrives
 * while the owner is deciding (or undoing) must not land on the far side of that decision.
 * Returns false when the decision changed between the read and the write.
 */
async function writeScreenOutcome(db: D1Database, messageId: string, outcome: ScreenOutcome): Promise<boolean> {
  if (outcome === "deliver") return true;
  const winning = winningDecisionSql("decision");
  const guard =
    outcome === "pending" ? `${winning} IS NULL` : outcome === "allowed" ? `${winning} = 'allow'` : `${winning} = 'block'`;
  const res = await db
    .prepare(
      `UPDATE messages AS m
          SET screener_state = ?2,
              trashed_at = CASE WHEN ?2 = 'blocked' THEN COALESCE(m.trashed_at, ?3) ELSE m.trashed_at END
        WHERE m.id = ?1 AND m.ingest_status = 'RULES_PENDING' AND m.sender_key IS NOT NULL AND ${guard}`,
    )
    .bind(messageId, outcome, nowIso())
    .run();
  if (Number(res.meta?.changes ?? 0) > 0) return true;
  // Nothing written: either the stage moved on (nothing to do), or the decision changed.
  const row = await db
    .prepare(`SELECT ingest_status FROM messages WHERE id = ?1`)
    .bind(messageId)
    .first<{ ingest_status: string | null }>();
  return row?.ingest_status !== "RULES_PENDING";
}

export async function applyScreenOutcome(
  db: D1Database,
  messageId: string,
  outcome: ScreenOutcome,
  facts?: ScreenFacts & { threadRootId: string | null },
): Promise<void> {
  if (await writeScreenOutcome(db, messageId, outcome)) return;
  if (!facts) return;
  // The owner decided while this message was being screened: decide again on the new state.
  // One retry; if the decision keeps changing, delivering is the safe default.
  const again = await decideScreenOutcome(db, { ...facts, messageId });
  await writeScreenOutcome(db, messageId, again);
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

// Mail the Alias Firewall holds is also `pending` (so every surface hides it) but is shown in
// its alias's lane, not as a first-time-sender card.
const NOT_FIREWALL_HELD = `(m.firewall_hold IS NULL OR m.firewall_hold <> 'held')`;
const PENDING_SQL = `m.screener_state = 'pending' AND m.trashed_at IS NULL AND m.is_spam = 0 AND m.sender_key IS NOT NULL AND ${NOT_FIREWALL_HELD}`;

/**
 * Everyone waiting in the Screener, newest sender first, with up to three of their messages.
 * The three are picked per sender (a window over just the listed senders), so a sender whose
 * mail is older than everyone else's still shows what they sent.
 */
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
          ORDER BY latest DESC, m.sender_key
          LIMIT ?1`,
      )
      .bind(limit),
    db.prepare(
      `SELECT COUNT(DISTINCT m.sender_key) AS senders, COUNT(*) AS messages
         FROM messages m WHERE ${PENDING_SQL} AND ${visibleMessageSql()}`,
    ),
    db
      .prepare(
        `WITH listed AS (
           SELECT m.sender_key, MAX(m.received_at) AS latest
             FROM messages m
            WHERE ${PENDING_SQL} AND ${visibleMessageSql()}
            GROUP BY m.sender_key
            ORDER BY latest DESC, m.sender_key
            LIMIT ?1
         ), ranked AS (
           SELECT m.id, m.sender_key, m.header_from, m.subject, m.preview, m.received_at, m.is_read,
                  m.alias_id,
                  ROW_NUMBER() OVER (PARTITION BY m.sender_key ORDER BY m.received_at DESC, m.id DESC) AS rn
             FROM messages m JOIN listed l ON l.sender_key = m.sender_key
            WHERE ${PENDING_SQL} AND ${visibleMessageSql()}
         )
         SELECT r.id, r.sender_key, r.header_from, r.subject, r.preview, r.received_at, r.is_read,
                a.address AS alias_address
           FROM ranked r LEFT JOIN aliases a ON a.id = r.alias_id
          WHERE r.rn <= 3
          ORDER BY r.received_at DESC, r.id DESC`,
      )
      .bind(limit),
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
    // Filled by the route from the Alias Firewall (db/alias-firewall listLeakLanes).
    leaks: [],
    leakHeld: 0,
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

  // Only mail this decision now governs moves: an address the owner decided on its own (or
  // a more specific domain) keeps going where its own decision says.
  const match = senderMatchSql(input.scope, 1);
  const governs = `${winningDecisionSql("id")} = ?3`;
  const moved =
    input.decision === "allow"
      ? await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'allowed'
              WHERE m.screener_state = 'pending' AND ${NOT_FIREWALL_HELD} AND ${match} AND ${governs}
              RETURNING id`,
          )
          .bind(input.value, now, row.id)
          .all<{ id: string }>()
      : await db
          .prepare(
            `UPDATE messages AS m SET screener_state = 'blocked', trashed_at = COALESCE(m.trashed_at, ?2)
              WHERE m.screener_state IN ('pending', 'allowed') AND ${match} AND ${governs}
              RETURNING id`,
          )
          .bind(input.value, now, row.id)
          .all<{ id: string }>();
  const ids = (moved.results ?? []).map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { decision: toDecision(row), moved: ids.length };
}

/**
 * Takes a decision back: the sender is undecided again and everything the decision moved
 * returns to the Screener — mail an allow let into the inbox, and mail a block sent to Trash.
 * Mail that was known before the Screener existed is never touched.
 *
 * When another decision still covers a message once this one is gone (the domain is blocked
 * while this address's allow is undone; a parent domain is allowed while a subdomain's block
 * is undone), that decision applies instead of the Screener — in the same statement, so the
 * message is never left on the wrong side of a decision that still stands.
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
  const deleted = await db.prepare(`DELETE FROM sender_decisions WHERE id = ?1`).bind(row.id).run();
  // Two undos of one decision at once (a double tap, two tabs): only the one that removed it
  // moves mail, so the second never re-sorts what the first already returned.
  if (Number(deleted.meta?.changes ?? 0) === 0) return { removed: false, returned: 0 };
  const match = senderMatchSql(row.scope, 1);
  const winning = winningDecisionSql("decision");
  const res = await db
    .prepare(
      `UPDATE messages AS m
          SET screener_state = CASE ${winning} WHEN 'allow' THEN 'allowed' WHEN 'block' THEN 'blocked' ELSE 'pending' END,
              trashed_at = CASE
                WHEN ${winning} = 'block' THEN COALESCE(m.trashed_at, ?3)
                WHEN m.screener_state = 'blocked' THEN NULL
                ELSE m.trashed_at END
        WHERE m.screener_state = ?2 AND ${match}
        RETURNING id, screener_state`,
    )
    .bind(row.value, row.decision === "allow" ? "allowed" : "blocked", nowIso())
    .all<{ id: string; screener_state: string }>();
  const rows = res.results ?? [];
  const ids = rows.map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { removed: true, returned: rows.filter((r) => r.screener_state === "pending").length };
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
    .prepare(
      `UPDATE messages AS m SET screener_state = NULL WHERE m.screener_state = 'pending' AND ${NOT_FIREWALL_HELD} RETURNING id`,
    )
    .all<{ id: string }>();
  const ids = (res.results ?? []).map((r) => r.id);
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { enabled, released: ids.length };
}

/**
 * The owner wrote to these people, so they are no longer strangers: anything of theirs still
 * waiting in the Screener goes to the inbox (their future mail already does — someone the
 * owner wrote to is a known correspondent). A block is left alone; writing to a blocked
 * address is not an unblock. Returns the released message ids.
 */
export async function releaseHeldFrom(db: D1Database, addresses: readonly string[]): Promise<string[]> {
  const keys = [...new Set(addresses.map((a) => senderAddressOf(a)).filter((a): a is string => !!a))].slice(0, 90);
  if (keys.length === 0) return [];
  const marks = keys.map((_, i) => `?${i + 1}`).join(", ");
  const res = await db
    .prepare(
      `UPDATE messages
          SET screener_state = NULL,
              firewall_hold = CASE WHEN firewall_hold = 'held' THEN 'released' ELSE firewall_hold END
        WHERE screener_state = 'pending' AND sender_key IN (${marks})
        RETURNING id`,
    )
    .bind(...keys)
    .all<{ id: string }>();
  const ids = (res.results ?? []).map((r) => r.id);
  if (ids.length > 0) await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return ids;
}
