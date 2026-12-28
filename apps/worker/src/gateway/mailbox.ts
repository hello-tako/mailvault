/**
 * How one alias's mail looks to an IMAP client.
 *
 * Mailboxes are views over `messages`, never copies:
 *   INBOX    received, not archived, not trashed, not spam, not snoozed, not held by the Screener
 *   Sent     sent from this alias, not trashed
 *   Archive  received and archived (MailVault "Đã lưu"), not trashed, not spam
 *   Trash    trashed (30-day reversible Trash)
 *   Junk     spam, not trashed
 *   label:X  carries label X, not trashed, not spam (Gmail-style: also visible in INBOX/Archive)
 *
 * UIDs: `imap_uids` gives each (alias, mailbox, message) a UID the first time the message is seen
 * there; `imap_mailboxes.uidnext` only ever grows, so a UID is never reused, and uidvalidity is
 * fixed when the mailbox row is created. Reconcile is the only writer: it drops rows for mail
 * that left the view and appends rows for mail that entered it, in one D1 batch (one transaction).
 *
 * Flags: \Seen = messages.is_read, \Flagged = messages.starred — the same bits the web app shows.
 * \Answered, $Forwarded, \Draft and \Deleted live in imap_message_flags.
 */
import { bumpMessagesSync } from "../db/sync";
import { visibleMessageSql } from "../db/visibility";
import {
  ftsMatch,
  moveMessagesToTrash,
  restoreMessagesFromTrash,
  setFlag,
  setMessagesSpam,
} from "../db/messages";
import { requestMessagesDeletion } from "../db/deletions";
import { nowIso } from "../lib/util";

export const SYSTEM_MAILBOXES = ["INBOX", "Sent", "Archive", "Trash", "Junk"] as const;
export type SystemMailbox = (typeof SYSTEM_MAILBOXES)[number];

export const FLAG_SEEN = 1;
export const FLAG_FLAGGED = 2;
export const FLAG_ANSWERED = 4;
export const FLAG_FORWARDED = 8;
export const FLAG_DRAFT = 16;
export const FLAG_DELETED = 32;
/** Bits stored in imap_message_flags (the rest live on `messages`). */
export const EXTRA_FLAG_MASK = FLAG_ANSWERED | FLAG_FORWARDED | FLAG_DRAFT | FLAG_DELETED;

/** Re-run a full reconcile at least this often even when sync_log says nothing moved. */
const RECONCILE_MAX_AGE_MS = 5 * 60_000;
const ID_CHUNK = 80;

export interface MailboxInfo {
  key: string;
  /** Display name, UTF-8. The gateway encodes it (modified UTF-7) for the wire. */
  name: string;
  specialUse: string | null;
  labelId: string | null;
}

interface Frag {
  sql: string;
  params: unknown[];
}

let screenerColumnKnown: boolean | null = null;

/** The Screener (migration 0041 on another branch) adds messages.screener_state; held mail stays out. */
async function hasScreenerColumn(db: D1Database): Promise<boolean> {
  if (screenerColumnKnown !== null) return screenerColumnKnown;
  try {
    const { results } = await db.prepare(`PRAGMA table_info(messages)`).all<{ name: string }>();
    screenerColumnKnown = (results ?? []).some((r) => r.name === "screener_state");
  } catch {
    screenerColumnKnown = false;
  }
  return screenerColumnKnown;
}

/** Test hook: forget the cached schema probe. */
export function resetMailboxSchemaCache(): void {
  screenerColumnKnown = null;
}

