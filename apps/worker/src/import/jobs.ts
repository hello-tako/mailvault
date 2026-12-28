/**
 * Gmail-exit importer: pull old mail from Gmail or any IMAP server into a MailVault alias.
 *
 * Split of work (design: docs/gmail-exit/IMPORTER.md):
 *   - The Worker owns ALL state — jobs, per-folder resume cursors, counters, the encrypted
 *     source credential — and stores every message through the normal ingest path.
 *   - The IMAP/SMTP gateway VPS (apps/mail-gateway, src/importer) does the long-lived IMAP
 *     session: it claims a job over the signed /gw/v1 API, reads the source read-only
 *     (EXAMINE + BODY.PEEK), and posts each message back. A crash or restart simply lets the
 *     lease expire; the next claim resumes from the folder cursors.
 *
 * Credentials: the source password is sealed with AES-256-GCM (saas/crypto.ts envelope, key
 * from ENCRYPTION_MASTER_KEY via HKDF, AAD = "mailvault-import:<job id>") and NULLed the
 * moment the job is done, fails on authentication, is cancelled, gives up after retries, or
 * sits untouched for CREDENTIAL_TTL_MS. It never appears in a list/get response or a log.
 *
 * Dedupe: a message whose Message-ID already exists for the alias is skipped before its body
 * is even downloaded (known()), and again at store time; the ingest dedupe key (recipient +
 * raw hash) and deletion tombstones still apply underneath.
 */
import type { Env } from "../env";
import { isDevelopment } from "../env";
import { createLabel } from "../db/labels";
import { bumpMessagesSync } from "../db/sync";
import { findMessageByHeaderId } from "../gateway/mailbox";
import { AppError, badRequest, conflict, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso } from "../lib/util";
import { commitIngest, stageEmail } from "../mail/ingest";
import { decryptSecret, encryptSecret } from "../saas/crypto";

export const IMPORT_LEASE_MS = 120_000;
export const CREDENTIAL_TTL_MS = 7 * 86_400_000;
export const MAX_ATTEMPTS = 5;
export const DEFAULT_MAX_MESSAGES = 50_000;
export const MAX_ACTIVE_JOBS = 3;
export const IMPORT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

export type ImportStatus = "queued" | "running" | "paused" | "done" | "failed" | "cancelled";
export type ImportSecurity = "tls" | "starttls";
export type ImportScope = "inbox" | "all";

/** Port → transport. Plaintext IMAP is never offered. */
export const IMPORT_PORTS: Record<number, ImportSecurity> = { 993: "tls", 143: "starttls" };

export const GMAIL_PRESET = { host: "imap.gmail.com", port: 993, security: "tls" as const };

export interface ImportJobRow {
  id: string;
  alias_id: string;
  provider: string;
  host: string;
  port: number;
  security: ImportSecurity;
  username: string;
  credential_enc: string | null;
  scope: ImportScope;
  since_date: string | null;
  label_id: string | null;
  status: ImportStatus;
  error_code: string | null;
  error_detail: string | null;
  total_messages: number;
  imported: number;
  skipped_duplicate: number;
  skipped_large: number;
  failed: number;
  bytes_imported: number;
  max_messages: number;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  credential_wiped_at: string | null;
}

export interface PublicImportJob {
  id: string;
  aliasId: string;
  aliasAddress: string | null;
  provider: string;
  host: string;
  port: number;
  security: ImportSecurity;
  username: string;
  scope: ImportScope;
  sinceDate: string | null;
  status: ImportStatus;
  errorCode: string | null;
  errorDetail: string | null;
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedLarge: number;
  failed: number;
  bytesImported: number;
  maxMessages: number;
  /** True while a sealed source password is held (queued/running/paused). Never the value. */
  credentialHeld: boolean;
  /** A gateway worker is actively holding the lease right now. */
  active: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  folders: Array<{ folder: string; total: number; done: number }>;
}

const aad = (jobId: string) => `mailvault-import:${jobId}`;

/** Whether this deployment can run imports at all, and if not, why. */
export function importAvailability(env: Env): { available: boolean; reason: string | null } {
  if (!env.GATEWAY_SHARED_SECRET && !env.GATEWAY_SHARED_SECRET_NEXT) {
    return { available: false, reason: "gateway_disabled" };
  }
  if (!env.ENCRYPTION_MASTER_KEY?.trim() && !isDevelopment(env)) {
    return { available: false, reason: "encryption_key_unset" };
  }
  return { available: true, reason: null };
}

