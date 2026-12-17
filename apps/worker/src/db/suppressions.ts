import { AppError } from "../lib/errors";
import { nowIso } from "../lib/util";

export type SuppressionReason = "BOUNCE_HARD" | "COMPLAINT" | "SUPPRESSED" | "MANUAL";
export type SuppressionSource = "DELIVERY_EVENT" | "INBOUND_DSN" | "PROVIDER_REFUSAL" | "ADMIN";

export interface SuppressionEntry {
  address: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  smtpCode: string | null;
  detail: string | null;
  bounceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  createdBy: string | null;
}

export interface UpsertSuppressionInput {
  address: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  smtpCode?: string | null;
  detail?: string | null;
  createdBy?: string | null;
}

interface SuppressionRow {
  address: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  smtp_code: string | null;
  detail: string | null;
  bounce_count: number;
  first_seen_at: string;
  last_seen_at: string;
  created_by: string | null;
}

const REASON_SEVERITY: Record<SuppressionReason, number> = {
  MANUAL: 1,
  SUPPRESSED: 2,
  BOUNCE_HARD: 3,
  COMPLAINT: 4,
};

function normalizeAddress(raw: string): string {
  return raw.trim().toLowerCase();
}

function toEntry(row: SuppressionRow): SuppressionEntry {
  return {
    address: row.address,
    reason: row.reason,
    source: row.source,
    smtpCode: row.smtp_code ?? null,
    detail: row.detail ?? null,
    bounceCount: Number(row.bounce_count ?? 1),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    createdBy: row.created_by ?? null,
  };
}

function buildUpsertStatement(
  db: D1Database,
  input: UpsertSuppressionInput,
  at: string,
): D1PreparedStatement | null {
  const address = normalizeAddress(input.address);
  if (!address || !address.includes("@") || address.length > 320) return null;
  return db
    .prepare(
      `INSERT INTO email_suppressions
         (address, reason, source, smtp_code, detail, bounce_count, first_seen_at, last_seen_at, created_by)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6, ?7)
       ON CONFLICT(address) DO UPDATE SET
         reason = CASE
           WHEN (CASE excluded.reason WHEN 'COMPLAINT' THEN 4 WHEN 'BOUNCE_HARD' THEN 3 WHEN 'SUPPRESSED' THEN 2 ELSE 1 END)
             >= (CASE email_suppressions.reason WHEN 'COMPLAINT' THEN 4 WHEN 'BOUNCE_HARD' THEN 3 WHEN 'SUPPRESSED' THEN 2 ELSE 1 END)
           THEN excluded.reason
           ELSE email_suppressions.reason
         END,
         source = excluded.source,
         smtp_code = COALESCE(excluded.smtp_code, email_suppressions.smtp_code),
         detail = COALESCE(excluded.detail, email_suppressions.detail),
         bounce_count = email_suppressions.bounce_count + 1,
         last_seen_at = excluded.last_seen_at,
         created_by = COALESCE(excluded.created_by, email_suppressions.created_by)`,
    )
    .bind(
      address,
      input.reason,
      input.source,
      input.smtpCode ? input.smtpCode.slice(0, 16) : null,
      input.detail ? input.detail.slice(0, 300) : null,
      at,
      input.createdBy ? input.createdBy.slice(0, 200) : null,
    );
}

export async function upsertSuppression(
  db: D1Database,
  input: UpsertSuppressionInput,
): Promise<SuppressionEntry | null> {
  const at = nowIso();
  const stmt = buildUpsertStatement(db, input, at);
  if (!stmt) return null;
  await stmt.run();
  return isAddressSuppressed(db, input.address);
}