export async function listMailboxInfos(db: D1Database): Promise<MailboxInfo[]> {
  const system: MailboxInfo[] = [
    { key: "INBOX", name: "INBOX", specialUse: null, labelId: null },
    { key: "Sent", name: "Sent", specialUse: "\\Sent", labelId: null },
    { key: "Archive", name: "Archive", specialUse: "\\Archive", labelId: null },
    { key: "Trash", name: "Trash", specialUse: "\\Trash", labelId: null },
    { key: "Junk", name: "Junk", specialUse: "\\Junk", labelId: null },
  ];
  const { results } = await db
    .prepare(`SELECT id, name FROM labels ORDER BY name COLLATE NOCASE ASC LIMIT 500`)
    .all<{ id: string; name: string }>();
  const labels = (results ?? [])
    .map((l) => ({
      key: `label:${l.id}`,
      // "/" is the hierarchy delimiter; a label name never introduces a level of its own.
      name: `Labels/${l.name.replace(/[/\r\n\t\\"]/g, " ").trim() || l.id}`,
      specialUse: null,
      labelId: l.id,
    }))
    .filter((l, i, all) => all.findIndex((o) => o.name.toLowerCase() === l.name.toLowerCase()) === i);
  return [...system, ...labels];
}

export async function resolveMailbox(db: D1Database, key: string): Promise<MailboxInfo | null> {
  if ((SYSTEM_MAILBOXES as readonly string[]).includes(key)) {
    return (await listMailboxInfos(db)).find((m) => m.key === key) ?? null;
  }
  if (!key.startsWith("label:")) return null;
  const id = key.slice(6);
  const row = await db.prepare(`SELECT id, name FROM labels WHERE id = ?`).bind(id).first<{ id: string; name: string }>();
  if (!row) return null;
  return { key, name: `Labels/${row.name}`, specialUse: null, labelId: row.id };
}

/** WHERE fragment (on alias `m`) selecting the messages that are in `mailbox` for `aliasId`. */
export async function membership(db: D1Database, aliasId: string, mailbox: MailboxInfo): Promise<Frag> {
  const screener = (await hasScreenerColumn(db))
    ? ` AND (m.screener_state IS NULL OR m.screener_state = 'allowed')`
    : "";
  const base = `m.alias_id = ? AND ${visibleMessageSql("m")} AND (m.ingest_status IS NULL OR m.ingest_status = 'COMMITTED')`;
  const now = nowIso();
  switch (mailbox.key) {
    case "INBOX":
      return {
        sql: `${base} AND m.direction = 'IN' AND m.archived = 0 AND m.trashed_at IS NULL AND m.is_spam = 0
              AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?)${screener}`,
        params: [aliasId, now],
      };
    case "Sent":
      return { sql: `${base} AND m.direction = 'OUT' AND m.trashed_at IS NULL`, params: [aliasId] };
    case "Archive":
      return {
        sql: `${base} AND m.direction = 'IN' AND m.archived = 1 AND m.trashed_at IS NULL AND m.is_spam = 0${screener}`,
        params: [aliasId],
      };
    case "Trash":
      return { sql: `${base} AND m.trashed_at IS NOT NULL`, params: [aliasId] };
    case "Junk":
      return { sql: `${base} AND m.is_spam = 1 AND m.trashed_at IS NULL`, params: [aliasId] };
    default:
      return {
        sql: `${base} AND m.trashed_at IS NULL AND m.is_spam = 0${screener}
              AND EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ?)`,
        params: [aliasId, mailbox.labelId],
      };
  }
}

/** The global change cursor: every flag, move, arrival and delete writes a sync_log row. */
export async function currentChangeSeq(db: D1Database): Promise<number> {
  try {
    const row = await db
      .prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'sync_log'`)
      .first<{ seq: number }>();
    if (row && Number.isFinite(Number(row.seq))) return Number(row.seq);
  } catch {
    // sqlite_sequence may be unreadable on some D1 builds; MAX(seq) is the fallback.
  }
  const row = await db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_log`).first<{ seq: number }>();
  return Number(row?.seq ?? 0);
}

export interface MailboxState {
  key: string;
  uidvalidity: number;
  uidnext: number;
}

interface MailboxRow {
  alias_id: string;
  mailbox_key: string;
  uidvalidity: number;
  uidnext: number;
  synced_seq: number;
  updated_at: string;
}

/** A fixed, non-zero 32-bit uidvalidity: seconds since 2020, so a recreated row is always newer. */
function freshUidValidity(): number {
  const v = Math.floor((Date.now() - Date.UTC(2020, 0, 1)) / 1000);
  return Math.max(1, v % 0xffffffff);
}