// ---------------------------------------------------------------------------------------
// Source host validation (first line of defence; the VPS re-checks the resolved IP)
// ---------------------------------------------------------------------------------------

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const BLOCKED_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"];

/**
 * A public DNS name only: no IP literals (v4 or v6), no single-label or reserved names. The
 * gateway VPS resolves the name itself and refuses private, loopback, link-local and CGNAT
 * addresses before it connects (importer/guard.ts), so DNS rebinding cannot reach the VPS's
 * own network either.
 */
export function validateSourceHost(raw: string): string {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!HOSTNAME_RE.test(host)) throw badRequest("Enter the IMAP server's host name, e.g. imap.gmail.com");
  if (/^[0-9.]+$/.test(host)) throw badRequest("IP addresses are not accepted; use the server's host name");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw badRequest("That host name is not reachable from the internet");
  }
  return host;
}

// ---------------------------------------------------------------------------------------
// Rows → public view
// ---------------------------------------------------------------------------------------

function toPublic(
  row: ImportJobRow & { address?: string | null },
  folders: Array<{ folder: string; total: number; done: number }>,
  nowMs = Date.now(),
): PublicImportJob {
  return {
    id: row.id,
    aliasId: row.alias_id,
    aliasAddress: row.address ?? null,
    provider: row.provider,
    host: row.host,
    port: row.port,
    security: row.security,
    username: row.username,
    scope: row.scope,
    sinceDate: row.since_date,
    status: row.status,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    total: row.total_messages,
    imported: row.imported,
    skippedDuplicate: row.skipped_duplicate,
    skippedLarge: row.skipped_large,
    failed: row.failed,
    bytesImported: row.bytes_imported,
    maxMessages: row.max_messages,
    credentialHeld: row.credential_enc !== null,
    active: row.status === "running" && row.lease_expires_at !== null && row.lease_expires_at > nowMs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    folders,
  };
}

async function foldersOf(db: D1Database, jobId: string) {
  const rows = await db
    .prepare(`SELECT folder, total, done FROM import_job_folders WHERE job_id = ? ORDER BY folder`)
    .bind(jobId)
    .all<{ folder: string; total: number; done: number }>();
  return rows.results ?? [];
}

async function rowById(db: D1Database, id: string) {
  return db
    .prepare(
      `SELECT j.*, a.address AS address FROM import_jobs j LEFT JOIN aliases a ON a.id = j.alias_id WHERE j.id = ?`,
    )
    .bind(id)
    .first<ImportJobRow & { address: string | null }>();
}

export async function getImportJob(db: D1Database, id: string): Promise<PublicImportJob | null> {
  const row = await rowById(db, id);
  if (!row) return null;
  return toPublic(row, await foldersOf(db, id));
}

export async function listImportJobs(db: D1Database, limit = 20): Promise<PublicImportJob[]> {
  const rows = await db
    .prepare(
      `SELECT j.*, a.address AS address FROM import_jobs j LEFT JOIN aliases a ON a.id = j.alias_id
        ORDER BY j.created_at DESC LIMIT ?`,
    )
    .bind(Math.min(Math.max(limit, 1), 100))
    .all<ImportJobRow & { address: string | null }>();
  const out: PublicImportJob[] = [];
  for (const row of rows.results ?? []) out.push(toPublic(row, await foldersOf(db, row.id)));
  return out;
}

// ---------------------------------------------------------------------------------------
// Owner actions
// ---------------------------------------------------------------------------------------

export interface CreateImportInput {
  aliasId: string;
  provider: "gmail" | "imap";
  host: string;
  port: number;
  username: string;
  password: string;
  scope: ImportScope;
  sinceDate?: string | null;
  createdBy?: string | null;
  maxMessages?: number;
}

async function ensureImportLabel(db: D1Database, username: string): Promise<string | null> {
  const name = `Imported · ${username}`.slice(0, 60);
  const existing = await db
    .prepare(`SELECT id FROM labels WHERE lower(name) = lower(?) LIMIT 1`)
    .bind(name)
    .first<{ id: string }>();
  if (existing) return existing.id;
  try {
    const label = await createLabel(db, {
      name,
      color: "#a3a3a3",
      description: "Mail copied in by the Gmail-exit importer",
    });
    return label.id;
  } catch (err) {
    // A slug clash with an unrelated label must not block the import itself.
    log.warn("import_label_failed", { error: err instanceof Error ? err.message : "error" });
    return null;
  }
}

