import { SEND_LIMITS, type StagedAttachmentSummary } from "@mailvault/shared";
import { AppError, badRequest } from "../lib/errors";
import { sanitizeFilename } from "../lib/filename";
import { newId, nowIso, sha256Hex } from "../lib/util";
import { deleteKeys } from "../storage/r2";

const STAGED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface StagedAttachmentRow {
  id: string;
  r2_key: string;
  filename: string;
  safe_filename: string;
  content_type: string;
  size: number;
  sha256: string;
  is_inline: number;
  cid_token: string | null;
  claimed_message_id: string | null;
  created_at: string;
  expires_at: string;
}

async function readBoundedBinaryStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!stream) {
    throw badRequest("Attachment upload body is empty.");
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AppError(
        413,
        "ATTACHMENT_TOO_LARGE",
        `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB binary streaming limit.`,
      );
    }
    chunks.push(value);
  }
  if (total === 0) {
    throw badRequest("Attachment upload body cannot be 0 bytes.");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function stageBinaryAttachment(
  db: D1Database,
  bucket: R2Bucket,
  input: {
    filename: string;
    contentType: string;
    body: ReadableStream<Uint8Array> | null;
    maxBytes?: number;
    inline?: boolean;
    cidToken?: string | null;
  },
): Promise<StagedAttachmentSummary> {
  const maxBytes = input.maxBytes ?? SEND_LIMITS.maxStageAttachmentBytes;
  const trimmedName = input.filename.trim().slice(0, 240) || "attachment.bin";
  const safeFilename = sanitizeFilename(trimmedName);
  const mime =
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(input.contentType.trim())
      ? input.contentType.trim()
      : "application/octet-stream";

  const cidToken =
    input.cidToken && /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(input.cidToken.trim())
      ? input.cidToken.trim()
      : null;
  const isInline = Boolean(input.inline && cidToken);

  const bytes = await readBoundedBinaryStream(input.body, maxBytes);
  const sha256 = await sha256Hex(bytes);
  const id = newId();
  const r2Key = `staging/att/${id}/${safeFilename}`;
  const now = nowIso();
  const expiresAt = new Date(Date.now() + STAGED_TTL_MS).toISOString();

  await bucket.put(r2Key, bytes, {
    httpMetadata: { contentType: mime },
  });

  try {
    await db
      .prepare(
        `INSERT INTO staged_attachments
           (id, r2_key, filename, safe_filename, content_type, size, sha256, is_inline, cid_token, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      )
      .bind(
        id,
        r2Key,
        trimmedName,
        safeFilename,
        mime,
        bytes.byteLength,
        sha256,
        isInline ? 1 : 0,
        cidToken,
        now,
        expiresAt,
      )
      .run();
  } catch (err) {
    await deleteKeys(bucket, [r2Key]).catch(() => undefined);
    throw err;
  }

  return {
    id,
    filename: trimmedName,
    safeFilename,
    contentType: mime,
    size: bytes.byteLength,
    sha256,
    inline: isInline,
    cidToken,
    expiresAt,
  };
}

export async function getStagedAttachment(
  db: D1Database,
  id: string,
): Promise<StagedAttachmentRow | null> {
  return db
    .prepare(
      `SELECT * FROM staged_attachments
        WHERE id = ?1 AND expires_at > ?2
        LIMIT 1`,
    )
    .bind(id, nowIso())
    .first<StagedAttachmentRow>();
}

export async function claimStagedAttachments(
  db: D1Database,
  ids: string[],
  messageId: string,
): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return;
  const placeholders = unique.map((_, i) => `?${i + 2}`).join(", ");
  await db
    .prepare(
      `UPDATE staged_attachments
          SET claimed_message_id = COALESCE(claimed_message_id, ?1)
        WHERE id IN (${placeholders})`,
    )
    .bind(messageId, ...unique)
    .run();
}

/** Extend staged attachment TTL when referenced by a long-horizon scheduled send (up to 365d). */
export async function extendStagedAttachmentsExpiry(
  db: D1Database,
  ids: string[],
  minExpiresAt: string,
): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return;
  const placeholders = unique.map((_, i) => `?${i + 2}`).join(", ");
  await db
    .prepare(
      `UPDATE staged_attachments
          SET expires_at = CASE WHEN expires_at < ?1 THEN ?1 ELSE expires_at END
        WHERE id IN (${placeholders})`,
    )
    .bind(minExpiresAt, ...unique)
    .run();
}

export async function deleteStagedAttachment(
  db: D1Database,
  bucket: R2Bucket,
  id: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT r2_key, claimed_message_id FROM staged_attachments WHERE id = ?1`)
    .bind(id)
    .first<{ r2_key: string; claimed_message_id: string | null }>();
  if (!row || row.claimed_message_id) return false;

  await deleteKeys(bucket, [row.r2_key]);
  const res = await db
    .prepare(`DELETE FROM staged_attachments WHERE id = ?1 AND claimed_message_id IS NULL`)
    .bind(id)
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function sweepExpiredStagedAttachments(
  db: D1Database,
  bucket: R2Bucket,
  limit = 100,
): Promise<number> {
  const now = nowIso();
  const { results } = await db
    .prepare(
      `SELECT id, r2_key FROM staged_attachments
        WHERE expires_at <= ?1
        ORDER BY expires_at ASC LIMIT ?2`,
    )
    .bind(now, limit)
    .all<{ id: string; r2_key: string }>();

  const rows = results ?? [];
  if (rows.length === 0) return 0;

  await deleteKeys(
    bucket,
    rows.map((r) => r.r2_key),
  );
  const placeholders = rows.map((_, i) => `?${i + 1}`).join(", ");
  const del = await db
    .prepare(`DELETE FROM staged_attachments WHERE id IN (${placeholders})`)
    .bind(...rows.map((r) => r.id))
    .run();
  return Number(del.meta.changes ?? 0);
}