async function ensureMailboxRow(db: D1Database, aliasId: string, key: string): Promise<MailboxRow> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT OR IGNORE INTO imap_mailboxes (alias_id, mailbox_key, uidvalidity, uidnext, synced_seq, created_at, updated_at)
       VALUES (?, ?, ?, 1, -1, ?, ?)`,
    )
    .bind(aliasId, key, freshUidValidity(), now, now)
    .run();
  const row = await db
    .prepare(`SELECT * FROM imap_mailboxes WHERE alias_id = ? AND mailbox_key = ?`)
    .bind(aliasId, key)
    .first<MailboxRow>();
  return row!;
}

/**
 * Bring imap_uids in line with the mailbox's current membership. Cheap when nothing changed
 * (one read): skipped while sync_log has not moved and the last full pass is recent.
 */
export async function reconcileMailbox(
  db: D1Database,
  aliasId: string,
  mailbox: MailboxInfo,
  opts: { seq?: number; force?: boolean } = {},
): Promise<MailboxState> {
  const seq = opts.seq ?? (await currentChangeSeq(db));
  const row = await ensureMailboxRow(db, aliasId, mailbox.key);
  const fresh = Date.now() - Date.parse(row.updated_at) < RECONCILE_MAX_AGE_MS;
  if (!opts.force && row.synced_seq === seq && fresh) {
    return { key: mailbox.key, uidvalidity: row.uidvalidity, uidnext: row.uidnext };
  }
  const member = await membership(db, aliasId, mailbox);
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `DELETE FROM imap_uids WHERE alias_id = ? AND mailbox_key = ?
            AND message_id NOT IN (SELECT m.id FROM messages m WHERE ${member.sql})`,
      )
      .bind(aliasId, mailbox.key, ...member.params),
    db
      .prepare(
        `INSERT OR IGNORE INTO imap_uids (alias_id, mailbox_key, uid, message_id, created_at)
         SELECT ?, ?,
                (SELECT uidnext FROM imap_mailboxes WHERE alias_id = ? AND mailbox_key = ?)
                  + ROW_NUMBER() OVER (ORDER BY m.received_at ASC, m.id ASC) - 1,
                m.id, ?
           FROM messages m
          WHERE ${member.sql}
            AND NOT EXISTS (SELECT 1 FROM imap_uids u
                             WHERE u.alias_id = ? AND u.mailbox_key = ? AND u.message_id = m.id)`,
      )
      .bind(aliasId, mailbox.key, aliasId, mailbox.key, now, ...member.params, aliasId, mailbox.key),
    db
      .prepare(
        `UPDATE imap_mailboxes
            SET uidnext = MAX(uidnext, COALESCE((SELECT MAX(uid) + 1 FROM imap_uids WHERE alias_id = ? AND mailbox_key = ?), 1)),
                synced_seq = ?, updated_at = ?
          WHERE alias_id = ? AND mailbox_key = ?`,
      )
      .bind(aliasId, mailbox.key, seq, now, aliasId, mailbox.key),
  ]);
  const after = await db
    .prepare(`SELECT uidvalidity, uidnext FROM imap_mailboxes WHERE alias_id = ? AND mailbox_key = ?`)
    .bind(aliasId, mailbox.key)
    .first<{ uidvalidity: number; uidnext: number }>();
  return { key: mailbox.key, uidvalidity: Number(after!.uidvalidity), uidnext: Number(after!.uidnext) };
}

const FLAGS_SQL = `(m.is_read * ${FLAG_SEEN}) + (m.starred * ${FLAG_FLAGGED}) + COALESCE(f.flags, 0)`;

/** Every (uid, flags) in the mailbox, ascending — what SELECT, NOOP and IDLE diff against. */
export async function listUidFlags(
  db: D1Database,
  aliasId: string,
  key: string,
): Promise<Array<[number, number]>> {
  const { results } = await db
    .prepare(
      `SELECT u.uid AS uid, ${FLAGS_SQL} AS flags
         FROM imap_uids u
         JOIN messages m ON m.id = u.message_id
         LEFT JOIN imap_message_flags f ON f.message_id = u.message_id
        WHERE u.alias_id = ? AND u.mailbox_key = ?
        ORDER BY u.uid ASC`,
    )
    .bind(aliasId, key)
    .all<{ uid: number; flags: number }>();
  return (results ?? []).map((r) => [Number(r.uid), Number(r.flags)]);
}

export interface MessageMeta {
  uid: number;
  messageId: string;
  size: number;
  internalDate: string;
  flags: number;
  rawKey: string;
}

/** Metadata for a set of UIDs (bounded by the caller). */
export async function getMessageMetas(
  db: D1Database,
  aliasId: string,
  key: string,
  uids: number[],
): Promise<MessageMeta[]> {
  const out: MessageMeta[] = [];
  for (let i = 0; i < uids.length; i += ID_CHUNK) {
    const slice = uids.slice(i, i + ID_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT u.uid AS uid, m.id AS id, m.raw_size AS size, m.received_at AS received_at,
                m.raw_r2_key AS raw_key, ${FLAGS_SQL} AS flags
           FROM imap_uids u
           JOIN messages m ON m.id = u.message_id
           LEFT JOIN imap_message_flags f ON f.message_id = u.message_id
          WHERE u.alias_id = ? AND u.mailbox_key = ? AND u.uid IN (${slice.map(() => "?").join(",")})
          ORDER BY u.uid ASC`,
      )
      .bind(aliasId, key, ...slice)
      .all<{ uid: number; id: string; size: number; received_at: string; raw_key: string; flags: number }>();
    for (const r of results ?? []) {
      out.push({
        uid: Number(r.uid),
        messageId: r.id,
        size: Number(r.size),
        internalDate: r.received_at,
        flags: Number(r.flags),
        rawKey: r.raw_key,
      });
    }
  }
  return out;
}