export async function createImportJob(env: Env, input: CreateImportInput): Promise<PublicImportJob> {
  const avail = importAvailability(env);
  if (!avail.available) {
    throw new AppError(503, "IMPORT_UNAVAILABLE", `Import is not available on this deployment (${avail.reason}).`);
  }
  const db = env.DB;
  const security = IMPORT_PORTS[input.port];
  if (!security) throw badRequest("Port must be 993 (SSL/TLS) or 143 (STARTTLS)");
  const host = input.provider === "gmail" ? GMAIL_PRESET.host : validateSourceHost(input.host);
  const username = input.username.trim();
  if (!username || username.length > 254) throw badRequest("Enter the account's sign-in name");
  const password = input.password.replace(/\s+/g, input.provider === "gmail" ? "" : " ").trim();
  if (!password || password.length > 512) throw badRequest("Enter the account's password or app password");
  if (input.sinceDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.sinceDate)) throw badRequest("Bad date");

  const active = await db
    .prepare(`SELECT COUNT(*) AS n FROM import_jobs WHERE status IN ('queued','running','paused')`)
    .first<{ n: number }>();
  if (Number(active?.n ?? 0) >= MAX_ACTIVE_JOBS) {
    throw conflict(`At most ${MAX_ACTIVE_JOBS} imports can be open at once. Finish or cancel one first.`);
  }
  const dup = await db
    .prepare(
      `SELECT id FROM import_jobs WHERE alias_id = ? AND lower(host) = lower(?) AND lower(username) = lower(?)
         AND status IN ('queued','running','paused') LIMIT 1`,
    )
    .bind(input.aliasId, host, username)
    .first<{ id: string }>();
  if (dup) throw conflict("An import from this account into this address is already open.");

  const id = newId();
  const now = nowIso();
  const sealed = await encryptSecret(env, password, aad(id));
  const labelId = await ensureImportLabel(db, username);
  const maxMessages = Math.min(Math.max(input.maxMessages ?? DEFAULT_MAX_MESSAGES, 1), 500_000);
  await db
    .prepare(
      `INSERT INTO import_jobs (id, alias_id, provider, host, port, security, username, credential_enc, scope,
          since_date, label_id, status, max_messages, created_by, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'queued', ?12, ?13, ?14, ?14)`,
    )
    .bind(
      id,
      input.aliasId,
      input.provider,
      host,
      input.port,
      security,
      username,
      sealed,
      input.scope,
      input.sinceDate ?? null,
      labelId,
      maxMessages,
      input.createdBy ?? null,
      now,
    )
    .run();
  log.info("import_job_created", { id, provider: input.provider, scope: input.scope });
  return (await getImportJob(db, id))!;
}

const WIPE = `credential_enc = NULL, credential_wiped_at = COALESCE(credential_wiped_at, ?1)`;

export async function cancelImportJob(db: D1Database, id: string): Promise<PublicImportJob> {
  const now = nowIso();
  const res = await db
    .prepare(
      `UPDATE import_jobs SET status = 'cancelled', ${WIPE}, lease_owner = NULL, lease_expires_at = NULL,
          finished_at = ?1, updated_at = ?1
        WHERE id = ?2 AND status IN ('queued','running','paused','failed')`,
    )
    .bind(now, id)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) {
    const job = await getImportJob(db, id);
    if (!job) throw notFound("Import not found");
    // Already done/cancelled: still make sure nothing sealed is left behind.
    await db.prepare(`UPDATE import_jobs SET ${WIPE} WHERE id = ?2`).bind(now, id).run();
    return (await getImportJob(db, id))!;
  }
  log.info("import_job_cancelled", { id });
  return (await getImportJob(db, id))!;
}

export async function pauseImportJob(db: D1Database, id: string): Promise<PublicImportJob> {
  const now = nowIso();
  const res = await db
    .prepare(
      `UPDATE import_jobs SET status = 'paused', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1
        WHERE id = ?2 AND status IN ('queued','running')`,
    )
    .bind(now, id)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) {
    if (!(await rowById(db, id))) throw notFound("Import not found");
    throw conflict("Only a queued or running import can be paused.");
  }
  return (await getImportJob(db, id))!;
}

/**
 * Resume a paused job, or retry a failed one. A job whose credential was wiped (auth failure,
 * expiry) needs the password again; the folder cursors are kept, so it continues where it was.
 */
