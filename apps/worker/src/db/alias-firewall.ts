import type {
  AliasFirewall,
  AliasFirewallSummary,
  FirewallBurnResult,
  FirewallLane,
  FirewallLaneSender,
  FirewallLanes,
  FirewallSender,
  FirewallSenderSource,
  FirewallSenderStatus,
} from "@mailvault/shared";
import { AliasStatus, isValidLocalPart } from "@mailvault/shared";
import { conflict, notFound } from "../lib/errors";
import { newId, nowIso, randomLocalPart } from "../lib/util";
import {
  LEARN_WINDOW_MS,
  MAX_LEARNED_OWNERS,
  firewallScore,
  firewallState,
  replacementPrefix,
  sameSite,
  siteOf,
  type FirewallConfig,
} from "../mail/alias-firewall";
import { senderDomainOfAddress, senderNameOf } from "../mail/screener";
import { aliasExists, createAlias, getAliasById, setAliasStatus, updateAlias } from "./aliases";
import { getDomainById } from "./domains";
import { findDecisionFor } from "./screener";
import { bumpMessagesSync } from "./sync";
import { visibleMessageSql } from "./visibility";

/**
 * Alias Firewall — the stored half. Each alias keeps the sender domains it was made for in
 * `alias_senders`; mail from any other site on that alias is held in that alias's lane in
 * the Screener (`screener_state = 'pending'` + `firewall_hold = 'held'`), so every surface
 * that already hides Screener mail — the inbox, counters, notifications, the IMAP gateway —
 * hides it too. Nothing here ever deletes mail; every move can be undone.
 */

interface FirewallRow {
  alias_id: string;
  enabled: number;
  made_for: string | null;
  learn_until: string | null;
  burned_at: string | null;
  replaced_by: string | null;
  replaces: string | null;
  updated_at: string;
}

interface SenderRow {
  id: string;
  alias_id: string;
  domain: string;
  status: FirewallSenderStatus;
  source: FirewallSenderSource;
  authenticated: number;
  message_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

const RIGHTFUL: readonly FirewallSenderStatus[] = ["owner", "allowed"];

function configOf(row: FirewallRow | null): FirewallConfig | null {
  return row ? { enabled: row.enabled === 1, learnUntil: row.learn_until, burnedAt: row.burned_at } : null;
}

export async function getFirewallRow(db: D1Database, aliasId: string): Promise<FirewallRow | null> {
  return db.prepare(`SELECT * FROM alias_firewall WHERE alias_id = ?1`).bind(aliasId).first<FirewallRow>();
}

async function ensureFirewallRow(db: D1Database, aliasId: string): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO alias_firewall (alias_id, enabled, updated_at) VALUES (?1, 1, ?2)`)
    .bind(aliasId, nowIso())
    .run();
}

export async function listAliasSenders(db: D1Database, aliasId: string): Promise<SenderRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM alias_senders WHERE alias_id = ?1 ORDER BY message_count DESC, first_seen_at ASC LIMIT 500`,
    )
    .bind(aliasId)
    .all<SenderRow>();
  return results ?? [];
}

/**
 * Records a sender on an alias. A new domain gets `status`; an existing one keeps its status
 * unless `force` is set (an owner decision), and its counters move on.
 */
async function upsertSender(
  db: D1Database,
  input: {
    aliasId: string;
    domain: string;
    status: FirewallSenderStatus;
    source: FirewallSenderSource;
    authenticated?: boolean;
    count?: number;
    force?: boolean;
  },
): Promise<void> {
  const now = nowIso();
  const count = input.count ?? 1;
  await db
    .prepare(
      `INSERT INTO alias_senders
         (id, alias_id, domain, status, source, authenticated, message_count, first_seen_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
       ON CONFLICT(alias_id, domain) DO UPDATE SET
         status = CASE WHEN ?9 = 1 THEN excluded.status ELSE alias_senders.status END,
         source = CASE WHEN ?9 = 1 THEN excluded.source ELSE alias_senders.source END,
         authenticated = MAX(alias_senders.authenticated, excluded.authenticated),
         message_count = alias_senders.message_count + ?7,
         last_seen_at = CASE WHEN ?7 > 0 THEN excluded.last_seen_at ELSE alias_senders.last_seen_at END`,
    )
    .bind(
      newId(),
      input.aliasId,
      input.domain,
      input.status,
      input.source,
      input.authenticated ? 1 : 0,
      count,
      now,
      input.force ? 1 : 0,
    )
    .run();
}

