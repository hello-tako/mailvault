import type {
  BulkLabelInput,
  CreateLabelInput,
  Label,
  LabelTag,
  MessageLabelsPatch,
  UpdateLabelInput,
} from "@mailvault/shared";
import { conflict, notFound } from "../lib/errors";
import { newId, nowIso } from "../lib/util";
import { bumpMessagesSync, recordSyncEvent } from "./sync";
import { visibleMessageSql } from "./visibility";

export function slugifyLabel(raw: string): string {
  const slug = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || `label-${newId().slice(0, 6)}`;
}

interface LabelRow {
  id: string;
  name: string;
  slug: string;
  color: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
  unread_count?: number;
}

function toLabel(r: LabelRow): Label {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    color: r.color,
    description: r.description,
    ...(r.message_count != null ? { messageCount: Number(r.message_count) } : {}),
    ...(r.unread_count != null ? { unreadCount: Number(r.unread_count) } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function listLabels(db: D1Database): Promise<Label[]> {
  const { results } = await db
    .prepare(
      `SELECT l.*,
              COUNT(m.id) AS message_count,
              SUM(CASE WHEN m.id IS NOT NULL AND m.is_read = 0 THEN 1 ELSE 0 END) AS unread_count
         FROM labels l
         LEFT JOIN message_labels ml ON ml.label_id = l.id
         LEFT JOIN messages m
           ON m.id = ml.message_id
          AND ${visibleMessageSql("m")}
          AND m.trashed_at IS NULL
          AND m.is_spam = 0
        GROUP BY l.id
        ORDER BY l.name ASC`,
    )
    .all<LabelRow>();
  return (results ?? []).map(toLabel);
}

export async function createLabel(db: D1Database, input: CreateLabelInput): Promise<Label> {
  const name = input.name.trim();
  const slug = slugifyLabel(name);
  const existing = await db
    .prepare(`SELECT id FROM labels WHERE lower(name) = lower(?1) OR slug = ?2 LIMIT 1`)
    .bind(name, slug)
    .first<{ id: string }>();
  if (existing) {
    throw conflict(`Label "${name}" already exists.`);
  }

  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO labels (id, name, slug, color, description, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    )
    .bind(id, name, slug, input.color, input.description?.trim() || null, now)
    .run();

  await recordSyncEvent(db, "label", id, "upsert");
  return {
    id,
    name,
    slug,
    color: input.color,
    description: input.description?.trim() || null,
    messageCount: 0,
    unreadCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateLabel(
  db: D1Database,
  id: string,
  patch: UpdateLabelInput,
): Promise<Label> {
  const existing = await db
    .prepare(`SELECT * FROM labels WHERE id = ?1`)
    .bind(id)
    .first<LabelRow>();
  if (!existing) throw notFound("Label not found");

  const nextName = patch.name?.trim() || existing.name;
  const nextSlug = patch.name ? slugifyLabel(nextName) : existing.slug;
  if (nextName.toLowerCase() !== existing.name.toLowerCase() || nextSlug !== existing.slug) {
    const clash = await db
      .prepare(`SELECT id FROM labels WHERE (lower(name) = lower(?1) OR slug = ?2) AND id <> ?3 LIMIT 1`)
      .bind(nextName, nextSlug, id)
      .first<{ id: string }>();
    if (clash) throw conflict(`Label "${nextName}" already exists.`);
  }

  const nextColor = patch.color ?? existing.color;
  const nextDesc =
    patch.description === undefined ? existing.description : (patch.description?.trim() || null);
  const now = nowIso();

  await db
    .prepare(
      `UPDATE labels SET name = ?2, slug = ?3, color = ?4, description = ?5, updated_at = ?6 WHERE id = ?1`,
    )
    .bind(id, nextName, nextSlug, nextColor, nextDesc, now)
    .run();

  await recordSyncEvent(db, "label", id, "upsert");
  return toLabel({
    ...existing,
    name: nextName,
    slug: nextSlug,
    color: nextColor,
    description: nextDesc,
    updated_at: now,
  });
}

export async function deleteLabel(db: D1Database, id: string): Promise<boolean> {
  const { results: linked } = await db
    .prepare(`SELECT message_id FROM message_labels WHERE label_id = ?1 LIMIT 200`)
    .bind(id)
    .all<{ message_id: string }>();
  const res = await db.prepare(`DELETE FROM labels WHERE id = ?1`).bind(id).run();
  const removed = Number(res.meta.changes ?? 0) > 0;
  if (removed) {
    await recordSyncEvent(db, "label", id, "delete");
    const ids = (linked ?? []).map((r) => r.message_id);
    if (ids.length > 0) await bumpMessagesSync(db, ids, "upsert");
  }
  return removed;
}

export async function listLabelsByMessageIds(
  db: D1Database,
  messageIds: string[],
): Promise<Map<string, LabelTag[]>> {
  const out = new Map<string, LabelTag[]>();
  const unique = [...new Set(messageIds.filter(Boolean))];
  if (unique.length === 0) return out;

  for (let start = 0; start < unique.length; start += 80) {
    const slice = unique.slice(start, start + 80);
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
    for (const row of results ?? []) {
      const list = out.get(row.message_id) ?? [];
      list.push({ id: row.id, name: row.name, slug: row.slug, color: row.color });
      out.set(row.message_id, list);
    }
  }
  return out;
}

export async function patchMessageLabels(
  db: D1Database,
  messageId: string,
  patch: MessageLabelsPatch,
): Promise<LabelTag[]> {
  const exists = await db
    .prepare(`SELECT id FROM messages m WHERE m.id = ?1 AND ${visibleMessageSql()}`)
    .bind(messageId)
    .first<{ id: string }>();
  if (!exists) throw notFound("Message not found");

  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  for (const labelId of new Set(patch.addLabelIds)) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO message_labels (message_id, label_id, created_at)
           SELECT ?1, l.id, ?3 FROM labels l WHERE l.id = ?2
           ON CONFLICT(message_id, label_id) DO NOTHING`,
        )
        .bind(messageId, labelId, now),
    );
  }
  for (const labelId of new Set(patch.removeLabelIds)) {
    stmts.push(
      db
        .prepare(`DELETE FROM message_labels WHERE message_id = ?1 AND label_id = ?2`)
        .bind(messageId, labelId),
    );
  }
  if (stmts.length > 0) {
    await db.batch(stmts);
    await bumpMessagesSync(db, [messageId], "upsert");
  }
  const map = await listLabelsByMessageIds(db, [messageId]);
  return map.get(messageId) ?? [];
}

export async function bulkModifyLabel(
  db: D1Database,
  input: BulkLabelInput,
): Promise<{ affected: number }> {
  const label = await db
    .prepare(`SELECT id FROM labels WHERE id = ?1`)
    .bind(input.labelId)
    .first<{ id: string }>();
  if (!label) throw notFound("Label not found");

  const now = nowIso();
  const uniqueIds = [...new Set(input.messageIds)];
  let affected = 0;

  for (let start = 0; start < uniqueIds.length; start += 40) {
    const slice = uniqueIds.slice(start, start + 40);
    const stmts =
      input.action === "add"
        ? slice.map((msgId) =>
            db
              .prepare(
                `INSERT INTO message_labels (message_id, label_id, created_at)
                 SELECT m.id, ?2, ?3 FROM messages m WHERE m.id = ?1 AND ${visibleMessageSql("m")}
                 ON CONFLICT(message_id, label_id) DO NOTHING`,
              )
              .bind(msgId, input.labelId, now),
          )
        : slice.map((msgId) =>
            db
              .prepare(`DELETE FROM message_labels WHERE message_id = ?1 AND label_id = ?2`)
              .bind(msgId, input.labelId),
          );
    const results = await db.batch(stmts);
    for (const r of results) affected += Number(r.meta.changes ?? 0);
  }

  if (affected > 0) {
    await bumpMessagesSync(db, uniqueIds, "upsert");
  }
  return { affected };
}