export async function resumeImportJob(env: Env, id: string, password?: string | null): Promise<PublicImportJob> {
  const db = env.DB;
  const row = await rowById(db, id);
  if (!row) throw notFound("Import not found");
  if (!["paused", "failed"].includes(row.status)) throw conflict("Only a paused or failed import can be resumed.");
  const now = nowIso();
  let sealed = row.credential_enc;
  if (password && password.trim()) {
    sealed = await encryptSecret(env, password.trim(), aad(id));
  }
  if (!sealed) throw new AppError(400, "PASSWORD_REQUIRED", "Enter the password again to resume this import.");
  await db
    .prepare(
      `UPDATE import_jobs SET status = 'queued', credential_enc = ?1, credential_wiped_at = NULL, attempts = 0,
          error_code = NULL, error_detail = NULL, finished_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
          updated_at = ?2
        WHERE id = ?3`,
    )
    .bind(sealed, now, id)
    .run();
  return (await getImportJob(db, id))!;
}

// ---------------------------------------------------------------------------------------
// Gateway side (signed /gw/v1/import/*)
// ---------------------------------------------------------------------------------------

export interface ClaimedJob {
  id: string;
  aliasAddress: string;
  host: string;
  port: number;
  security: ImportSecurity;
  username: string;
  password: string;
  scope: ImportScope;
  sinceDate: string | null;
  maxMessages: number;
  processed: number;
  leaseMs: number;
  folders: Array<{ folder: string; uidvalidity: number; lastUid: number }>;
}

/**
 * Hand the oldest runnable job to a gateway worker. Runnable = queued, or running with an
 * expired lease (its worker died), with a sealed credential, and not delayed by a back-off.
 * At most `maxConcurrent` jobs hold a live lease at once across all workers.
 */
export async function claimImportJob(
  env: Env,
  owner: string,
  maxConcurrent: number,
  nowMs = Date.now(),
): Promise<ClaimedJob | null> {
  const db = env.DB;
  const live = await db
    .prepare(`SELECT COUNT(*) AS n FROM import_jobs WHERE status = 'running' AND lease_expires_at > ?`)
    .bind(nowMs)
    .first<{ n: number }>();
  if (Number(live?.n ?? 0) >= maxConcurrent) return null;
  const now = nowIso();
  const row = await db
    .prepare(
      `UPDATE import_jobs SET status = 'running', lease_owner = ?1, lease_expires_at = ?2,
          started_at = COALESCE(started_at, ?3), updated_at = ?3
        WHERE id = (
          SELECT id FROM import_jobs
           WHERE status IN ('queued','running') AND credential_enc IS NOT NULL
             AND (lease_expires_at IS NULL OR lease_expires_at < ?4)
           ORDER BY created_at LIMIT 1)
          AND (lease_expires_at IS NULL OR lease_expires_at < ?4)
        RETURNING *`,
    )
    .bind(owner, nowMs + IMPORT_LEASE_MS, now, nowMs)
    .first<ImportJobRow>();
  if (!row || !row.credential_enc) return null;
  const alias = await db.prepare(`SELECT address FROM aliases WHERE id = ?`).bind(row.alias_id).first<{ address: string }>();
  if (!alias) {
    await finishImportJob(db, row.id, owner, { outcome: "failed", errorCode: "alias_gone" });
    return null;
  }
  let password: string;
  try {
    password = await decryptSecret(env, row.credential_enc, aad(row.id));
  } catch {
    await finishImportJob(db, row.id, owner, { outcome: "failed", errorCode: "credential_unreadable" });
    return null;
  }
  const folders = await db
    .prepare(`SELECT folder, uidvalidity, last_uid FROM import_job_folders WHERE job_id = ?`)
    .bind(row.id)
    .all<{ folder: string; uidvalidity: number; last_uid: number }>();
  log.info("import_job_claimed", { id: row.id, owner });
  return {
    id: row.id,
    aliasAddress: alias.address,
    host: row.host,
    port: row.port,
    security: row.security,
    username: row.username,
    password,
    scope: row.scope,
    sinceDate: row.since_date,
    maxMessages: row.max_messages,
    processed: row.imported + row.skipped_duplicate + row.skipped_large + row.failed,
    leaseMs: IMPORT_LEASE_MS,
    folders: (folders.results ?? []).map((f) => ({ folder: f.folder, uidvalidity: f.uidvalidity, lastUid: f.last_uid })),
  };
}

