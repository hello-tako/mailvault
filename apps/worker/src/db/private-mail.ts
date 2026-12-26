import type { Actor } from "../auth";
import { bytesToBase64Url, newId, randomLocalPart, sha256Hex } from "../lib/util";

export const PRIVATE_MAIL_TTL_MS = 600_000;
export const PRIVATE_MAIL_MAX_ACTIVE_PER_WORKSPACE = 3;
export const PRIVATE_MAIL_MAX_INBOXES_PER_WORKSPACE = 100;
export const PRIVATE_MAIL_MAX_MESSAGES_PER_INBOX = 20;
export const PRIVATE_MAIL_MAX_BODY_CHARS = 100_000;

export interface PrivateMailboxRow {
  id: string;
  workspace_id: string;
  domain_id: string | null;
  generation: string;
  address: string;
  created_at: string;
  expires_at: string;
  state: "ACTIVE" | "EXPIRED" | "REVOKED" | "PURGED";
}

export interface PrivateMailMessageRow {
  id: string;
  inbox_id: string;
  sender: string | null;
  subject: string | null;
  preview: string;
  body_text: string | null;
  received_at: string;
}

export interface PrivateMailCursor {
  receivedAt: string;
  id: string;
}

export async function resolvePrivateMailWorkspace(
  db: D1Database,
  actor: Actor,
): Promise<string | null> {
  if (actor.authMode === "saas-session" && actor.workspaceId && actor.userId) {
    const row = await db
      .prepare(
        `SELECT m.workspace_id
           FROM workspace_members m
           JOIN users u ON u.id = m.user_id
          WHERE m.workspace_id = ?1 AND u.id = ?2 AND lower(u.email) = lower(?3)
            AND u.status = 'ACTIVE' AND m.role IN ('owner', 'admin')
          LIMIT 1`,
      )
      .bind(actor.workspaceId, actor.userId, actor.email)
      .first<{ workspace_id: string }>();
    return row?.workspace_id ?? null;
  }

  const result = await db
    .prepare(
      `SELECT m.workspace_id
         FROM workspace_members m
         JOIN users u ON u.id = m.user_id
        WHERE lower(u.email) = lower(?1) AND u.status = 'ACTIVE'
          AND m.role IN ('owner', 'admin')
        ORDER BY m.created_at ASC
        LIMIT 2`,
    )
    .bind(actor.email)
    .all<{ workspace_id: string }>();
  const rows = result.results ?? [];
  return rows.length === 1 ? rows[0]!.workspace_id : null;
}