async function messageIdsForUids(
  db: D1Database,
  aliasId: string,
  key: string,
  uids: number[],
): Promise<Array<{ uid: number; id: string; direction: string }>> {
  const out: Array<{ uid: number; id: string; direction: string }> = [];
  for (let i = 0; i < uids.length; i += ID_CHUNK) {
    const slice = uids.slice(i, i + ID_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT u.uid AS uid, u.message_id AS id, m.direction AS direction FROM imap_uids u JOIN messages m ON m.id = u.message_id
          WHERE u.alias_id = ? AND u.mailbox_key = ? AND u.uid IN (${slice.map(() => "?").join(",")})`,
      )
      .bind(aliasId, key, ...slice)
      .all<{ uid: number; id: string; direction: string }>();
    out.push(...(results ?? []).map((r) => ({ uid: Number(r.uid), id: r.id, direction: r.direction })));
  }
  return out;
}

async function setExtraFlags(db: D1Database, ids: string[], mask: number, mode: "add" | "remove" | "set"): Promise<void> {
  if (ids.length === 0) return;
  const now = nowIso();
  const stmts = ids.map((id) => {
    if (mode === "add") {
      return db
        .prepare(
          `INSERT INTO imap_message_flags (message_id, flags, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET flags = flags | excluded.flags, updated_at = excluded.updated_at`,
        )
        .bind(id, mask, now);
    }
    if (mode === "remove") {
      return db
        .prepare(`UPDATE imap_message_flags SET flags = flags & ~?, updated_at = ? WHERE message_id = ?`)
        .bind(mask, now, id);
    }
    return db
      .prepare(
        `INSERT INTO imap_message_flags (message_id, flags, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET flags = excluded.flags, updated_at = excluded.updated_at`,
      )
      .bind(id, mask & EXTRA_FLAG_MASK, now);
  });
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
}

/** STORE: add, remove or replace flags on UIDs of this mailbox. Returns the new flags. */
export async function storeFlags(
  db: D1Database,
  aliasId: string,
  key: string,
  uids: number[],
  mode: "add" | "remove" | "set",
  flags: number,
): Promise<Array<[number, number]>> {
  const rows = await messageIdsForUids(db, aliasId, key, uids);
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return [];
  const want = (bit: number): 0 | 1 | null => {
    if (mode === "set") return flags & bit ? 1 : 0;
    if (!(flags & bit)) return null;
    return mode === "add" ? 1 : 0;
  };
  const seen = want(FLAG_SEEN);
  if (seen !== null) await setFlag(db, ids, "is_read", seen);
  const flagged = want(FLAG_FLAGGED);
  if (flagged !== null) await setFlag(db, ids, "starred", flagged);
  const extra = flags & EXTRA_FLAG_MASK;
  if (mode === "set" || extra) {
    await setExtraFlags(db, ids, extra, mode);
    // Extra-only changes do not go through setFlag; bump the cursor so other devices notice.
    if (seen === null && flagged === null) await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  }
  const metas = await getMessageMetas(db, aliasId, key, rows.map((r) => r.uid));
  return metas.map((m) => [m.uid, m.flags]);
}

async function addLabel(db: D1Database, ids: string[], labelId: string): Promise<void> {
  const now = nowIso();
  const stmts = ids.map((id) =>
    db
      .prepare(
        `INSERT INTO message_labels (message_id, label_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(message_id, label_id) DO NOTHING`,
      )
      .bind(id, labelId, now),
  );
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
}

async function removeLabel(db: D1Database, ids: string[], labelId: string): Promise<void> {
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const slice = ids.slice(i, i + ID_CHUNK);
    await db
      .prepare(`DELETE FROM message_labels WHERE label_id = ? AND message_id IN (${slice.map(() => "?").join(",")})`)
      .bind(labelId, ...slice)
      .run();
  }
}

export class MailboxOpError extends Error {
  constructor(
    readonly code: "CANNOT" | "NONEXISTENT" | "TRYCREATE",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Put messages into `target`, the way the matching MailVault action would. COPY and MOVE both
 * land here; MOVE additionally takes them out of `source` (`fromSource`).
 */
async function applyToTarget(
  db: D1Database,
  rows: Array<{ id: string; direction: string }>,
  target: MailboxInfo,
): Promise<void> {
  const ids = rows.map((r) => r.id);
  const incoming = rows.filter((r) => r.direction === "IN").map((r) => r.id);
  switch (target.key) {
    case "INBOX":
      if (incoming.length !== ids.length) throw new MailboxOpError("CANNOT", "Sent mail cannot be moved to INBOX");
      await restoreMessagesFromTrash(db, ids);
      await setMessagesSpam(db, ids, false);
      await setFlag(db, ids, "archived", 0);
      return;
    case "Archive":
      if (incoming.length !== ids.length) throw new MailboxOpError("CANNOT", "Sent mail cannot be archived");
      await restoreMessagesFromTrash(db, ids);
      await setMessagesSpam(db, ids, false);
      await setFlag(db, ids, "archived", 1);
      return;
    case "Trash":
      await moveMessagesToTrash(db, ids);
      await setExtraFlags(db, ids, FLAG_DELETED, "remove");
      return;
    case "Junk":
      if (incoming.length !== ids.length) throw new MailboxOpError("CANNOT", "Sent mail cannot be marked as junk");
      await setMessagesSpam(db, ids, true);
      return;
    case "Sent":
      if (incoming.length > 0) throw new MailboxOpError("CANNOT", "Only sent mail belongs in Sent");
      await restoreMessagesFromTrash(db, ids);
      return;
    default:
      await restoreMessagesFromTrash(db, ids);
      if (incoming.length > 0) await setMessagesSpam(db, incoming, false);
      await addLabel(db, ids, target.labelId!);
      await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  }
}

async function removeFromSource(
  db: D1Database,
  ids: string[],
  source: MailboxInfo,
  target: MailboxInfo,
): Promise<void> {
  if (source.labelId && source.labelId !== target.labelId) {
    await removeLabel(db, ids, source.labelId);
    await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  } else if (source.key === "INBOX" && target.labelId) {
    // Gmail semantics: moving out of the inbox into a label files it (archive + label).
    await setFlag(db, ids, "archived", 1);
  }
  // System → system moves are already exclusive: the target action took them out of source.
}

export async function copyOrMove(
  db: D1Database,
  aliasId: string,
  source: MailboxInfo,
  target: MailboxInfo,
  uids: number[],
  move: boolean,
): Promise<{ uidvalidity: number; mapping: Array<[number, number]> }> {
  const rows = await messageIdsForUids(db, aliasId, source.key, uids);
  if (rows.length > 0 && source.key !== target.key) {
    await applyToTarget(db, rows, target);
    if (move) await removeFromSource(db, rows.map((r) => r.id), source, target);
  }
  const seq = await currentChangeSeq(db);
  await reconcileMailbox(db, aliasId, source, { seq, force: true });
  const state = await reconcileMailbox(db, aliasId, target, { seq, force: true });
  const mapping: Array<[number, number]> = [];
  for (let i = 0; i < rows.length; i += ID_CHUNK) {
    const slice = rows.slice(i, i + ID_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT uid, message_id FROM imap_uids WHERE alias_id = ? AND mailbox_key = ?
            AND message_id IN (${slice.map(() => "?").join(",")})`,
      )
      .bind(aliasId, target.key, ...slice.map((r) => r.id))
      .all<{ uid: number; message_id: string }>();
    const byId = new Map((results ?? []).map((r) => [r.message_id, Number(r.uid)]));
    for (const r of slice) {
      const dst = byId.get(r.id);
      if (dst) mapping.push([r.uid, dst]);
    }
  }
  mapping.sort((a, b) => a[0] - b[0]);
  return { uidvalidity: state.uidvalidity, mapping };
}

/**
 * EXPUNGE: what "permanently remove the \Deleted ones" means here.
 *   label mailbox → the label comes off;  Trash → permanent deletion (only when allowPurge);
 *   anything else → moved to Trash (Gmail's behaviour, and reversible for 30 days).
 */
export async function expungeDeleted(
  db: D1Database,
  aliasId: string,
  mailbox: MailboxInfo,
  onlyUids: number[] | null,
  allowPurge: boolean,
): Promise<{ purged: number; moved: number }> {
  const { results } = await db
    .prepare(
      `SELECT u.uid AS uid, u.message_id AS id FROM imap_uids u
         JOIN imap_message_flags f ON f.message_id = u.message_id
        WHERE u.alias_id = ? AND u.mailbox_key = ? AND (f.flags & ?) <> 0`,
    )
    .bind(aliasId, mailbox.key, FLAG_DELETED)
    .all<{ uid: number; id: string }>();
  let rows = results ?? [];
  if (onlyUids) {
    const allow = new Set(onlyUids);
    rows = rows.filter((r) => allow.has(Number(r.uid)));
  }
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return { purged: 0, moved: 0 };
  if (mailbox.key === "Trash") {
    if (!allowPurge) {
      throw new MailboxOpError(
        "CANNOT",
        "Permanent deletion is only available in the MailVault web app; Trash empties itself after 30 days",
      );
    }
    const accepted = await requestMessagesDeletion(db, ids);
    if (accepted > 0) await bumpMessagesSync(db, ids, "delete").catch(() => undefined);
    await reconcileMailbox(db, aliasId, mailbox, { force: true });
    return { purged: accepted, moved: 0 };
  }
  if (mailbox.labelId) {
    await removeLabel(db, ids, mailbox.labelId);
    await setExtraFlags(db, ids, FLAG_DELETED, "remove");
    await bumpMessagesSync(db, ids, "upsert").catch(() => undefined);
  } else {
    await moveMessagesToTrash(db, ids);
    await setExtraFlags(db, ids, FLAG_DELETED, "remove");
  }
  await reconcileMailbox(db, aliasId, mailbox, { force: true });
  return { purged: 0, moved: ids.length };
}

export interface MailboxStatus extends MailboxInfo {
  uidvalidity: number;
  uidnext: number;
  messages: number;
  unseen: number;
}

export async function mailboxStatuses(db: D1Database, aliasId: string): Promise<MailboxStatus[]> {
  const infos = await listMailboxInfos(db);
  const seq = await currentChangeSeq(db);
  const out: MailboxStatus[] = [];
  for (const info of infos) {
    const state = await reconcileMailbox(db, aliasId, info, { seq });
    const counts = await db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END), 0) AS unseen
           FROM imap_uids u JOIN messages m ON m.id = u.message_id
          WHERE u.alias_id = ? AND u.mailbox_key = ?`,
      )
      .bind(aliasId, info.key)
      .first<{ n: number; unseen: number }>();
    out.push({ ...info, ...state, messages: Number(counts?.n ?? 0), unseen: Number(counts?.unseen ?? 0) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// SEARCH — the gateway parses IMAP SEARCH syntax into this tree; sequence numbers are already
// turned into UID ranges by the gateway, which owns the session's sequence map.

export type SearchNode =
  | { op: "all" }
  | { op: "flag"; flag: "seen" | "flagged" | "answered" | "deleted" | "draft"; not?: boolean }
  | { op: "uid"; ranges: Array<[number, number]> }
  | { op: "date"; field: "internal" | "sent"; cmp: "before" | "on" | "since"; date: string }
  | { op: "text"; field: "from" | "to" | "cc" | "bcc" | "subject" | "body" | "text"; value: string }
  | { op: "header"; name: string; value: string }
  | { op: "size"; cmp: "larger" | "smaller"; n: number }
  | { op: "not"; node: SearchNode }
  | { op: "or"; a: SearchNode; b: SearchNode }
  | { op: "and"; nodes: SearchNode[] }
  | { op: "none" };

const FLAG_BITS: Record<string, number> = {
  seen: FLAG_SEEN,
  flagged: FLAG_FLAGGED,
  answered: FLAG_ANSWERED,
  deleted: FLAG_DELETED,
  draft: FLAG_DRAFT,
};

function likeArg(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase()}%`;
}

function compileSearch(node: SearchNode, depth = 0): Frag {
  if (depth > 32) throw new MailboxOpError("CANNOT", "Search is nested too deeply");
  switch (node.op) {
    case "all":
      return { sql: "1", params: [] };
    case "none":
      return { sql: "0", params: [] };
    case "flag": {
      const bit = FLAG_BITS[node.flag]!;
      return { sql: `((${FLAGS_SQL}) & ${bit}) ${node.not ? "=" : "<>"} 0`, params: [] };
    }
    case "uid": {
      if (node.ranges.length === 0) return { sql: "0", params: [] };
      const parts = node.ranges.slice(0, 500).map(() => "(u.uid BETWEEN ? AND ?)");
      return { sql: `(${parts.join(" OR ")})`, params: node.ranges.slice(0, 500).flat() };
    }
    case "date": {
      const col = node.field === "internal" ? "m.received_at" : "COALESCE(m.header_date, m.received_at)";
      const day = node.date;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new MailboxOpError("CANNOT", "Bad search date");
      if (node.cmp === "before") return { sql: `substr(${col}, 1, 10) < ?`, params: [day] };
      if (node.cmp === "since") return { sql: `substr(${col}, 1, 10) >= ?`, params: [day] };
      return { sql: `substr(${col}, 1, 10) = ?`, params: [day] };
    }
    case "size":
      return { sql: `m.raw_size ${node.cmp === "larger" ? ">" : "<"} ?`, params: [node.n] };
    case "text": {
      const v = likeArg(node.value);
      switch (node.field) {
        case "from":
          return {
            sql: `(lower(COALESCE(m.header_from, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(m.envelope_from, '')) LIKE ? ESCAPE '\\')`,
            params: [v, v],
          };
        case "to":
          return {
            sql: `(lower(COALESCE(m.header_to, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(m.envelope_to, '')) LIKE ? ESCAPE '\\')`,
            params: [v, v],
          };
        case "cc":
          return { sql: `lower(COALESCE(m.cc, '')) LIKE ? ESCAPE '\\'`, params: [v] };
        case "bcc":
          return { sql: "0", params: [] };
        case "subject":
          return { sql: `lower(COALESCE(m.subject, '')) LIKE ? ESCAPE '\\'`, params: [v] };
        default: {
          const match = ftsMatch(node.value);
          const fts = match
            ? ` OR m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?)`
            : "";
          const base =
            node.field === "text"
              ? `lower(COALESCE(m.subject, '') || ' ' || COALESCE(m.header_from, '') || ' ' || COALESCE(m.header_to, '') || ' ' || COALESCE(m.preview, '')) LIKE ? ESCAPE '\\'`
              : `lower(COALESCE(m.preview, '')) LIKE ? ESCAPE '\\'`;
          return { sql: `(${base}${fts})`, params: match ? [v, match] : [v] };
        }
      }
    }
    case "header": {
      const name = node.name.toLowerCase();
      const v = likeArg(node.value);
      if (name === "message-id") return { sql: `lower(COALESCE(m.provider_message_id, '')) LIKE ? ESCAPE '\\'`, params: [likeArg(node.value.replace(/^<|>$/g, ""))] };
      if (name === "subject") return compileSearch({ op: "text", field: "subject", value: node.value }, depth + 1);
      if (name === "from") return compileSearch({ op: "text", field: "from", value: node.value }, depth + 1);
      if (name === "to") return compileSearch({ op: "text", field: "to", value: node.value }, depth + 1);
      if (name === "cc") return compileSearch({ op: "text", field: "cc", value: node.value }, depth + 1);
      if (name === "in-reply-to") return { sql: `lower(COALESCE(m.in_reply_to, '')) LIKE ? ESCAPE '\\'`, params: [v] };
      if (name === "references") return { sql: `lower(COALESCE(m.references_json, '')) LIKE ? ESCAPE '\\'`, params: [v] };
      // An empty value asks "has this header at all" — answer yes for the headers every message carries.
      return { sql: node.value === "" ? "1" : "0", params: [] };
    }
    case "not": {
      const inner = compileSearch(node.node, depth + 1);
      return { sql: `NOT (${inner.sql})`, params: inner.params };
    }
    case "or": {
      const a = compileSearch(node.a, depth + 1);
      const b = compileSearch(node.b, depth + 1);
      return { sql: `((${a.sql}) OR (${b.sql}))`, params: [...a.params, ...b.params] };
    }
    case "and": {
      if (node.nodes.length === 0) return { sql: "1", params: [] };
      const parts = node.nodes.map((n) => compileSearch(n, depth + 1));
      return { sql: parts.map((p) => `(${p.sql})`).join(" AND "), params: parts.flatMap((p) => p.params) };
    }
  }
}

export async function searchMailbox(
  db: D1Database,
  aliasId: string,
  key: string,
  node: SearchNode,
): Promise<number[]> {
  const where = compileSearch(node);
  const { results } = await db
    .prepare(
      `SELECT u.uid AS uid FROM imap_uids u
         JOIN messages m ON m.id = u.message_id
         LEFT JOIN imap_message_flags f ON f.message_id = u.message_id
        WHERE u.alias_id = ? AND u.mailbox_key = ? AND (${where.sql})
        ORDER BY u.uid ASC LIMIT 100000`,
    )
    .bind(aliasId, key, ...where.params)
    .all<{ uid: number }>();
  return (results ?? []).map((r) => Number(r.uid));
}

/** Find a message of this alias by its RFC 5322 Message-ID (for reply threading on submit). */
export async function findMessageByHeaderId(
  db: D1Database,
  aliasId: string,
  headerMessageId: string,
): Promise<string | null> {
  const id = headerMessageId.trim().replace(/^<|>$/g, "");
  if (!id) return null;
  const row = await db
    .prepare(
      `SELECT m.id FROM messages m WHERE m.provider_message_id = ? AND m.alias_id = ? AND ${visibleMessageSql("m")}
        ORDER BY m.received_at DESC LIMIT 1`,
    )
    .bind(id, aliasId)
    .first<{ id: string }>();
  return row?.id ?? null;
}