export class LeaseLost extends Error {
  constructor(readonly status: ImportStatus | "missing") {
    super("lease_lost");
  }
}

/** Extend the lease; throws LeaseLost when the owner paused/cancelled it or another worker took over. */
export async function heartbeat(db: D1Database, jobId: string, owner: string, nowMs = Date.now()): Promise<void> {
  const res = await db
    .prepare(
      `UPDATE import_jobs SET lease_expires_at = ?1, updated_at = ?2
        WHERE id = ?3 AND lease_owner = ?4 AND status = 'running'`,
    )
    .bind(nowMs + IMPORT_LEASE_MS, nowIso(), jobId, owner)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) {
    const row = await db.prepare(`SELECT status FROM import_jobs WHERE id = ?`).bind(jobId).first<{ status: ImportStatus }>();
    throw new LeaseLost(row?.status ?? "missing");
  }
}

export interface ProgressInput {
  folder?: string;
  uidvalidity?: number;
  /** Messages in this folder matching the job's filter (UID SEARCH count). */
  folderTotal?: number;
  skippedLarge?: number;
  /** Skipped before download because the Message-ID was already stored (known()). */
  skippedDuplicate?: number;
  failed?: number;
  /** Advance the folder cursor past UIDs that were skipped without a store call. */
  lastUid?: number;
}

/**
 * Heartbeat + folder bookkeeping. A folder seen with a new UIDVALIDITY restarts at UID 0 —
 * the source renumbered it, so the old cursor means nothing (dedupe keeps that cheap).
 */
export async function reportProgress(db: D1Database, jobId: string, owner: string, p: ProgressInput): Promise<void> {
  await heartbeat(db, jobId, owner);
  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  if (p.folder) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO import_job_folders (job_id, folder, uidvalidity, last_uid, total, done, updated_at)
             VALUES (?1, ?2, COALESCE(?3, 0), 0, COALESCE(?4, 0), 0, ?5)
           ON CONFLICT (job_id, folder) DO UPDATE SET
             last_uid = CASE WHEN ?3 IS NOT NULL AND import_job_folders.uidvalidity <> ?3 THEN 0 ELSE import_job_folders.last_uid END,
             done = CASE WHEN ?3 IS NOT NULL AND import_job_folders.uidvalidity <> ?3 THEN 0 ELSE import_job_folders.done END,
             uidvalidity = COALESCE(?3, import_job_folders.uidvalidity),
             total = COALESCE(?4, import_job_folders.total),
             updated_at = ?5`,
        )
        .bind(jobId, p.folder, p.uidvalidity ?? null, p.folderTotal ?? null, now),
    );
    if (p.lastUid) {
      stmts.push(
        db
          .prepare(
            `UPDATE import_job_folders SET last_uid = MAX(last_uid, ?1), updated_at = ?2 WHERE job_id = ?3 AND folder = ?4`,
          )
          .bind(p.lastUid, now, jobId, p.folder),
      );
    }
  }
  const skipped = (p.skippedLarge ?? 0) + (p.failed ?? 0) + (p.skippedDuplicate ?? 0);
  if (skipped > 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE import_jobs SET skipped_large = skipped_large + ?1, failed = failed + ?2,
              skipped_duplicate = skipped_duplicate + ?3, updated_at = ?4 WHERE id = ?5`,
        )
        .bind(p.skippedLarge ?? 0, p.failed ?? 0, p.skippedDuplicate ?? 0, now, jobId),
    );
    if (p.folder) {
      stmts.push(
        db
          .prepare(`UPDATE import_job_folders SET done = done + ?1 WHERE job_id = ?2 AND folder = ?3`)
          .bind(skipped, jobId, p.folder),
      );
    }
  }
  // Job total = sum of the folder totals.
  stmts.push(
    db
      .prepare(
        `UPDATE import_jobs SET total_messages = (SELECT COALESCE(SUM(total), 0) FROM import_job_folders WHERE job_id = ?1)
          WHERE id = ?1`,
      )
      .bind(jobId),
  );
  await db.batch(stmts);
}

function normalizeMessageId(raw: string): string {
  return raw.trim().replace(/^<|>$/g, "");
}

