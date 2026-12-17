import type { Label, LabelTag, MessageSummary, ThreadSummary } from "@mailvault/shared";
import { nowIso } from "../lib/util";
import { toMessageSummary } from "./mappers";
import type { MessageRow } from "./rows";
import { visibleMessageSql } from "./visibility";

export async function recordSyncEvent(
  db: D1Database,
  entityType: "message" | "thread" | "label",
  entityId: string,
  changeType: "upsert" | "delete" = "upsert",
): Promise<number> {
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO sync_log (entity_type, entity_id, change_type, changed_at)
       VALUES (?1, ?2, ?3, ?4)
       RETURNING seq`,
    )
    .bind(entityType, entityId, changeType, now)
    .first<{ seq: number }>();
  const seq = Number(row?.seq ?? 0);

  if (seq > 0 && changeType === "upsert") {
    if (entityType === "message") {
      await db
        .prepare(`UPDATE messages SET mod_seq = ?2 WHERE id = ?1`)
        .bind(entityId, seq)
        .run()
        .catch(() => undefined);
    } else if (entityType === "thread") {
      await db
        .prepare(`UPDATE threads SET mod_seq = ?2 WHERE id = ?1`)
        .bind(entityId, seq)
        .run()
        .catch(() => undefined);
    }
  }
  return seq;
}

const SYNC_ID_CHUNK = 80;
const SYNC_BATCH_CHUNK = 50;

interface ThreadMessageRow {
  id: string;
  subject: string | null;
  preview: string | null;
  header_from: string | null;
  envelope_from: string | null;
  header_to: string | null;
  received_at: string;
  is_read: number;
  starred: number;
  has_attachments: number;
  ai_category: string | null;
  trashed_at: string | null;
  is_spam: number;
}

interface ThreadAggregate {
  subject: string | null;
  snippet: string | null;
  participantsJson: string;
  messageCount: number;
  unreadCount: number;
  hasAttachments: number;
  starred: number;
  aiCategory: string | null;
  lastMessageAt: string;
}

const UPSERT_THREAD_SQL = `INSERT INTO threads (
  id, subject, snippet, participants_json, message_count, unread_count,
  has_attachments, starred, ai_category, last_message_at, mod_seq, updated_at
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
ON CONFLICT(id) DO UPDATE SET
  subject = excluded.subject,
  snippet = excluded.snippet,
  participants_json = excluded.participants_json,
  message_count = excluded.message_count,
  unread_count = excluded.unread_count,
  has_attachments = excluded.has_attachments,
  starred = excluded.starred,
  ai_category = excluded.ai_category,
  last_message_at = excluded.last_message_at,
  mod_seq = excluded.mod_seq,
  updated_at = excluded.updated_at`;

function computeThreadAggregate(rows: ThreadMessageRow[]): ThreadAggregate {
  const activeRows = rows.filter((r) => !r.trashed_at && r.is_spam === 0);
  const basis = activeRows.length > 0 ? activeRows : rows;
  const newest = basis[basis.length - 1]!;
  const subject = basis.find((r) => r.subject?.trim())?.subject ?? newest.subject ?? null;
  const snippet = newest.preview ?? null;

  const participantSet = new Set<string>();
  for (const r of basis) {
    const p = (r.header_from || r.envelope_from || "").trim();
    if (p) participantSet.add(p);
    if (participantSet.size >= 12) break;
  }

  const unreadCount = basis.reduce((acc, r) => acc + (r.is_read === 0 ? 1 : 0), 0);
  const hasAttachments = basis.some((r) => r.has_attachments === 1) ? 1 : 0;
  const starred = basis.some((r) => r.starred === 1) ? 1 : 0;
  let aiCategory: string | null = null;
  for (let i = basis.length - 1; i >= 0; i -= 1) {
    if (basis[i]!.ai_category) {
      aiCategory = basis[i]!.ai_category;
      break;
    }
  }

  return {
    subject,
    snippet,
    participantsJson: JSON.stringify([...participantSet]),
    messageCount: basis.length,
    unreadCount,
    hasAttachments,
    starred,
    aiCategory,
    lastMessageAt: newest.received_at,
  };
}

function bindThreadUpsert(
  db: D1Database,
  threadRootId: string,
  agg: ThreadAggregate,
  seq: number,
  now: string,
): D1PreparedStatement {
  return db
    .prepare(UPSERT_THREAD_SQL)
    .bind(
      threadRootId,
      agg.subject,
      agg.snippet,
      agg.participantsJson,
      agg.messageCount,
      agg.unreadCount,
      agg.hasAttachments,
      agg.starred,
      agg.aiCategory,
      agg.lastMessageAt,
      seq,
      now,
    );
}

async function runBatched<T = unknown>(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<Array<D1Result<T>>> {
  const results: Array<D1Result<T>> = [];
  for (let start = 0; start < statements.length; start += SYNC_BATCH_CHUNK) {
    const chunk = statements.slice(start, start + SYNC_BATCH_CHUNK);
    const chunkResults = await db.batch<T>(chunk);
    results.push(...chunkResults);
  }
  return results;
}

function buildSyncLogInsertStmts(
  db: D1Database,
  entityType: "message" | "thread",
  entityIds: string[],
  changeType: "upsert" | "delete",
  changedAt: string,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  // 3 shared params + up to 50 entity IDs = 53 bound parameters per statement (D1 limit: 100).
  for (let start = 0; start < entityIds.length; start += SYNC_BATCH_CHUNK) {
    const slice = entityIds.slice(start, start + SYNC_BATCH_CHUNK);
    const tuples = slice.map((_, i) => `(?1, ?${i + 4}, ?2, ?3)`).join(", ");
    stmts.push(
      db
        .prepare(
          `INSERT INTO sync_log (entity_type, entity_id, change_type, changed_at)
           VALUES ${tuples}
           RETURNING entity_id, seq`,
        )
        .bind(entityType, changeType, changedAt, ...slice),
    );
  }
  return stmts;
}

/**
 * Recompute one denormalized `threads` row from its visible messages and record a monotonic
 * `sync_log` event so Delta Sync clients stay consistent in < 15ms.
 */
export async function refreshDenormalizedThread(
  db: D1Database,
  threadRootId: string,
): Promise<void> {
  if (!threadRootId) return;
  const { results } = await db
    .prepare(
      `SELECT id, subject, preview, header_from, envelope_from, header_to, received_at,
              is_read, starred, has_attachments, ai_category, trashed_at, is_spam
         FROM messages m
        WHERE (m.thread_root_id = ?1 OR m.id = ?1) AND ${visibleMessageSql()}
        ORDER BY m.received_at ASC, m.id ASC`,
    )
    .bind(threadRootId)
    .all<ThreadMessageRow>();

  const rows = results ?? [];
  if (rows.length === 0) {
    await db.prepare(`DELETE FROM threads WHERE id = ?1`).bind(threadRootId).run();
    await recordSyncEvent(db, "thread", threadRootId, "delete");
    return;
  }

  const agg = computeThreadAggregate(rows);
  const now = nowIso();
  const seq = await recordSyncEvent(db, "thread", threadRootId, "upsert");
  await bindThreadUpsert(db, threadRootId, agg, seq, now).run();
}

export async function bumpMessagesSync(
  db: D1Database,
  messageIds: string[],
  changeType: "upsert" | "delete" = "upsert",
): Promise<void> {
  const unique = [...new Set(messageIds.filter(Boolean))];
  if (unique.length === 0) return;

  const now = nowIso();
  const rootSelectStmts: D1PreparedStatement[] = [];
  for (let start = 0; start < unique.length; start += SYNC_ID_CHUNK) {
    const slice = unique.slice(start, start + SYNC_ID_CHUNK);
    const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
    rootSelectStmts.push(
      db
        .prepare(`SELECT id, COALESCE(thread_root_id, id) AS root FROM messages WHERE id IN (${slots})`)
        .bind(...slice),
    );
  }
  const threadRoots = new Set<string>();
  const rootResults = await runBatched<{ id: string; root: string }>(db, rootSelectStmts);
  for (const res of rootResults) {
    for (const r of res.results ?? []) threadRoots.add(r.root);
  }

  const msgLogStmts = buildSyncLogInsertStmts(db, "message", unique, changeType, now);
  const msgLogResults = await runBatched<{ entity_id: string; seq: number }>(db, msgLogStmts);

  if (changeType === "upsert") {
    const updateMsgStmts: D1PreparedStatement[] = [];
    for (const res of msgLogResults) {
      for (const row of res.results ?? []) {
        const seq = Number(row.seq ?? 0);
        if (seq > 0) {
          updateMsgStmts.push(
            db.prepare(`UPDATE messages SET mod_seq = ?2 WHERE id = ?1`).bind(row.entity_id, seq),
          );
        }
      }
    }
    if (updateMsgStmts.length > 0) {
      await runBatched(db, updateMsgStmts);
    }
  }

  const roots = [...threadRoots];
  if (roots.length === 0) return;

  const threadMsgSelectStmts: D1PreparedStatement[] = [];
  const visibleSql = visibleMessageSql();
  for (let start = 0; start < roots.length; start += SYNC_BATCH_CHUNK) {
    const slice = roots.slice(start, start + SYNC_BATCH_CHUNK);
    const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
    threadMsgSelectStmts.push(
      db
        .prepare(
          `SELECT COALESCE(m.thread_root_id, m.id) AS root_id,
                  m.id, m.subject, m.preview, m.header_from, m.envelope_from, m.header_to,
                  m.received_at, m.is_read, m.starred, m.has_attachments, m.ai_category,
                  m.trashed_at, m.is_spam
             FROM messages m
            WHERE (m.thread_root_id IN (${slots}) OR (m.thread_root_id IS NULL AND m.id IN (${slots})))
              AND ${visibleSql}
            ORDER BY m.received_at ASC, m.id ASC`,
        )
        .bind(...slice),
    );
  }
  const rowsByRoot = new Map<string, ThreadMessageRow[]>();
  const threadMsgResults = await runBatched<ThreadMessageRow & { root_id: string }>(
    db,
    threadMsgSelectStmts,
  );
  for (const res of threadMsgResults) {
    for (const row of res.results ?? []) {
      const list = rowsByRoot.get(row.root_id);
      if (list) list.push(row);
      else rowsByRoot.set(row.root_id, [row]);
    }
  }

  const upsertThreads: Array<{ rootId: string; agg: ThreadAggregate }> = [];
  const deleteRoots: string[] = [];
  for (const rootId of roots) {
    const rows = rowsByRoot.get(rootId);
    if (!rows || rows.length === 0) {
      deleteRoots.push(rootId);
    } else {
      upsertThreads.push({ rootId, agg: computeThreadAggregate(rows) });
    }
  }

  const threadLogStmts = [
    ...buildSyncLogInsertStmts(
      db,
      "thread",
      upsertThreads.map((t) => t.rootId),
      "upsert",
      now,
    ),
    ...buildSyncLogInsertStmts(db, "thread", deleteRoots, "delete", now),
  ];
  const threadSeqByRoot = new Map<string, number>();
  const threadLogResults = await runBatched<{ entity_id: string; seq: number }>(db, threadLogStmts);
  for (const res of threadLogResults) {
    for (const row of res.results ?? []) {
      threadSeqByRoot.set(row.entity_id, Number(row.seq ?? 0));
    }
  }

  const threadWriteStmts: D1PreparedStatement[] = upsertThreads.map(({ rootId, agg }) =>
    bindThreadUpsert(db, rootId, agg, threadSeqByRoot.get(rootId) ?? 0, now),
  );
  for (let start = 0; start < deleteRoots.length; start += SYNC_ID_CHUNK) {
    const slice = deleteRoots.slice(start, start + SYNC_ID_CHUNK);
    const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
    threadWriteStmts.push(
      db.prepare(`DELETE FROM threads WHERE id IN (${slots})`).bind(...slice),
    );
  }
  if (threadWriteStmts.length > 0) {
    await runBatched(db, threadWriteStmts);
  }
}

interface ThreadRow {
  id: string;
  subject: string | null;
  snippet: string | null;
  participants_json: string;
  message_count: number;
  unread_count: number;
  has_attachments: number;
  starred: number;
  ai_category: string | null;
  last_message_at: string;
  mod_seq: number;
  updated_at: string;
}

function toThreadSummary(r: ThreadRow): ThreadSummary {
  let participants: string[] = [];
  try {
    const parsed = JSON.parse(r.participants_json) as unknown;
    if (Array.isArray(parsed)) participants = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    participants = [];
  }
  return {
    id: r.id,
    subject: r.subject,
    snippet: r.snippet,
    participants,
    messageCount: Number(r.message_count),
    unreadCount: Number(r.unread_count),
    hasAttachments: r.has_attachments === 1,
    starred: r.starred === 1,
    aiCategory: r.ai_category,
    lastMessageAt: r.last_message_at,
    modSeq: Number(r.mod_seq),
    updatedAt: r.updated_at,
  };
}

export async function listDenormalizedThreads(
  db: D1Database,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ items: ThreadSummary[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const [countRow, rows] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS c FROM threads`),
    db
      .prepare(`SELECT * FROM threads ORDER BY last_message_at DESC, id DESC LIMIT ?1 OFFSET ?2`)
      .bind(limit, offset),
  ]);
  const total = Number(
    (countRow as { results?: Array<{ c?: number }> } | undefined)?.results?.[0]?.c ?? 0,
  );
  const items = ((rows as { results?: ThreadRow[] } | undefined)?.results ?? []).map(toThreadSummary);
  return { items, total };
}