export interface FirewallFacts {
  aliasId: string | null;
  senderKey: string | null;
  /** DKIM, SPF or DMARC passed and aligned with the From domain (verified, never a header claim). */
  authenticated: boolean;
  hasCode: boolean;
  spoofed: boolean;
  filedByRule: boolean;
  messageId: string;
  threadRootId: string | null;
}

/**
 * pass = the firewall has nothing to say; rightful = the alias was made for this site, so a
 * first-time-sender hold in the Screener would only ask the owner what they already said;
 * hold = a stranger, into the alias's lane; trash = a site the owner blocked on this alias.
 */
export type FirewallOutcome = "pass" | "rightful" | "hold" | "trash";

async function isKnownToOwner(db: D1Database, f: FirewallFacts, senderKey: string): Promise<boolean> {
  // The owner's own decision on this person (or their whole domain) outranks the firewall:
  // they told us they know this sender. A history allow does not — it only says the sender
  // wrote to *some* alias before, which is exactly what a leak looks like.
  const decision = await findDecisionFor(db, senderKey);
  if (decision?.decision === "allow" && decision.source === "user") return true;
  const domain = senderDomainOfAddress(senderKey);
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM domains WHERE lower(name) = ?2
       UNION ALL SELECT 1 AS x FROM contacts WHERE lower(address) = ?1
       UNION ALL SELECT 1 AS x FROM message_recipients WHERE address = ?1
       LIMIT 1`,
    )
    .bind(senderKey, domain)
    .first<{ x: number }>();
  if (row) return true;
  if (f.threadRootId && f.threadRootId !== f.messageId) {
    const reply = await db
      .prepare(
        `SELECT 1 AS x FROM messages WHERE (thread_root_id = ?1 OR id = ?1) AND direction = 'OUT' AND id <> ?2 LIMIT 1`,
      )
      .bind(f.threadRootId, f.messageId)
      .first<{ x: number }>();
    if (reply) return true;
  }
  return false;
}

/**
 * What the firewall does with one freshly stored message, and what it learns from it.
 *
 *  - A one-time code always passes. When the site signed it (aligned DKIM/SPF) it also
 *    teaches the alias that site, since the owner signed up there with it. So does mail that failed the spoof check (it keeps its own red chip
 *    and "Khác" treatment) and mail a rule of the owner's already filed.
 *  - While learning, every authenticated sender domain becomes rightful.
 *  - Once armed, a site that is not rightful is held — unless the owner already knows the
 *    sender (their own allow, a contact, someone they wrote to, a reply in their thread).
 *  - A site the owner sent to Trash on this alias goes to Trash again (never deleted).
 */
export async function decideFirewall(db: D1Database, f: FirewallFacts): Promise<FirewallOutcome> {
  if (!f.aliasId || !f.senderKey || f.spoofed) return "pass";
  const row = await getFirewallRow(db, f.aliasId);
  const state = firewallState(configOf(row));
  if (state === "off" || state === "burned") return "pass";
  const domain = senderDomainOfAddress(f.senderKey);
  const site = siteOf(domain);
  if (!site) return "pass";
  const senders = await listAliasSenders(db, f.aliasId);
  const match = senders.find((s) => sameSite(s.domain, site));

  if (match && RIGHTFUL.includes(match.status)) {
    await upsertSender(db, { aliasId: f.aliasId, domain: match.domain, status: match.status, source: match.source, authenticated: f.authenticated });
    return "rightful";
  }
  if (f.hasCode) {
    // A verification code is the owner signing up somewhere with this alias: never held,
    // never trashed. When the site proved who it is (aligned DKIM/SPF), it is rightful from
    // now on (unless the owner blocked it) — a bare "code 123456" in a stranger's mail must
    // not be a way to talk the firewall into trusting them.
    if (f.authenticated && match?.status !== "blocked") {
      await upsertSender(db, { aliasId: f.aliasId, domain: site, status: "owner", source: "otp", authenticated: f.authenticated, force: true });
    }
    return "pass";
  }
  if (match?.status === "blocked") {
    await upsertSender(db, { aliasId: f.aliasId, domain: match.domain, status: "blocked", source: match.source });
    return "trash";
  }
  if (f.filedByRule) return "pass";

  if (state === "learning") {
    const owners = senders.filter((s) => RIGHTFUL.includes(s.status)).length;
    if (f.authenticated && owners < MAX_LEARNED_OWNERS) {
      await ensureFirewallRow(db, f.aliasId);
      await upsertSender(db, { aliasId: f.aliasId, domain: site, status: "owner", source: "learned", authenticated: true, force: true });
      await db
        .prepare(`UPDATE alias_firewall SET learn_until = COALESCE(learn_until, ?2), updated_at = ?3 WHERE alias_id = ?1`)
        .bind(f.aliasId, new Date(Date.now() + LEARN_WINDOW_MS).toISOString(), nowIso())
        .run();
      return "rightful";
    }
    return "pass";
  }

  if (await isKnownToOwner(db, f, f.senderKey)) return "pass";
  await upsertSender(db, { aliasId: f.aliasId, domain: site, status: "foreign", source: "seen", authenticated: f.authenticated });
  return "hold";
}

/** Writes a hold or a trash onto the message, only while it is still in its rules stage. */
export async function applyFirewallOutcome(db: D1Database, messageId: string, outcome: FirewallOutcome): Promise<boolean> {
  if (outcome === "pass" || outcome === "rightful") return false;
  const res =
    outcome === "hold"
      ? await db
          .prepare(
            `UPDATE messages SET screener_state = 'pending', firewall_hold = 'held'
              WHERE id = ?1 AND ingest_status = 'RULES_PENDING'`,
          )
          .bind(messageId)
          .run()
      : await db
          .prepare(
            `UPDATE messages SET firewall_hold = 'blocked', trashed_at = COALESCE(trashed_at, ?2)
              WHERE id = ?1 AND ingest_status = 'RULES_PENDING'`,
          )
          .bind(messageId, nowIso())
          .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

const HELD_SQL = `m.firewall_hold = 'held' AND m.screener_state = 'pending' AND m.trashed_at IS NULL AND m.is_spam = 0`;

interface HeldRow {
  id: string;
  alias_id: string;
  sender_key: string;
  header_from: string | null;
  subject: string | null;
  preview: string | null;
  received_at: string;
  is_read: number;
}

/** Every alias lane with mail waiting in it, newest first. */
export async function listLeakLanes(db: D1Database, laneLimit = 50): Promise<FirewallLanes> {
  const [held, totals] = await db.batch([
    db
      .prepare(
        `WITH ranked AS (
           SELECT m.id, m.alias_id, m.sender_key, m.header_from, m.subject, m.preview, m.received_at, m.is_read,
                  ROW_NUMBER() OVER (PARTITION BY m.alias_id, m.sender_key ORDER BY m.received_at DESC, m.id DESC) AS rn,
                  COUNT(*) OVER (PARTITION BY m.alias_id, m.sender_key) AS n
             FROM messages m
            WHERE ${HELD_SQL} AND m.alias_id IS NOT NULL AND m.sender_key IS NOT NULL AND ${visibleMessageSql()}
         )
         SELECT id, alias_id, sender_key, header_from, subject, preview, received_at, is_read, n FROM ranked
          WHERE rn <= 3 ORDER BY received_at DESC, id DESC LIMIT 2000`,
      ),
    db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE ${HELD_SQL} AND ${visibleMessageSql()}`),
  ]);
  const rows = (held?.results ?? []) as (HeldRow & { n: number })[];
  const totalHeld = Number(((totals?.results?.[0] ?? {}) as { n?: number }).n ?? 0);

  // alias → site → sender group
  const byAlias = new Map<string, Map<string, FirewallLaneSender & { counted: Set<string> }>>();
  const order: string[] = [];
  for (const r of rows) {
    const site = siteOf(senderDomainOfAddress(r.sender_key)) ?? senderDomainOfAddress(r.sender_key);
    let lanes = byAlias.get(r.alias_id);
    if (!lanes) {
      lanes = new Map();
      byAlias.set(r.alias_id, lanes);
      order.push(r.alias_id);
    }
    let g = lanes.get(site);
    if (!g) {
      g = { domain: site, sender: r.sender_key, name: senderNameOf(r.header_from), count: 0, latestAt: r.received_at, messages: [], counted: new Set() };
      lanes.set(site, g);
    }
    if (!g.counted.has(r.sender_key)) {
      g.counted.add(r.sender_key);
      g.count += Number(r.n);
    }
    if (g.messages.length < 3) {
      g.messages.push({ id: r.id, subject: r.subject, preview: r.preview, receivedAt: r.received_at, isRead: r.is_read === 1 });
    }
  }

  const lanes: FirewallLane[] = [];
  for (const aliasId of order.slice(0, laneLimit)) {
    const alias = await db
      .prepare(`SELECT a.address, a.label, f.made_for, f.burned_at FROM aliases a LEFT JOIN alias_firewall f ON f.alias_id = a.id WHERE a.id = ?1`)
      .bind(aliasId)
      .first<{ address: string; label: string | null; made_for: string | null; burned_at: string | null }>();
    if (!alias) continue;
    const owners = (await listAliasSenders(db, aliasId)).filter((s) => RIGHTFUL.includes(s.status)).map((s) => s.domain);
    const senders = [...(byAlias.get(aliasId)?.values() ?? [])].map(({ counted: _c, ...s }) => s);
    lanes.push({
      aliasId,
      address: alias.address,
      label: alias.label,
      madeFor: alias.made_for,
      owners: [...new Set(alias.made_for ? [alias.made_for, ...owners] : owners)].slice(0, 6),
      burned: !!alias.burned_at,
      senders,
      held: senders.reduce((n, s) => n + s.count, 0),
    });
  }
  return { lanes, totalHeld };
}