/** Which of these Message-IDs the alias already holds (checked before downloading bodies). */
export async function knownMessageIds(db: D1Database, jobId: string, ids: string[]): Promise<string[]> {
  const job = await db.prepare(`SELECT alias_id FROM import_jobs WHERE id = ?`).bind(jobId).first<{ alias_id: string }>();
  if (!job) throw notFound("Import not found");
  const out: string[] = [];
  for (const raw of ids.slice(0, 200)) {
    const id = normalizeMessageId(raw);
    if (id && (await findMessageByHeaderId(db, job.alias_id, id))) out.push(raw);
  }
  return out;
}

/** First RFC 5322 header value of `name` in a raw message (unfolded), or null. */
export function rawHeader(raw: Uint8Array, name: string): string | null {
  const head = new TextDecoder("latin1").decode(raw.subarray(0, Math.min(raw.byteLength, 65_536)));
  const end = head.search(/\r?\n\r?\n/);
  const block = (end >= 0 ? head.slice(0, end) : head).replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name.replace(/[-]/g, "\\-")}:[ \\t]*(.*)$`, "im");
  const m = re.exec(block);
  return m?.[1]?.trim() || null;
}

export function addressOf(header: string | null): string {
  if (!header) return "";
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(header);
  if (angle?.[1]) return angle[1].toLowerCase();
  const bare = /([^\s<>",;:]+@[^\s<>",;:]+)/.exec(header);
  return bare?.[1]?.toLowerCase() ?? "";
}

export interface ImportMessageInput {
  folder: string;
  uid: number;
  flags: string[];
  internalDate: string | null;
  /** INBOX lands in the inbox; anything else is filed as archived. */
  archive: boolean;
}

export type ImportMessageResult = "stored" | "duplicate" | "rejected" | "limit";

/** Store one message from the source mailbox and advance the cursor. */
export async function importMessage(
  env: Env,
  jobId: string,
  owner: string,
  input: ImportMessageInput,
  raw: Uint8Array,
): Promise<ImportMessageResult> {
  const db = env.DB;
  await heartbeat(db, jobId, owner);
  const job = await db
    .prepare(
      `SELECT j.alias_id, j.label_id, j.max_messages, j.imported, a.address FROM import_jobs j
         JOIN aliases a ON a.id = j.alias_id WHERE j.id = ?`,
    )
    .bind(jobId)
    .first<{ alias_id: string; label_id: string | null; max_messages: number; imported: number; address: string }>();
  if (!job) throw notFound("Import not found");
  const now = nowIso();
  const advance = (column: "imported" | "skipped_duplicate" | "failed", bytes = 0) =>
    db.batch([
      db
        .prepare(
          `UPDATE import_jobs SET ${column} = ${column} + 1, bytes_imported = bytes_imported + ?1, updated_at = ?2 WHERE id = ?3`,
        )
        .bind(bytes, now, jobId),
      db
        .prepare(
          `INSERT INTO import_job_folders (job_id, folder, uidvalidity, last_uid, total, done, updated_at)
             VALUES (?1, ?2, 0, ?3, 0, 1, ?4)
           ON CONFLICT (job_id, folder) DO UPDATE SET last_uid = MAX(last_uid, ?3), done = done + 1, updated_at = ?4`,
        )
        .bind(jobId, input.folder, input.uid, now),
    ]);

  if (job.imported >= job.max_messages) return "limit";

  const headerMessageId = rawHeader(raw, "Message-ID");
  if (headerMessageId && (await findMessageByHeaderId(db, job.alias_id, normalizeMessageId(headerMessageId)))) {
    await advance("skipped_duplicate");
    return "duplicate";
  }

  let receivedAt = now;
  const source = input.internalDate ?? rawHeader(raw, "Date");
  if (source) {
    const d = new Date(source);
    if (!Number.isNaN(d.getTime()) && d.getTime() < Date.now() + 86_400_000) receivedAt = d.toISOString();
  }
  const envelopeFrom = addressOf(rawHeader(raw, "Return-Path")) || addressOf(rawHeader(raw, "From")) || "import@mailvault.invalid";

  let rejected: string | null = null;
  const staged = await stageEmail(
    {
      from: envelopeFrom,
      to: job.address,
      headers: new Headers(),
      raw: new Response(raw).body as ReadableStream<Uint8Array>,
      rawSize: raw.byteLength,
      setReject: (reason) => {
        rejected = reason;
      },
    },
    env,
    db,
    env.MAIL_BUCKET,
    { import: { receivedAt }, traceId: `import-${jobId}` },
  );
  if (staged.status === "duplicate") {
    await advance("skipped_duplicate");
    return "duplicate";
  }
  if (staged.status !== "staged") {
    log.info("import_message_rejected", { jobId, reason: rejected ?? "rejected" });
    await advance("failed");
    return "rejected";
  }
  const result = await commitIngest(staged.job, db, env.MAIL_BUCKET, env);
  if (result.status !== "stored") {
    await advance("skipped_duplicate");
    return "duplicate";
  }
  const flags = new Set(input.flags.map((f) => f.toLowerCase().replace(/^\\/, "")));
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`UPDATE messages SET is_read = ?1, starred = ?2, archived = ?3 WHERE id = ?4`)
      .bind(flags.has("seen") ? 1 : 0, flags.has("flagged") ? 1 : 0, input.archive ? 1 : 0, result.messageId),
  ];
  if (job.label_id) {
    stmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO message_labels (message_id, label_id, created_at) VALUES (?1, ?2, ?3)`)
        .bind(result.messageId, job.label_id, now),
    );
  }
  await db.batch(stmts);
  await bumpMessagesSync(db, [result.messageId], "upsert").catch(() => undefined);
  await advance("imported", raw.byteLength);
  return "stored";
}

