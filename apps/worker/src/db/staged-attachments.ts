import { SEND_LIMITS, type StagedAttachmentSummary } from "@mailvault/shared";
import { AppError, badRequest } from "../lib/errors";
import { sanitizeFilename } from "../lib/filename";
import { newId, nowIso, sha256Hex } from "../lib/util";
import { deleteKeys } from "../storage/r2";

const STAGED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const D1_ID_CHUNK = 80;

export interface StagedAttachmentRow {
  id: string;
  workspace_id: string | null;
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
    workspaceId: string;
    filename: string;
    contentType: string;
    body: ReadableStream<Uint8Array> | null;
    maxBytes?: number;
    inline?: boolean;
    cidToken?: string | null;
  },
): Promise<StagedAttachmentSummary> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) throw badRequest("A workspace is required to stage an attachment.");
  const maxBytes =
    input.maxBytes !== undefined && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? Math.min(Math.floor(input.maxBytes), SEND_LIMITS.maxStageAttachmentBytes)
      : SEND_LIMITS.maxStageAttachmentBytes;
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
           (id, workspace_id, r2_key, filename, safe_filename, content_type, size, sha256, is_inline, cid_token, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      )
      .bind(
        id,
        workspaceId,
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
  workspaceId: string,
): Promise<StagedAttachmentRow | null> {
  return db
    .prepare(
      `SELECT * FROM staged_attachments
        WHERE id = ?1 AND workspace_id = ?2 AND expires_at > ?3
        LIMIT 1`,
    )
    .bind(id, workspaceId, nowIso())
    .first<StagedAttachmentRow>();
}

export async function claimStagedAttachments(
  db: D1Database,
  ids: string[],
  messageId: string,
  workspaceId: string,
): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return;
  const placeholders = unique.map((_, i) => `?${i + 3}`).join(", ");
  await db
    .prepare(
      `UPDATE staged_attachments
          SET claimed_message_id = COALESCE(claimed_message_id, ?1)
        WHERE workspace_id = ?2 AND id IN (${placeholders})`,
    )
    .bind(messageId, workspaceId, ...unique)
    .run();
}

/** Extend staged attachment TTL only for active attachments in the owning workspace. */
export async function extendStagedAttachmentsExpiry(
  db: D1Database,
  ids: string[],
  workspaceId: string,
  minExpiresAt: string,
): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return;
  const placeholders = unique.map((_, i) => `?${i + 4}`).join(", ");
  const { results } = await db
    .prepare(
      `UPDATE staged_attachments
          SET expires_at = CASE WHEN expires_at < ?1 THEN ?1 ELSE expires_at END
        WHERE workspace_id = ?2 AND expires_at > ?3 AND id IN (${placeholders})
        RETURNING id`,
    )
    .bind(minExpiresAt, workspaceId, nowIso(), ...unique)
    .all<{ id: string }>();
  if ((results ?? []).length !== unique.length) {
    throw badRequest("A staged attachment expired or is unavailable in this workspace.");
  }
}

export async function deleteStagedAttachment(
  db: D1Database,
  bucket: R2Bucket,
  id: string,
  workspaceId: string,
): Promise<boolean> {
  // Delete the D1 row first (atomically guarded on unclaimed status) before removing the R2
  // blob so a concurrent claim can never point at a deleted object.
  const deleted = await db
    .prepare(
      `DELETE FROM staged_attachments
        WHERE id = ?1 AND workspace_id = ?2 AND claimed_message_id IS NULL
        RETURNING r2_key`,
    )
    .bind(id, workspaceId)
    .first<{ r2_key: string }>();
  if (!deleted) return false;

  await deleteKeys(bucket, [deleted.r2_key]);
  return true;
}

export async function sweepExpiredStagedAttachments(
  db: D1Database,
  bucket: R2Bucket,
  limit = 100,
): Promise<number> {
  const now = nowIso();
  const { results } = await db
    .prepare(
      `SELECT id FROM staged_attachments
        WHERE expires_at <= ?1
        ORDER BY expires_at ASC LIMIT ?2`,
    )
    .bind(now, limit)
    .all<{ id: string }>();

  const ids = (results ?? []).map((r) => r.id);
  if (ids.length === 0) return 0;

  // Delete D1 metadata rows first (re-checking expires_at in case a scheduled send extended it),
  // then purge only the R2 keys whose D1 rows were actually removed.
  const r2KeysToDelete: string[] = [];
  for (let start = 0; start < ids.length; start += D1_ID_CHUNK) {
    const slice = ids.slice(start, start + D1_ID_CHUNK);
    const placeholders = slice.map((_, i) => `?${i + 2}`).join(", ");
    const del = await db
      .prepare(
        `DELETE FROM staged_attachments
          WHERE expires_at <= ?1 AND id IN (${placeholders})
          RETURNING r2_key`,
      )
      .bind(now, ...slice)
      .all<{ r2_key: string }>();
    for (const r of del.results ?? []) {
      r2KeysToDelete.push(r.r2_key);
    }
  }
  if (r2KeysToDelete.length === 0) return 0;

  await deleteKeys(bucket, r2KeysToDelete);
  return r2KeysToDelete.length;
}