export interface DeltaSyncResult {
  currentSeq: number;
  nextSeq: number;
  hasMore: boolean;
  messages: MessageSummary[];
  deletedMessageIds: string[];
  threads: ThreadSummary[];
  deletedThreadIds: string[];
  labels: Label[];
  deletedLabelIds: string[];
}

async function fetchLabelsByMessageIds(
  db: D1Database,
  messageIds: string[],
): Promise<Map<string, LabelTag[]>> {
  const map = new Map<string, LabelTag[]>();
  if (messageIds.length === 0) return map;
  for (let start = 0; start < messageIds.length; start += 80) {
    const slice = messageIds.slice(start, start + 80);
    const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
    const { results } = await db
      .prepare(
        `SELECT ml.message_id, l.id, l.name, l.slug, l.color
           FROM message_labels ml
           JOIN labels l ON l.id = ml.label_id
          WHERE ml.message_id IN (${slots})
          ORDER BY l.name ASC`,
      )
      .bind(...slice)
      .all<{ message_id: string; id: string; name: string; slug: string; color: string }>();
    for (const r of results ?? []) {
      const list = map.get(r.message_id) ?? [];
      list.push({ id: r.id, name: r.name, slug: r.slug, color: r.color });
      map.set(r.message_id, list);
    }
  }
  return map;
}

