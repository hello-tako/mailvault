/**
 * The approval queue. An agent with the `send` scope can only file a request; the message is
 * written to the normal send path when — and only when — a signed-in person approves it in the
 * web app. Requests are plain text (no HTML, no attachments), capped in recipients and size,
 * counted against a per-key daily budget, and expire after 24 hours if nobody decides.
 */
import type { Env } from "../env";
import { newId, nowIso } from "../lib/util";
import { sendOutbound } from "../mail/send";

export const APPROVAL_LIMITS = {
  maxRecipients: 10,
  maxSubject: 300,
  maxBody: 100_000,
  maxPendingPerKey: 20,
  ttlHours: 24,
} as const;

export type SendRequestStatus = "PENDING" | "APPROVED" | "SENT" | "FAILED" | "REJECTED" | "EXPIRED" | "CANCELLED";

export interface SendRequest {
  id: string;
  keyId: string | null;
  keyLabel: string | null;
  aliasId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  replyToMessageId: string | null;
  reason: string | null;
  status: SendRequestStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  error: { code: string; message: string } | null;
}

interface Row {
  id: string;
  key_id: string | null;
  key_label: string | null;
  alias_id: string;
  from_address: string;
  to_json: string;
  cc_json: string;
  subject: string;
  text_body: string;
  reply_to_message_id: string | null;
  reason: string | null;
  status: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: string | null;
  error_code: string | null;
  error_message: string | null;
}

function arr(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function toReq(r: Row): SendRequest {
  return {
    id: r.id,
    keyId: r.key_id,
    keyLabel: r.key_label,
    aliasId: r.alias_id,
    from: r.from_address,
    to: arr(r.to_json),
    cc: arr(r.cc_json),
    subject: r.subject,
    text: r.text_body,
    replyToMessageId: r.reply_to_message_id,
    reason: r.reason,
    status: r.status as SendRequestStatus,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
    decidedBy: r.decided_by,
    error: r.error_code ? { code: r.error_code, message: r.error_message ?? "" } : null,
  };
}

export async function countPendingForKey(db: D1Database, keyId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM agent_send_requests WHERE key_id = ?1 AND status = 'PENDING' AND expires_at > ?2`)
    .bind(keyId, nowIso())
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function countRequestsToday(db: D1Database, keyId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM agent_send_requests WHERE key_id = ?1 AND created_at > ?2`)
    .bind(keyId, since)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function createSendRequest(
  db: D1Database,
  input: {
    keyId: string;
    keyLabel: string;
    aliasId: string;
    from: string;
    to: string[];
    cc: string[];
    subject: string;
    text: string;
    replyToMessageId?: string | null;
    reason?: string | null;
  },
): Promise<SendRequest> {
  const now = new Date();
  const row: Row = {
    id: newId(),
    key_id: input.keyId,
    key_label: input.keyLabel,
    alias_id: input.aliasId,
    from_address: input.from,
    to_json: JSON.stringify(input.to),
    cc_json: JSON.stringify(input.cc),
    subject: input.subject,
    text_body: input.text,
    reply_to_message_id: input.replyToMessageId ?? null,
    reason: input.reason ?? null,
    status: "PENDING",
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + APPROVAL_LIMITS.ttlHours * 3600_000).toISOString(),
    decided_at: null,
    decided_by: null,
    error_code: null,
    error_message: null,
  };
  await db
    .prepare(
      `INSERT INTO agent_send_requests (id, key_id, key_label, alias_id, from_address, to_json, cc_json, subject, text_body,
         reply_to_message_id, reason, status, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'PENDING', ?12, ?13)`,
    )
    .bind(
      row.id, row.key_id, row.key_label, row.alias_id, row.from_address, row.to_json, row.cc_json, row.subject, row.text_body,
      row.reply_to_message_id, row.reason, row.created_at, row.expires_at,
    )
    .run();
  return toReq(row);
}

export async function getSendRequest(db: D1Database, id: string): Promise<SendRequest | null> {
  const r = await db.prepare(`SELECT * FROM agent_send_requests WHERE id = ?1`).bind(id).first<Row>();
  return r ? toReq(r) : null;
}

export async function listSendRequests(
  db: D1Database,
  opts: { status?: SendRequestStatus | "ALL"; keyId?: string; limit?: number } = {},
): Promise<SendRequest[]> {
  await expireStaleRequests(db);
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.status && opts.status !== "ALL") {
    binds.push(opts.status);
    where.push(`status = ?${binds.length}`);
  }
  if (opts.keyId) {
    binds.push(opts.keyId);
    where.push(`key_id = ?${binds.length}`);
  }
  binds.push(Math.min(Math.max(1, opts.limit ?? 50), 200));
  const { results } = await db
    .prepare(`SELECT * FROM agent_send_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?${binds.length}`)
    .bind(...binds)
    .all<Row>();
  return (results ?? []).map(toReq);
}

export async function expireStaleRequests(db: D1Database): Promise<number> {
  const res = await db
    .prepare(`UPDATE agent_send_requests SET status = 'EXPIRED', decided_at = ?1 WHERE status = 'PENDING' AND expires_at <= ?1`)
    .bind(nowIso())
    .run();
  return Number(res.meta.changes ?? 0);
}

/**
 * Claim a PENDING request for a decision. The conditional UPDATE is the lock: two tabs
 * approving at once cannot both send, because only one of them flips PENDING.
 */
async function claim(db: D1Database, id: string, to: "APPROVED" | "REJECTED" | "CANCELLED", by: string, keyId?: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE agent_send_requests SET status = ?2, decided_at = ?3, decided_by = ?4
        WHERE id = ?1 AND status = 'PENDING' AND expires_at > ?3 ${keyId ? "AND key_id = ?5" : ""}`,
    )
    .bind(id, to, nowIso(), by, ...(keyId ? [keyId] : []))
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function rejectSendRequest(db: D1Database, id: string, by: string): Promise<boolean> {
  return claim(db, id, "REJECTED", by);
}

export async function cancelSendRequest(db: D1Database, id: string, keyId: string): Promise<boolean> {
  return claim(db, id, "CANCELLED", `key:${keyId}`, keyId);
}

/** Approve and send through the normal outbound path (same checks as the composer). */
export async function approveSendRequest(env: Env, id: string, by: string): Promise<SendRequest | null> {
  if (!(await claim(env.DB, id, "APPROVED", by))) return null;
  const req = (await getSendRequest(env.DB, id))!;
  const result = await sendOutbound(
    {
      idempotencyKey: `agent-approval-${req.id}`,
      fromAddress: req.from,
      to: req.to,
      cc: req.cc,
      subject: req.subject,
      text: req.text,
      ...(req.replyToMessageId ? { replyToMessageId: req.replyToMessageId } : {}),
    },
    env,
    env.DB,
    env.MAIL_BUCKET,
  );
  if (result.ok) {
    const outboundId = result.outcome.id;
    await env.DB.prepare(`UPDATE agent_send_requests SET status = 'SENT', outbound_message_id = ?2 WHERE id = ?1`).bind(id, outboundId).run();
  } else {
    await env.DB.prepare(`UPDATE agent_send_requests SET status = 'FAILED', error_code = ?2, error_message = ?3 WHERE id = ?1`)
      .bind(id, result.code, result.message.slice(0, 500))
      .run();
  }
  return getSendRequest(env.DB, id);
}