export function privateMailWorkspaceAllowed(env: {
  PRIVATE_MAIL_ENABLED?: string;
  PRIVATE_MAIL_CANARY_WORKSPACES?: string;
}, workspaceId: string): boolean {
  if ((env.PRIVATE_MAIL_ENABLED ?? "").trim().toLowerCase() !== "true") return false;
  const allowed = (env.PRIVATE_MAIL_CANARY_WORKSPACES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return allowed.length > 0 && allowed.includes(workspaceId);
}

export async function createPrivateMailbox(
  db: D1Database,
  input: { workspaceId: string; zoneId: string; idempotencyKey: string; nowMs?: number },
): Promise<{ mailbox: PrivateMailboxRow; created: boolean }> {
  const idempotencyHash = await sha256Hex(input.idempotencyKey);
  const prior = await db
    .prepare(
      `SELECT id, workspace_id, domain_id, generation, address, created_at, expires_at, state
         FROM private_mailboxes WHERE workspace_id = ?1 AND idempotency_key_hash = ?2 LIMIT 1`,
    )
    .bind(input.workspaceId, idempotencyHash)
    .first<PrivateMailboxRow>();
  if (prior) return { mailbox: prior, created: false };

  const domain = await db
    .prepare(
      `SELECT d.id, d.name
         FROM domains d
         JOIN byoc_domains bd ON bd.cf_zone_id = d.cloudflare_zone_id
        WHERE bd.workspace_id = ?1 AND bd.cf_zone_id = ?2
          AND lower(bd.zone_status) = 'active'
          AND upper(bd.mail_status) = 'READY'
          AND upper(d.mail_status) = 'READY'
        LIMIT 1`,
    )
    .bind(input.workspaceId, input.zoneId)
    .first<{ id: string; name: string }>();
  if (!domain) throw new Error("private_mail_domain_not_owned_or_ready");

  const nowMs = input.nowMs ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PRIVATE_MAIL_TTL_MS).toISOString();
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const id = newId();
    const generation = newId();
    const address = `${randomLocalPart(24)}@${domain.name.toLowerCase()}`;
    const insert = await db
      .prepare(
        `INSERT INTO private_mailboxes
           (id, workspace_id, domain_id, generation, address, idempotency_key_hash, created_at, expires_at, state)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'ACTIVE'
          WHERE (SELECT COUNT(*) FROM private_mailboxes
                  WHERE workspace_id = ?2 AND state = 'ACTIVE' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) < ?9
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        id,
        input.workspaceId,
        domain.id,
        generation,
        address,
        idempotencyHash,
        createdAt,
        expiresAt,
        PRIVATE_MAIL_MAX_ACTIVE_PER_WORKSPACE,
      )
      .run();

    const inserted = Number(insert.meta?.changes ?? 0) > 0;
    const result = await db
      .prepare(
        `SELECT id, workspace_id, domain_id, generation, address, created_at, expires_at, state
           FROM private_mailboxes WHERE workspace_id = ?1 AND idempotency_key_hash = ?2 LIMIT 1`,
      )
      .bind(input.workspaceId, idempotencyHash)
      .first<PrivateMailboxRow>();
    if (result) return { mailbox: result, created: inserted };
    if (!inserted) throw new Error("private_mail_active_limit_or_address_collision");
  }
  throw new Error("private_mail_address_generation_failed");
}

export async function findPrivateMailboxByAddress(
  db: D1Database,
  address: string,
): Promise<PrivateMailboxRow | null> {
  return db
    .prepare(
      `SELECT id, workspace_id, domain_id, generation, address, created_at, expires_at, state
         FROM private_mailboxes WHERE lower(address) = lower(?1) LIMIT 1`,
    )
    .bind(address)
    .first<PrivateMailboxRow>();
}

export async function insertPrivateMailStaging(
  db: D1Database,
  input: {
    id: string;
    inboxId: string;
    generation: string;
    dedupeKey: string;
    sender: string | null;
    subject: string | null;
    preview: string;
    bodyText: string | null;
    receivedAt: string;
    createdAt: string;
  },
): Promise<
  | { status: "inserted"; stagingId: string }
  | { status: "duplicate"; stagingId: string; state: string }
  | { status: "expired" }
  | { status: "limit" }
> {
  const result = await db
    .prepare(
      `INSERT INTO private_mail_staging
         (id, inbox_id, generation, dedupe_key, sender, subject, preview, body_text, received_at, created_at, state)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'STAGED'
        WHERE EXISTS (
          SELECT 1 FROM private_mailboxes b
           WHERE b.id = ?2 AND b.generation = ?3 AND b.state = 'ACTIVE'
             AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             AND (SELECT COUNT(*) FROM private_mail_staging s
                   WHERE s.inbox_id = ?2 AND s.state = 'STAGED')
                 + (SELECT COUNT(*) FROM private_mail_messages m WHERE m.inbox_id = ?2) < ?11
        )
       ON CONFLICT DO NOTHING`,
    )
    .bind(
      input.id,
      input.inboxId,
      input.generation,
      input.dedupeKey,
      input.sender,
      input.subject,
      input.preview,
      input.bodyText,
      input.receivedAt,
      input.createdAt,
      PRIVATE_MAIL_MAX_MESSAGES_PER_INBOX,
    )
    .run();
  if (Number(result.meta?.changes ?? 0) > 0) return { status: "inserted", stagingId: input.id };

  const prior = await db
    .prepare(`SELECT id, state FROM private_mail_staging WHERE inbox_id = ?1 AND dedupe_key = ?2 LIMIT 1`)
    .bind(input.inboxId, input.dedupeKey)
    .first<{ id: string; state: string }>();
  if (prior) return { status: "duplicate", stagingId: prior.id, state: prior.state };
  const active = await db
    .prepare(
      `SELECT 1 AS active FROM private_mailboxes b
        WHERE b.id = ?1 AND b.generation = ?2 AND b.state = 'ACTIVE'
          AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') LIMIT 1`,
    )
    .bind(input.inboxId, input.generation)
    .first<{ active: number }>();
  return active ? { status: "limit" } : { status: "expired" };
}