export async function getDeltaSync(
  db: D1Database,
  sinceSeq: number,
  limit = 100,
): Promise<DeltaSyncResult> {
  const clampedLimit = Math.min(Math.max(limit, 1), 200);
  const [headRow, logRows] = await db.batch([
    db.prepare(`SELECT COALESCE(MAX(seq), 0) AS head FROM sync_log`),
    db
      .prepare(
        `SELECT seq, entity_type, entity_id, change_type
           FROM sync_log
          WHERE seq > ?1
          ORDER BY seq ASC
          LIMIT ?2`,
      )
      .bind(sinceSeq, clampedLimit + 1),
  ]);

  const currentSeq = Number(
    (headRow as { results?: Array<{ head?: number }> } | undefined)?.results?.[0]?.head ?? 0,
  );
  const rawEvents =
    (logRows as {
      results?: Array<{
        seq: number;
        entity_type: "message" | "thread" | "label";
        entity_id: string;
        change_type: "upsert" | "delete";
      }>;
    })?.results ?? [];

  const hasMore = rawEvents.length > clampedLimit;
  const pageEvents = hasMore ? rawEvents.slice(0, clampedLimit) : rawEvents;
  const nextSeq = pageEvents.length > 0 ? Number(pageEvents[pageEvents.length - 1]!.seq) : sinceSeq;

  const msgState = new Map<string, "upsert" | "delete">();
  const threadState = new Map<string, "upsert" | "delete">();
  const labelState = new Map<string, "upsert" | "delete">();

  for (const ev of pageEvents) {
    if (ev.entity_type === "message") msgState.set(ev.entity_id, ev.change_type);
    else if (ev.entity_type === "thread") threadState.set(ev.entity_id, ev.change_type);
    else if (ev.entity_type === "label") labelState.set(ev.entity_id, ev.change_type);
  }

  const msgUpsertIds = [...msgState.entries()]
    .filter(([, s]) => s === "upsert")
    .map(([id]) => id);
  const deletedMessageIds = [...msgState.entries()]
    .filter(([, s]) => s === "delete")
    .map(([id]) => id);

  const messages: MessageSummary[] = [];
  if (msgUpsertIds.length > 0) {
    const foundIds = new Set<string>();
    const labelMap = await fetchLabelsByMessageIds(db, msgUpsertIds);
    for (let start = 0; start < msgUpsertIds.length; start += 80) {
      const slice = msgUpsertIds.slice(start, start + 80);
      const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
      const { results } = await db
        .prepare(
          `SELECT m.*, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
             FROM messages m
             LEFT JOIN aliases a ON a.id = m.alias_id
             LEFT JOIN domains d ON d.id = m.domain_id
            WHERE m.id IN (${slots}) AND ${visibleMessageSql()}`,
        )
        .bind(...slice)
        .all<MessageRow>();
      for (const row of results ?? []) {
        foundIds.add(row.id);
        const labels = labelMap.get(row.id);
        messages.push({
          ...toMessageSummary(row),
          ...(labels && labels.length > 0 ? { labels } : {}),
        });
      }
    }
    for (const id of msgUpsertIds) {
      if (!foundIds.has(id) && !deletedMessageIds.includes(id)) {
        deletedMessageIds.push(id);
      }
    }
  }

  const threadUpsertIds = [...threadState.entries()]
    .filter(([, s]) => s === "upsert")
    .map(([id]) => id);
  const deletedThreadIds = [...threadState.entries()]
    .filter(([, s]) => s === "delete")
    .map(([id]) => id);

  const threads: ThreadSummary[] = [];
  if (threadUpsertIds.length > 0) {
    for (let start = 0; start < threadUpsertIds.length; start += 80) {
      const slice = threadUpsertIds.slice(start, start + 80);
      const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
      const { results } = await db
        .prepare(`SELECT * FROM threads WHERE id IN (${slots})`)
        .bind(...slice)
        .all<ThreadRow>();
      for (const row of results ?? []) threads.push(toThreadSummary(row));
    }
  }

  const labelUpsertIds = [...labelState.entries()]
    .filter(([, s]) => s === "upsert")
    .map(([id]) => id);
  const deletedLabelIds = [...labelState.entries()]
    .filter(([, s]) => s === "delete")
    .map(([id]) => id);

  const labels: Label[] = [];
  if (labelUpsertIds.length > 0) {
    for (let start = 0; start < labelUpsertIds.length; start += 80) {
      const slice = labelUpsertIds.slice(start, start + 80);
      const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
      const { results } = await db
        .prepare(`SELECT * FROM labels WHERE id IN (${slots}) ORDER BY name ASC`)
        .bind(...slice)
        .all<{
          id: string;
          name: string;
          slug: string;
          color: string;
          description: string | null;
          created_at: string;
          updated_at: string;
        }>();
      for (const r of results ?? []) {
        labels.push({
          id: r.id,
          name: r.name,
          slug: r.slug,
          color: r.color,
          description: r.description,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        });
      }
    }
  }

  return {
    currentSeq,
    nextSeq,
    hasMore,
    messages,
    deletedMessageIds,
    threads,
    deletedThreadIds,
    labels,
    deletedLabelIds,
  };
}