/** Held (or firewall-moved) messages of one alias from one site, by id. */
async function firewallMessagesFrom(
  db: D1Database,
  aliasId: string,
  site: string,
  holds: readonly string[],
): Promise<{ id: string; firewall_hold: string }[]> {
  const marks = holds.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT m.id, m.sender_key, m.firewall_hold FROM messages m
        WHERE m.alias_id = ?1 AND m.firewall_hold IN (${marks}) AND m.sender_key IS NOT NULL
        LIMIT 5000`,
    )
    .bind(aliasId, ...holds)
    .all<{ id: string; sender_key: string; firewall_hold: string }>();
  return (results ?? []).filter((r) => sameSite(senderDomainOfAddress(r.sender_key), site));
}

async function updateByIds(db: D1Database, ids: string[], setSql: string, extra: unknown[] = []): Promise<void> {
  for (let i = 0; i < ids.length; i += 80) {
    const slice = ids.slice(i, i + 80);
    const marks = slice.map((_, j) => `?${j + 1 + extra.length}`).join(", ");
    await db.prepare(`UPDATE messages SET ${setSql} WHERE id IN (${marks})`).bind(...extra, ...slice).run();
  }
}

/**
 * The owner's call on one stranger in an alias's lane: "allow" lets that site write to this
 * alias from now on and moves what it sent into the inbox; "block" sends it to Trash on this
 * alias (recoverable, never deleted). Either can be undone.
 */
export async function decideLaneSender(
  db: D1Database,
  aliasId: string,
  domainInput: string,
  decision: "allow" | "block",
): Promise<{ domain: string; moved: number }> {
  const site = siteOf(domainInput);
  if (!site) throw notFound("Not a sender domain");
  if (!(await getAliasById(db, aliasId))) throw notFound("Alias not found");
  const existing = (await listAliasSenders(db, aliasId)).find((s) => sameSite(s.domain, site));
  await ensureFirewallRow(db, aliasId);
  await upsertSender(db, {
    aliasId,
    domain: existing?.domain ?? site,
    status: decision === "allow" ? "allowed" : "blocked",
    source: "user",
    count: 0,
    force: true,
  });
  const held = await firewallMessagesFrom(db, aliasId, site, ["held"]);
  const ids = held.map((r) => r.id);
  if (decision === "allow") {
    await updateByIds(db, ids, `screener_state = NULL, firewall_hold = 'released'`);
  } else {
    await updateByIds(db, ids, `screener_state = NULL, firewall_hold = 'blocked', trashed_at = COALESCE(trashed_at, ?1)`, [nowIso()]);
  }
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { domain: existing?.domain ?? site, moved: ids.length };
}

/** Takes the owner's lane decision back: the site is a stranger again and its mail goes back to the lane. */
export async function undoLaneSender(db: D1Database, aliasId: string, domainInput: string): Promise<{ domain: string; moved: number }> {
  const site = siteOf(domainInput);
  if (!site) throw notFound("Not a sender domain");
  const existing = (await listAliasSenders(db, aliasId)).find(
    (s) => sameSite(s.domain, site) && s.source === "user" && (s.status === "allowed" || s.status === "blocked"),
  );
  if (!existing) return { domain: site, moved: 0 };
  await db
    .prepare(`UPDATE alias_senders SET status = 'foreign', source = 'seen' WHERE id = ?1`)
    .bind(existing.id)
    .run();
  const moved = await firewallMessagesFrom(db, aliasId, site, [existing.status === "allowed" ? "released" : "blocked"]);
  const ids = moved.map((r) => r.id);
  await updateByIds(
    db,
    ids,
    existing.status === "allowed"
      ? `screener_state = 'pending', firewall_hold = 'held'`
      : `screener_state = 'pending', firewall_hold = 'held', trashed_at = NULL`,
  );
  await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  return { domain: existing.domain, moved: ids.length };
}

/** Forgets a site on an alias (an owner the owner no longer wants there). Its next mail is a stranger's. */
export async function removeAliasSender(db: D1Database, aliasId: string, domainInput: string): Promise<boolean> {
  const site = siteOf(domainInput);
  if (!site) return false;
  const rows = (await listAliasSenders(db, aliasId)).filter((s) => sameSite(s.domain, site));
  for (const r of rows) await db.prepare(`DELETE FROM alias_senders WHERE id = ?1`).bind(r.id).run();
  const fw = await getFirewallRow(db, aliasId);
  if (fw?.made_for && sameSite(fw.made_for, site)) {
    await db.prepare(`UPDATE alias_firewall SET made_for = NULL, updated_at = ?2 WHERE alias_id = ?1`).bind(aliasId, nowIso()).run();
  }
  return rows.length > 0;
}

async function heldCount(db: D1Database, aliasId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.alias_id = ?1 AND ${HELD_SQL}`)
    .bind(aliasId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

function toSender(r: SenderRow): FirewallSender {
  return {
    domain: r.domain,
    status: r.status,
    source: r.source,
    authenticated: r.authenticated === 1,
    messageCount: Number(r.message_count),
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
  };
}

function scoreOf(state: ReturnType<typeof firewallState>, senders: SenderRow[], held: number, madeFor: string | null) {
  return firewallScore({
    state,
    foreign: senders.filter((s) => s.status === "foreign").length,
    blocked: senders.filter((s) => s.status === "blocked").length,
    held,
    owners: senders.filter((s) => RIGHTFUL.includes(s.status)).length + (madeFor ? 1 : 0),
  });
}

async function aliasRef(db: D1Database, id: string | null): Promise<{ id: string; address: string } | null> {
  if (!id) return null;
  const row = await db.prepare(`SELECT id, address FROM aliases WHERE id = ?1`).bind(id).first<{ id: string; address: string }>();
  return row ?? null;
}

export async function getAliasFirewall(db: D1Database, aliasId: string): Promise<AliasFirewall> {
  const alias = await getAliasById(db, aliasId);
  if (!alias) throw notFound("Alias not found");
  const row = await getFirewallRow(db, aliasId);
  const state = firewallState(configOf(row));
  const senders = await listAliasSenders(db, aliasId);
  const held = await heldCount(db, aliasId);
  return {
    aliasId,
    address: alias.address,
    enabled: row ? row.enabled === 1 : true,
    state,
    madeFor: row?.made_for ?? null,
    learnUntil: state === "learning" ? (row?.learn_until ?? null) : null,
    burnedAt: row?.burned_at ?? null,
    replacedBy: await aliasRef(db, row?.replaced_by ?? null),
    replaces: await aliasRef(db, row?.replaces ?? null),
    senders: senders.map(toSender),
    score: scoreOf(state, senders, held, row?.made_for ?? null),
  };
}

/** One chip per alias for the alias list, in one pass over the firewall tables. */
export async function listFirewallSummaries(db: D1Database): Promise<AliasFirewallSummary[]> {
  const [fw, senders, held] = await db.batch([
    db.prepare(`SELECT * FROM alias_firewall`),
    db.prepare(`SELECT alias_id, domain, status, message_count FROM alias_senders ORDER BY message_count DESC`),
    db.prepare(`SELECT m.alias_id, COUNT(*) AS n FROM messages m WHERE ${HELD_SQL} AND m.alias_id IS NOT NULL GROUP BY m.alias_id`),
  ]);
  const heldBy = new Map(((held?.results ?? []) as { alias_id: string; n: number }[]).map((r) => [r.alias_id, Number(r.n)]));
  const sendersBy = new Map<string, SenderRow[]>();
  for (const s of (senders?.results ?? []) as SenderRow[]) {
    const list = sendersBy.get(s.alias_id) ?? [];
    list.push(s);
    sendersBy.set(s.alias_id, list);
  }
  const ids = new Set<string>([...sendersBy.keys(), ...((fw?.results ?? []) as FirewallRow[]).map((r) => r.alias_id)]);
  const rowBy = new Map(((fw?.results ?? []) as FirewallRow[]).map((r) => [r.alias_id, r]));
  return [...ids].map((aliasId) => {
    const row = rowBy.get(aliasId) ?? null;
    const state = firewallState(configOf(row));
    const list = sendersBy.get(aliasId) ?? [];
    const owners = list.filter((s) => RIGHTFUL.includes(s.status)).map((s) => s.domain);
    return {
      aliasId,
      state,
      madeFor: row?.made_for ?? null,
      owners: [...new Set(row?.made_for ? [row.made_for, ...owners] : owners)].slice(0, 4),
      score: scoreOf(state, list, heldBy.get(aliasId) ?? 0, row?.made_for ?? null),
    };
  });
}

/** Switch the firewall for one alias, and/or say which site it was made for. */
export async function updateAliasFirewall(
  db: D1Database,
  aliasId: string,
  patch: { enabled?: boolean; madeFor?: string | null },
): Promise<void> {
  if (!(await getAliasById(db, aliasId))) throw notFound("Alias not found");
  await ensureFirewallRow(db, aliasId);
  const now = nowIso();
  if (patch.enabled !== undefined) {
    await db.prepare(`UPDATE alias_firewall SET enabled = ?2, updated_at = ?3 WHERE alias_id = ?1`).bind(aliasId, patch.enabled ? 1 : 0, now).run();
    if (!patch.enabled) {
      // Off means nothing is held: what is waiting goes to the inbox (it can still be read
      // from the alias's history). Mail the owner sent to Trash stays there.
      const { results } = await db
        .prepare(`SELECT id FROM messages WHERE alias_id = ?1 AND firewall_hold = 'held'`)
        .bind(aliasId)
        .all<{ id: string }>();
      const ids = (results ?? []).map((r) => r.id);
      await updateByIds(db, ids, `screener_state = NULL, firewall_hold = 'released'`);
      await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
    }
  }
  if (patch.madeFor !== undefined) {
    const before = await getFirewallRow(db, aliasId);
    if (before?.made_for && before.made_for !== patch.madeFor) {
      await db
        .prepare(`DELETE FROM alias_senders WHERE alias_id = ?1 AND domain = ?2 AND source = 'declared'`)
        .bind(aliasId, before.made_for)
        .run();
    }
    // Naming the site arms an alias that has not started learning: the owner just said who
    // it is for. A learning window already running is left to finish.
    await db
      .prepare(
        `UPDATE alias_firewall SET made_for = ?2, updated_at = ?3,
           learn_until = CASE WHEN ?2 IS NOT NULL AND learn_until IS NULL THEN ?3 ELSE learn_until END
         WHERE alias_id = ?1`,
      )
      .bind(aliasId, patch.madeFor, now)
      .run();
    if (patch.madeFor) {
      await upsertSender(db, { aliasId, domain: patch.madeFor, status: "owner", source: "declared", count: 0, force: true });
    }
  }
}

async function uniqueLocalPart(db: D1Database, domainId: string, prefix: string): Promise<string> {
  for (let i = 0; i < 24; i += 1) {
    const candidate = prefix ? `${prefix}-${randomLocalPart(6)}` : randomLocalPart(8);
    if (!isValidLocalPart(candidate)) continue;
    if (!(await aliasExists(db, domainId, candidate))) return candidate;
  }
  throw conflict("Could not generate a unique replacement address — please retry");
}

/**
 * "Đốt & thay": the alias stops receiving (the inbound handler refuses mail to a non-ACTIVE
 * alias at SMTP, so the sender gets a bounce) and a fresh address on the same domain takes
 * its place, carrying its label, notes and rightful senders. Nothing is deleted: the old
 * alias's mail, including anything still in its lane, stays where it is, and the burn can
 * be undone.
 */
export async function burnAndReplace(db: D1Database, aliasId: string): Promise<FirewallBurnResult> {
  const alias = await getAliasById(db, aliasId);
  if (!alias) throw notFound("Alias not found");
  const before = await getFirewallRow(db, aliasId);
  if (before?.burned_at) throw conflict("This alias was already burned", { replacedBy: before.replaced_by });
  const domain = await getDomainById(db, alias.domainId);
  if (!domain) throw notFound("Domain not found");

  const madeFor = before?.made_for ?? null;
  const local = await uniqueLocalPart(db, alias.domainId, replacementPrefix(madeFor, alias.localPart));
  const replacement = await createAlias(db, {
    domainId: alias.domainId,
    domainName: domain.name,
    localPart: local,
    label: alias.label,
  });
  if (alias.notes || alias.pinned) {
    await updateAlias(db, replacement.id, { ...(alias.notes ? { notes: alias.notes } : {}), ...(alias.pinned ? { pinned: true } : {}) });
  }

  const senders = await listAliasSenders(db, aliasId);
  const rightful = senders.filter((s) => RIGHTFUL.includes(s.status));
  const blocked = senders.filter((s) => s.status === "blocked");
  const now = nowIso();
  // The new alias knows who it is for from day one: armed at once when it has rightful
  // senders, still learning when the old one never learned any.
  await db
    .prepare(
      `INSERT INTO alias_firewall (alias_id, enabled, made_for, learn_until, replaces, updated_at)
       VALUES (?1, 1, ?2, ?3, ?4, ?5)`,
    )
    .bind(replacement.id, madeFor, rightful.length > 0 || madeFor ? now : null, aliasId, now)
    .run();
  for (const s of [...rightful, ...blocked]) {
    await upsertSender(db, {
      aliasId: replacement.id,
      domain: s.domain,
      status: s.status === "blocked" ? "blocked" : "owner",
      source: "inherited",
      authenticated: s.authenticated === 1,
      count: 0,
      force: true,
    });
  }
  if (madeFor) {
    await upsertSender(db, { aliasId: replacement.id, domain: madeFor, status: "owner", source: "declared", count: 0, force: true });
  }

  await ensureFirewallRow(db, aliasId);
  await db
    .prepare(`UPDATE alias_firewall SET burned_at = ?2, replaced_by = ?3, updated_at = ?2 WHERE alias_id = ?1`)
    .bind(aliasId, now, replacement.id)
    .run();
  await setAliasStatus(db, aliasId, AliasStatus.Disabled);

  const sites = [...new Set([...(madeFor ? [madeFor] : []), ...rightful.map((s) => siteOf(s.domain) ?? s.domain)])];
  return {
    burned: { id: aliasId, address: alias.address },
    replacement: { id: replacement.id, address: replacement.address },
    sitesToUpdate: sites,
    held: await heldCount(db, aliasId),
  };
}

/** Undoes a burn: the old alias receives again. The replacement stays (it may already be in use). */
export async function unburnAlias(db: D1Database, aliasId: string): Promise<{ restored: boolean }> {
  const row = await getFirewallRow(db, aliasId);
  if (!row?.burned_at) return { restored: false };
  await db.prepare(`UPDATE alias_firewall SET burned_at = NULL, updated_at = ?2 WHERE alias_id = ?1`).bind(aliasId, nowIso()).run();
  await setAliasStatus(db, aliasId, AliasStatus.Active);
  return { restored: true };
}

/** True when this address belongs to an alias the owner burned (for the SMTP reject log). */
export async function isBurnedAddress(db: D1Database, address: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM aliases a JOIN alias_firewall f ON f.alias_id = a.id
        WHERE a.address = ?1 AND f.burned_at IS NOT NULL LIMIT 1`,
    )
    .bind(address.toLowerCase())
    .first<{ x: number }>();
  return !!row;
}