export async function commitPrivateMailJob(
  db: D1Database,
  job: { inboxId: string; generation: string; stagingId: string },
): Promise<"stored" | "duplicate" | "expired"> {
  const staging = await db
    .prepare(
      `SELECT id, dedupe_key, inbox_id, generation, sender, subject, preview, body_text, received_at
         FROM private_mail_staging WHERE id = ?1 AND inbox_id = ?2 AND generation = ?3 LIMIT 1`,
    )
    .bind(job.stagingId, job.inboxId, job.generation)
    .first<{
      id: string;
      dedupe_key: string;
      inbox_id: string;
      generation: string;
      sender: string | null;
      subject: string | null;
      preview: string;
      body_text: string | null;
      received_at: string;
    }>();
  if (!staging) {
    const existing = await db
      .prepare(`SELECT 1 AS found FROM private_mail_messages WHERE id = ?1 AND inbox_id = ?2 LIMIT 1`)
      .bind(job.stagingId, job.inboxId)
      .first<{ found: number }>();
    return existing ? "duplicate" : "expired";
  }

  const insert = db.prepare(
    `INSERT INTO private_mail_messages
       (id, inbox_id, generation, dedupe_key, sender, subject, preview, body_text, received_at, created_at)
     SELECT s.id, s.inbox_id, s.generation, s.dedupe_key, s.sender, s.subject, s.preview, s.body_text,
            s.received_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       FROM private_mail_staging s
       JOIN private_mailboxes b ON b.id = s.inbox_id AND b.generation = s.generation
      WHERE s.id = ?1 AND s.state = 'STAGED' AND b.state = 'ACTIVE'
        AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     ON CONFLICT DO NOTHING`,
  ).bind(job.stagingId);
  const mark = db.prepare(
    `UPDATE private_mail_staging
        SET state = CASE WHEN EXISTS (
          SELECT 1 FROM private_mail_messages m WHERE m.id = private_mail_staging.id
        ) THEN 'COMMITTED' ELSE 'EXPIRED' END
      WHERE id = ?1 AND inbox_id = ?2 AND generation = ?3 AND state = 'STAGED'`,
  ).bind(job.stagingId, job.inboxId, job.generation);
  const results = await db.batch([insert, mark]);
  if (Number(results[0]?.meta?.changes ?? 0) > 0) return "stored";

  const committed = await db
    .prepare(`SELECT 1 AS found FROM private_mail_messages WHERE id = ?1 AND inbox_id = ?2 LIMIT 1`)
    .bind(job.stagingId, job.inboxId)
    .first<{ found: number }>();
  return committed ? "duplicate" : "expired";
}

export async function listPrivateInboxes(
  db: D1Database,
  workspaceId: string,
): Promise<Array<PrivateMailboxRow & { state: string; message_count: number }>> {
  const { results } = await db
    .prepare(
      `SELECT b.id, b.workspace_id, b.domain_id, b.generation, b.address, b.created_at, b.expires_at,
              CASE WHEN b.state = 'ACTIVE' AND b.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                   THEN 'EXPIRED' ELSE b.state END AS state,
              (SELECT COUNT(*) FROM private_mail_messages m WHERE m.inbox_id = b.id) AS message_count
         FROM private_mailboxes b
        WHERE b.workspace_id = ?1
        ORDER BY b.created_at DESC
        LIMIT ?2`,
    )
    .bind(workspaceId, PRIVATE_MAIL_MAX_INBOXES_PER_WORKSPACE)
    .all<PrivateMailboxRow & { state: string; message_count: number }>();
  return results ?? [];
}

