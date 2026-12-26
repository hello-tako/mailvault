import { MAX_SCHEDULE_HORIZON_SECONDS, SendStatus } from "@mailvault/shared";
import type { Env } from "../env";
import { extendStagedAttachmentsExpiry } from "../db/staged-attachments";
import { badRequest } from "../lib/errors";
import { notifySendFailed } from "../live/hub";
import { log } from "../lib/logging";
import { newId, nowIso } from "../lib/util";
import { deleteKeys, getObject, putParsed } from "../storage/r2";
import { forwardMessage, sendOutbound, sendReply } from "./send";

export interface ScheduledSendInput {
  id?: string;
  workspaceId: string;
  kind: "compose" | "reply" | "forward";
  payload: Record<string, unknown>;
  delaySeconds: number;
  /** Optional explicit ISO target time (enables durable scheduling up to 365 days). */
  sendAt?: string;
  /** Allow scheduling beyond Cloudflare Queues' 24h cap (backed by D1 + Workflows). */
  allowLongHorizon?: boolean;
}

const MIN_DELAY = 5;
export const QUEUE_MAX_DELAY_SECONDS = 86_400;
const D1_INLINE_PAYLOAD_CAP = 48 * 1024;

export async function scheduleSend(
  db: D1Database,
  input: ScheduledSendInput,
  bucket?: R2Bucket,
): Promise<{ id: string; sendAt: string; delaySeconds: number; longHorizon: boolean }> {
  const maxDelay =
    input.sendAt || input.allowLongHorizon
      ? MAX_SCHEDULE_HORIZON_SECONDS
      : QUEUE_MAX_DELAY_SECONDS;

  let rawDelay = input.delaySeconds;
  if (input.sendAt) {
    const parsedMs = Date.parse(input.sendAt);
    if (!Number.isNaN(parsedMs)) {
      rawDelay = Math.round((parsedMs - Date.now()) / 1000);
    }
  }
  const delay = Math.min(Math.max(Math.round(rawDelay), MIN_DELAY), maxDelay);
  const id = input.id ?? newId();
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) throw badRequest("A workspace is required to schedule a send.");
  const now = nowIso();
  const sendAtMs = Date.now() + delay * 1000;
  const sendAt = new Date(sendAtMs).toISOString();
  const fullPayload: Record<string, unknown> = {
    ...input.payload,
    idempotencyKey: `sched-${id}`,
    scheduledKind: input.kind,
  };
  // Validate ownership and extend TTL before writing a large payload object to R2.
  if (Array.isArray(fullPayload.stagedAttachmentIds) && fullPayload.stagedAttachmentIds.length > 0) {
    const ids = fullPayload.stagedAttachmentIds.filter((x): x is string => typeof x === "string");
    const minExpiresAt = new Date(sendAtMs + 24 * 60 * 60 * 1000).toISOString();
    await extendStagedAttachmentsExpiry(db, ids, workspaceId, minExpiresAt);
  }
  let serialized = JSON.stringify(fullPayload);
  if (bucket && serialized.length > D1_INLINE_PAYLOAD_CAP) {
    const r2PayloadKey = `scheduled/${id}.json`;
    await putParsed(bucket, r2PayloadKey, fullPayload);
    serialized = JSON.stringify({
      r2PayloadKey,
      scheduledKind: input.kind,
      subject: typeof fullPayload.subject === "string" ? fullPayload.subject : null,
      to: Array.isArray(fullPayload.to) ? fullPayload.to : undefined,
      replyToMessageId:
        typeof fullPayload.replyToMessageId === "string" ? fullPayload.replyToMessageId : undefined,
      forwardOfMessageId:
        typeof fullPayload.forwardOfMessageId === "string"
          ? fullPayload.forwardOfMessageId
          : undefined,
    });
  }
  // Migration 0025 constrains `kind IN ('compose', 'reply')`; forwards travel under `'compose'`
  // in the column with `scheduledKind: 'forward'` recorded in `payload_json`.
  const dbKind = input.kind === "reply" ? "reply" : "compose";
  await db
    .prepare(
      `INSERT INTO scheduled_sends (id, workspace_id, kind, payload_json, send_at, state, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'WAITING', ?6, ?6)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(id, workspaceId, dbKind, serialized, sendAt, now)
    .run();
  return { id, sendAt, delaySeconds: delay, longHorizon: delay > QUEUE_MAX_DELAY_SECONDS };
}

/** What the Sent strip shows: sends still waiting, oldest first. */
export async function listWaitingScheduled(db: D1Database, workspaceId: string): Promise<
  Array<{ id: string; kind: string; sendAt: string; subject: string | null; to: string | null }>
> {
  const { results } = await db
    .prepare(
      `SELECT id, kind, send_at, payload_json FROM scheduled_sends
       WHERE workspace_id = ?1 AND state = 'WAITING' AND (error IS NULL OR error NOT LIKE '__CLAIM__:%')
       ORDER BY send_at ASC LIMIT 20`,
    )
    .bind(workspaceId)
    .all<{ id: string; kind: string; send_at: string; payload_json: string }>();
  return (results ?? []).map((r) => {
    const payload = JSON.parse(r.payload_json) as {
      scheduledKind?: string;
      subject?: string | null;
      to?: string[];
    };
    return {
      id: r.id,
      kind: typeof payload.scheduledKind === "string" ? payload.scheduledKind : r.kind,
      sendAt: r.send_at,
      subject: payload.subject ?? null,
      to: Array.isArray(payload.to) ? payload.to.join(", ") : null,
    };
  });
}

export async function cancelScheduledSend(
  db: D1Database,
  id: string,
  workspaceId: string,
  bucket?: R2Bucket,
): Promise<boolean> {
  const existing = await db
    .prepare(
      `SELECT payload_json FROM scheduled_sends
        WHERE id = ?1 AND workspace_id = ?2 AND state = 'WAITING' AND (error IS NULL OR error NOT LIKE '__CLAIM__:%')`,
    )
    .bind(id, workspaceId)
    .first<{ payload_json: string }>();
  const res = await db
    .prepare(
      `UPDATE scheduled_sends SET state = 'CANCELLED', updated_at = ?2
        WHERE id = ?1 AND workspace_id = ?3 AND state = 'WAITING' AND (error IS NULL OR error NOT LIKE '__CLAIM__:%')`,
    )
    .bind(id, nowIso(), workspaceId)
    .run();
  const changed = (res.meta.changes ?? 0) > 0;
  if (changed && bucket && existing?.payload_json) {
    try {
      const parsed = JSON.parse(existing.payload_json) as { r2PayloadKey?: string };
      if (parsed.r2PayloadKey) await deleteKeys(bucket, [parsed.r2PayloadKey]);
    } catch {
      /* ignore malformed metadata */
    }
  }
  return changed;
}

/**
 * The queue's callback: atomically claim and run one scheduled send.
 * Uses an in-row claim token inside `error` while `state = 'WAITING'` to respect the schema's
 * `state IN ('WAITING', 'SENT', 'CANCELLED', 'FAILED')` CHECK constraint without migrations.
 */
export async function processScheduledSend(
  env: Env,
  id: string,
  opts: { requireDue?: boolean } = {},
): Promise<"sent" | "skipped" | "failed"> {
  const db = env.DB;
  const claimNow = nowIso();
  const claimToken = `__CLAIM__:${newId()}`;
  const staleCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const dueClause = opts.requireDue ? "AND send_at <= ?3" : "";
  const row = await db
    .prepare(
      `UPDATE scheduled_sends
          SET error = ?2, updated_at = ?3
        WHERE id = ?1 AND state = 'WAITING'
          AND workspace_id IS NOT NULL
          ${dueClause}
          AND (error IS NULL OR (error LIKE '__CLAIM__:%' AND updated_at <= ?4))
       RETURNING id, workspace_id, kind, payload_json, state`,
    )
    .bind(id, claimToken, claimNow, staleCutoff)
    .first<{ id: string; workspace_id: string; kind: string; payload_json: string; state: string }>();
  if (!row) return "skipped";

  let payload = JSON.parse(row.payload_json) as Record<string, unknown> & {
    r2PayloadKey?: string;
    scheduledKind?: string;
    idempotencyKey?: string;
    replyToMessageId?: string;
    forwardOfMessageId?: string;
  };
  const r2Key = payload.r2PayloadKey;
  if (r2Key) {
    const obj = await getObject(env.MAIL_BUCKET, r2Key);
    if (!obj) {
      await db
        .prepare(`UPDATE scheduled_sends SET state = 'FAILED', error = ?2, updated_at = ?3 WHERE id = ?1`)
        .bind(id, "STAGED_PAYLOAD_MISSING: scheduled payload missing from R2", nowIso())
        .run();
      return "failed";
    }
    payload = (await obj.json()) as typeof payload;
  }

  const effectiveKind =
    row.kind === "reply" || payload.scheduledKind === "reply"
      ? "reply"
      : row.kind === "forward" || payload.scheduledKind === "forward" || !!payload.forwardOfMessageId
        ? "forward"
        : "compose";
  const scopedPayload = { ...payload, workspaceId: row.workspace_id };

  const TRANSIENT_CODES = new Set(["SEND_IN_PROGRESS", "RATE_LIMITED"]);
  let result;
  try {
    if (effectiveKind === "reply") {
      if (!payload.replyToMessageId) {
        result = { ok: false as const, code: "MISSING_PARENT", message: "Missing replyToMessageId on scheduled reply." };
      } else {
        result = await sendReply(String(payload.replyToMessageId), scopedPayload as never, env, db, env.MAIL_BUCKET);
      }
    } else if (effectiveKind === "forward") {
      if (!payload.forwardOfMessageId) {
        result = { ok: false as const, code: "MISSING_PARENT", message: "Missing forwardOfMessageId on scheduled forward." };
      } else {
        result = await forwardMessage(String(payload.forwardOfMessageId), scopedPayload as never, env, db, env.MAIL_BUCKET);
      }
    } else {
      result = await sendOutbound(scopedPayload as never, env, db, env.MAIL_BUCKET);
    }
  } catch (err) {
    // Release the claim so the queue consumer's exponential backoff retry can execute instead of skipping.
    await db
      .prepare(`UPDATE scheduled_sends SET error = NULL, updated_at = ?3 WHERE id = ?1 AND error = ?2`)
      .bind(id, claimToken, nowIso())
      .run()
      .catch(() => undefined);
    throw err;
  }

  const now = nowIso();
  if (result.ok) {
    const isUnknown = result.outcome.status === SendStatus.Unknown;
    await db
      .prepare(
        `UPDATE scheduled_sends
            SET state = 'SENT',
                payload_json = CASE WHEN ?5 = 1 THEN payload_json ELSE '{}' END,
                message_id = ?2,
                error = ?6,
                updated_at = ?3
          WHERE id = ?1 AND error = ?4`,
      )
      .bind(
        id,
        result.outcome.id,
        now,
        claimToken,
        isUnknown ? 1 : 0,
        isUnknown ? "PROVIDER_ACCEPTANCE_UNKNOWN: operator reconciliation required" : null,
      )
      .run();
    if (r2Key && !isUnknown) {
      await deleteKeys(env.MAIL_BUCKET, [r2Key]).catch(() => undefined);
    }
    log.info("scheduled_send_sent", { id, messageId: result.outcome.id, unknownAcceptance: isUnknown });
    return "sent";
  }

  if (TRANSIENT_CODES.has(result.code)) {
    // Keep R2 payload intact and release claim so queue retry or cron can retry cleanly.
    await db
      .prepare(`UPDATE scheduled_sends SET error = NULL, updated_at = ?3 WHERE id = ?1 AND error = ?2`)
      .bind(id, claimToken, now)
      .run()
      .catch(() => undefined);
    log.warn("scheduled_send_transient_retry", { id, errorCode: result.code });
    throw new Error(`scheduled_send_transient:${result.code}`);
  }

  await db
    .prepare(
      `UPDATE scheduled_sends SET state = 'FAILED', error = ?2, updated_at = ?3
        WHERE id = ?1 AND error = ?4`,
    )
    .bind(id, `${result.code}: ${result.message}`, now, claimToken)
    .run();
  if (r2Key) {
    await deleteKeys(env.MAIL_BUCKET, [r2Key]).catch(() => undefined);
  }
  await notifySendFailed(env).catch(() => undefined);
  log.warn("scheduled_send_failed", { id, errorCode: result.code, message: result.message });
  return "failed";
}

/**
 * Sweep overdue WAITING scheduled sends whose queue trigger failed/expired, as well as any
 * long-horizon (>24h) scheduled sends whose `send_at <= now`.
 */
export async function sweepOverdueScheduledSends(env: Env, limit = 20): Promise<number> {
  const shortCutoff = new Date(Date.now() - 30_000).toISOString();
  const longCutoff = nowIso();
  const { results } = await env.DB
    .prepare(
      `SELECT id FROM scheduled_sends
        WHERE state = 'WAITING' AND workspace_id IS NOT NULL
          AND (
            send_at <= ?1
            OR (send_at <= ?2 AND (julianday(send_at) - julianday(created_at)) > 1.0)
          )
        ORDER BY send_at ASC LIMIT ?3`,
    )
    .bind(shortCutoff, longCutoff, limit)
    .all<{ id: string }>();
  let processed = 0;
  for (const row of results ?? []) {
    try {
      const outcome = await processScheduledSend(env, row.id, { requireDue: true });
      if (outcome !== "skipped") processed += 1;
    } catch (err) {
      log.warn("scheduled_sweep_item_retry", {
        id: row.id,
        error: err instanceof Error ? err.message : "error",
      });
    }
  }
  return processed;
}