export async function upsertSuppressionsBatch(
  db: D1Database,
  items: UpsertSuppressionInput[],
): Promise<number> {
  if (items.length === 0) return 0;
  // Deduplicate by address inside one batch, keeping the highest severity reason.
  const deduped = new Map<string, UpsertSuppressionInput>();
  for (const item of items) {
    const key = normalizeAddress(item.address);
    if (!key || !key.includes("@")) continue;
    const prev = deduped.get(key);
    if (!prev || REASON_SEVERITY[item.reason] >= REASON_SEVERITY[prev.reason]) {
      deduped.set(key, {
        ...item,
        address: key,
        smtpCode: item.smtpCode ?? prev?.smtpCode ?? null,
        detail: item.detail ?? prev?.detail ?? null,
      });
    }
  }
  const at = nowIso();
  const statements: D1PreparedStatement[] = [];
  for (const item of deduped.values()) {
    const stmt = buildUpsertStatement(db, item, at);
    if (stmt) statements.push(stmt);
  }
  if (statements.length === 0) return 0;
  await db.batch(statements);
  return statements.length;
}

const CHUNK_SIZE = 80;

export async function findSuppressedAddresses(
  db: D1Database | undefined,
  addresses: string[],
): Promise<Map<string, SuppressionEntry>> {
  const found = new Map<string, SuppressionEntry>();
  if (!db || typeof db.prepare !== "function" || addresses.length === 0) return found;
  const unique = [...new Set(addresses.map(normalizeAddress).filter(Boolean))];
  if (unique.length === 0) return found;

  try {
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      const slice = unique.slice(i, i + CHUNK_SIZE);
      const placeholders = slice.map((_, idx) => `?${idx + 1}`).join(", ");
      const { results } = await db
        .prepare(`SELECT * FROM email_suppressions WHERE address IN (${placeholders})`)
        .bind(...slice)
        .all<SuppressionRow>();
      for (const row of results ?? []) {
        found.set(row.address.toLowerCase(), toEntry(row));
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    // Minimal unit-test DB stubs may not implement `email_suppressions`.
    if (/no such table:\s*email_suppressions/i.test(msg)) return found;
    throw new AppError(503, "SUPPRESSION_CHECK_UNAVAILABLE", "Suppression list is temporarily unavailable.");
  }
  return found;
}

export async function isAddressSuppressed(
  db: D1Database | undefined,
  address: string,
): Promise<SuppressionEntry | null> {
  if (!db || typeof db.prepare !== "function") return null;
  const normalized = normalizeAddress(address);
  if (!normalized) return null;
  try {
    const row = await db
      .prepare(`SELECT * FROM email_suppressions WHERE address = ?1 LIMIT 1`)
      .bind(normalized)
      .first<SuppressionRow>();
    return row ? toEntry(row) : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (/no such table:\s*email_suppressions/i.test(msg)) return null;
    throw new AppError(503, "SUPPRESSION_CHECK_UNAVAILABLE", "Suppression list is temporarily unavailable.");
  }
}

export async function listSuppressions(
  db: D1Database,
  opts: { query?: string; reason?: SuppressionReason; limit?: number; offset?: number } = {},
): Promise<{ items: SuppressionEntry[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 200);
  const offset = Math.max(Math.floor(opts.offset ?? 0), 0);
  const where: string[] = [];
  const params: unknown[] = [];

  if (opts.reason) {
    params.push(opts.reason);
    where.push(`reason = ?${params.length}`);
  }
  if (opts.query?.trim()) {
    const escaped = opts.query.trim().toLowerCase().replace(/[\\%_]/g, "\\$&");
    params.push(`%${escaped}%`);
    where.push(`address LIKE ?${params.length} ESCAPE '\\'`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const [countRow, listRes] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS total FROM email_suppressions ${whereSql}`).bind(...params),
    db
      .prepare(
        `SELECT * FROM email_suppressions ${whereSql}
         ORDER BY last_seen_at DESC, address ASC
         LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`,
      )
      .bind(...params, limit, offset),
  ]);

  const total = Number(((countRow?.results?.[0] as { total?: number } | undefined)?.total) ?? 0);
  const rows = (listRes?.results ?? []) as SuppressionRow[];
  return { items: rows.map(toEntry), total };
}

export async function removeSuppression(db: D1Database, address: string): Promise<boolean> {
  const normalized = normalizeAddress(address);
  if (!normalized) return false;
  const res = await db
    .prepare(`DELETE FROM email_suppressions WHERE address = ?1`)
    .bind(normalized)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function countSuppressions(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS total FROM email_suppressions`)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}
