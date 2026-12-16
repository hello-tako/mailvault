import { mapWithConcurrency } from "../lib/util";
import { getObject } from "../storage/r2";
import { stripHtmlToText } from "./preview";

const BODY_CAP = 20_000;
const WRITE_BATCH = 40;

export async function backfillFtsBodies(
  db: D1Database,
  bucket: R2Bucket,
  limit: number,
): Promise<{ processed: number; remaining: number }> {
  const { results } = await db
    .prepare(
      `SELECT f.message_id AS id, m.parsed_r2_key AS k
       FROM messages_fts f JOIN messages m ON m.id = f.message_id
       WHERE f.body = '' AND m.parsed_r2_key IS NOT NULL AND m.deletion_pending = 0
       LIMIT ?1`,
    )
    .bind(Math.min(Math.max(limit, 1), 200))
    .all<{ id: string; k: string }>();

  const rows = results ?? [];
  const fetched = await mapWithConcurrency(rows, 10, async (row) => {
    const parsed = await getObject(bucket, row.k)
      .then((obj) => (obj ? (obj.json() as Promise<{ text?: string | null; html?: string | null }>) : null))
      .catch(() => null);
    const plain = parsed?.text?.trim()
      ? parsed.text
      : parsed?.html
        ? stripHtmlToText(parsed.html)
        : "";
    // Store `" "` (zero FTS5 tokens) when a message genuinely has no body text so `WHERE f.body = ''`
    // never re-processes the same HTML-only / empty message in an infinite hourly loop.
    const indexed = plain.slice(0, BODY_CAP).trim() || " ";
    return db.prepare(`UPDATE messages_fts SET body = ?2 WHERE message_id = ?1`).bind(row.id, indexed);
  });

  for (let start = 0; start < fetched.length; start += WRITE_BATCH) {
    await db.batch(fetched.slice(start, start + WRITE_BATCH));
  }

  const left = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages_fts f JOIN messages m ON m.id = f.message_id
       WHERE f.body = '' AND m.parsed_r2_key IS NOT NULL AND m.deletion_pending = 0`,
    )
    .first<{ n: number }>();
  return { processed: fetched.length, remaining: Number(left?.n ?? 0) };
}