export interface FinishInput {
  outcome: "done" | "failed" | "retry";
  errorCode?: string | null;
  errorDetail?: string | null;
}

/** Errors that mean the credential itself is wrong: wipe it, the owner must re-enter it. */
const AUTH_ERRORS = new Set(["auth_failed", "credential_unreadable", "alias_gone"]);

export async function finishImportJob(db: D1Database, jobId: string, owner: string, f: FinishInput): Promise<ImportStatus> {
  const now = nowIso();
  const row = await db
    .prepare(`SELECT status, lease_owner, attempts FROM import_jobs WHERE id = ?`)
    .bind(jobId)
    .first<{ status: ImportStatus; lease_owner: string | null; attempts: number }>();
  if (!row) throw notFound("Import not found");
  if (row.status !== "running" || row.lease_owner !== owner) throw new LeaseLost(row.status);
  const detail = f.errorDetail ? f.errorDetail.slice(0, 300) : null;
  if (f.outcome === "retry" && row.attempts + 1 < MAX_ATTEMPTS && !AUTH_ERRORS.has(f.errorCode ?? "")) {
    // Back off 1, 2, 4, 8 minutes; the lease_expires_at in the future keeps it unclaimable.
    const delay = 60_000 * 2 ** row.attempts;
    await db
      .prepare(
        `UPDATE import_jobs SET status = 'queued', attempts = attempts + 1, lease_owner = NULL, lease_expires_at = ?1,
            error_code = ?2, error_detail = ?3, updated_at = ?4 WHERE id = ?5`,
      )
      .bind(Date.now() + delay, f.errorCode ?? "transient", detail, now, jobId)
      .run();
    return "queued";
  }
  const status: ImportStatus = f.outcome === "done" ? "done" : "failed";
  await db
    .prepare(
      `UPDATE import_jobs SET status = ?2, ${WIPE}, lease_owner = NULL, lease_expires_at = NULL,
          error_code = ?3, error_detail = ?4, finished_at = ?1, updated_at = ?1 WHERE id = ?5`,
    )
    .bind(
      now,
      status,
      status === "done" ? (f.errorCode === "limit_reached" ? "limit_reached" : null) : (f.errorCode ?? "failed"),
      status === "done" ? null : detail,
      jobId,
    )
    .run();
  log.info("import_job_finished", { id: jobId, status, error: f.errorCode ?? null });
  return status;
}

/**
 * Hourly: no sealed credential outlives CREDENTIAL_TTL_MS of inactivity, and a job whose
 * worker vanished long ago is marked failed instead of sitting "running" forever.
 */
export async function sweepImportCredentials(db: D1Database, nowMs = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - CREDENTIAL_TTL_MS).toISOString();
  const now = new Date(nowMs).toISOString();
  const res = await db
    .prepare(
      `UPDATE import_jobs SET ${WIPE},
          status = CASE WHEN status IN ('queued','running','paused') THEN 'failed' ELSE status END,
          error_code = CASE WHEN status IN ('queued','running','paused') THEN 'expired' ELSE error_code END,
          lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1
        WHERE credential_enc IS NOT NULL AND updated_at < ?2`,
    )
    .bind(now, cutoff)
    .run();
  return Number(res.meta?.changes ?? 0);
}

export const __test = { aad };