export async function getPrivateInbox(
  db: D1Database,
  workspaceId: string,
  inboxId: string,
): Promise<(PrivateMailboxRow & { state: string; message_count: number }) | null> {
  return db
    .prepare(
      `SELECT b.id, b.workspace_id, b.domain_id, b.generation, b.address, b.created_at, b.expires_at,
              CASE WHEN b.state = 'ACTIVE' AND b.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                   THEN 'EXPIRED' ELSE b.state END AS state,
              (SELECT COUNT(*) FROM private_mail_messages m WHERE m.inbox_id = b.id) AS message_count
         FROM private_mailboxes b WHERE b.workspace_id = ?1 AND b.id = ?2 LIMIT 1`,
    )
    .bind(workspaceId, inboxId)
    .first<PrivateMailboxRow & { state: string; message_count: number }>();
}

export async function listPrivateMessages(
  db: D1Database,
  workspaceId: string,
  inboxId: string,
  limit: number,
  cursor?: PrivateMailCursor,
): Promise<PrivateMailMessageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.inbox_id, m.sender, m.subject, m.preview, m.body_text, m.received_at
         FROM private_mail_messages m
         JOIN private_mailboxes b ON b.id = m.inbox_id AND b.generation = m.generation
        WHERE b.workspace_id = ?1 AND b.id = ?2 AND b.state = 'ACTIVE'
          AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          AND (?3 IS NULL OR m.received_at < ?3 OR (m.received_at = ?3 AND m.id < ?4))
        ORDER BY m.received_at DESC, m.id DESC LIMIT ?5`,
    )
    .bind(workspaceId, inboxId, cursor?.receivedAt ?? null, cursor?.id ?? null, limit)
    .all<PrivateMailMessageRow>();
  return results ?? [];
}

export async function getPrivateMessage(
  db: D1Database,
  workspaceId: string,
  inboxId: string,
  messageId: string,
): Promise<PrivateMailMessageRow | null> {
  return db
    .prepare(
      `SELECT m.id, m.inbox_id, m.sender, m.subject, m.preview, m.body_text, m.received_at
         FROM private_mail_messages m
         JOIN private_mailboxes b ON b.id = m.inbox_id AND b.generation = m.generation
        WHERE b.workspace_id = ?1 AND b.id = ?2 AND m.id = ?3 AND b.state = 'ACTIVE'
          AND b.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        LIMIT 1`,
    )
    .bind(workspaceId, inboxId, messageId)
    .first<PrivateMailMessageRow>();
}

export async function requestPrivateMailRevoke(
  db: D1Database,
  workspaceId: string,
  inboxId: string,
): Promise<{ found: boolean; state: string; purgeState: string | null }> {
  const before = await getPrivateInbox(db, workspaceId, inboxId);
  if (!before) return { found: false, state: "NOT_FOUND", purgeState: null };
  const jobId = newId();
  await db.batch([
    db
      .prepare(
        `UPDATE private_mailboxes
            SET state = CASE
              WHEN state = 'ACTIVE' AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') THEN 'EXPIRED'
              WHEN state = 'ACTIVE' THEN 'REVOKED'
              ELSE state END
          WHERE id = ?1 AND workspace_id = ?2 AND state IN ('ACTIVE', 'EXPIRED', 'REVOKED')`,
      )
      .bind(inboxId, workspaceId),
    db
      .prepare(
        `INSERT OR IGNORE INTO private_mail_purge_jobs
           (id, inbox_id, reason, state, attempts, requested_at, created_at)
         SELECT ?1, id, CASE WHEN state = 'EXPIRED' THEN 'EXPIRED' ELSE 'REVOKED' END,
                'PENDING', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM private_mailboxes
          WHERE id = ?2 AND workspace_id = ?3 AND state IN ('EXPIRED', 'REVOKED')`,
      )
      .bind(jobId, inboxId, workspaceId),
  ]);
  const after = await getPrivateInbox(db, workspaceId, inboxId);
  const job = await db
    .prepare(`SELECT state FROM private_mail_purge_jobs WHERE inbox_id = ?1 LIMIT 1`)
    .bind(inboxId)
    .first<{ state: string }>();
  return { found: true, state: after?.state ?? before.state, purgeState: job?.state ?? null };
}

export async function sweepPrivateMail(
  db: D1Database,
  nowMs = Date.now(),
  batchSize = 100,
): Promise<{ expired: number; purged: number; failed: number }> {
  const now = new Date(nowMs).toISOString();
  const expired = await db
    .prepare(
      `UPDATE private_mailboxes SET state = 'EXPIRED'
        WHERE id IN (
          SELECT id FROM private_mailboxes
           WHERE state = 'ACTIVE' AND expires_at <= ?1
           ORDER BY expires_at ASC LIMIT ?2
        )`,
    )
    .bind(now, batchSize)
    .run();

  const pending = await db
    .prepare(
      `SELECT b.id, j.id AS job_id
         FROM private_mailboxes b
         LEFT JOIN private_mail_purge_jobs j ON j.inbox_id = b.id
        WHERE b.state IN ('EXPIRED', 'REVOKED') AND j.id IS NULL
        ORDER BY b.expires_at ASC LIMIT ?1`,
    )
    .bind(batchSize)
    .all<{ id: string; job_id: string | null }>();
  for (const row of pending.results ?? []) {
    const jobId = newId();
    await db
      .prepare(
        `INSERT OR IGNORE INTO private_mail_purge_jobs
           (id, inbox_id, reason, state, attempts, requested_at, created_at)
         SELECT ?1, id, CASE WHEN state = 'EXPIRED' THEN 'EXPIRED' ELSE 'REVOKED' END,
                'PENDING', 0, ?2, ?2 FROM private_mailboxes WHERE id = ?3 AND state IN ('EXPIRED', 'REVOKED')`,
      )
      .bind(jobId, now, row.id)
      .run();
  }

  const due = await db
    .prepare(
      `SELECT id, inbox_id
         FROM private_mail_purge_jobs
        WHERE state IN ('PENDING', 'RETRY')
           OR (state = 'PROCESSING' AND started_at <= ?1)
        ORDER BY requested_at ASC LIMIT ?2`,
    )
    .bind(new Date(nowMs - 5 * 60_000).toISOString(), batchSize)
    .all<{ id: string; inbox_id: string }>();
  let purged = 0;
  let failed = 0;
  for (const job of due.results ?? []) {
    try {
      const result = await db.batch([
        db
          .prepare(
            `UPDATE private_mail_purge_jobs
                SET state = 'PROCESSING', attempts = attempts + 1,
                    started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), error_code = NULL
              WHERE id = ?1 AND state IN ('PENDING', 'RETRY', 'PROCESSING')`,
          )
          .bind(job.id),
        db
          .prepare(
            `UPDATE private_mail_purge_jobs
                SET content_rows_removed =
                    (SELECT COUNT(*) FROM private_mail_staging WHERE inbox_id = ?1) +
                    (SELECT COUNT(*) FROM private_mail_messages WHERE inbox_id = ?1)
              WHERE id = ?2 AND state = 'PROCESSING'`,
          )
          .bind(job.inbox_id, job.id),
        db.prepare(`DELETE FROM private_mail_staging WHERE inbox_id = ?1`).bind(job.inbox_id),
        db.prepare(`DELETE FROM private_mail_messages WHERE inbox_id = ?1`).bind(job.inbox_id),
        db
          .prepare(`UPDATE private_mailboxes SET state = 'PURGED' WHERE id = ?1 AND state IN ('EXPIRED', 'REVOKED')`)
          .bind(job.inbox_id),
        db
          .prepare(
            `UPDATE private_mail_purge_jobs
                SET state = 'DONE', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), error_code = NULL
              WHERE id = ?1 AND state = 'PROCESSING'`,
          )
          .bind(job.id),
      ]);
      if (Number(result[5]?.meta?.changes ?? 0) > 0) purged += 1;
    } catch {
      failed += 1;
      await db
        .prepare(`UPDATE private_mail_purge_jobs SET state = 'RETRY', error_code = 'D1_PURGE_ERROR' WHERE id = ?1`)
        .bind(job.id)
        .run()
        .catch(() => undefined);
    }
  }
  return { expired: Number(expired.meta?.changes ?? 0), purged, failed };
}

export function encodePrivateMailCursor(cursor: PrivateMailCursor): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(cursor)));
}

export async function privateMailDedupeKey(address: string, raw: Uint8Array): Promise<string> {
  return sha256Hex(`private-mail-v1|${address.toLowerCase()}|${await sha256Hex(raw)}`);
}
