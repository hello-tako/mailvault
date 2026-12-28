/**
 * The agent side of the mail pipeline: what happens after a message is committed, and what the
 * cron sweeps. Everything here is best effort and runs detached from the delivery ack — an
 * agent feature failing must never cost the owner a message.
 */
import type { Env } from "../env";
import { log } from "../lib/logging";
import { pushToAll } from "../push";
import { expireStaleRequests, type SendRequest } from "./approvals";
import { computeAndStoreSafety, wakeAgentWaiters } from "./mailbox";
import { sweepExpiredNamespaces } from "./namespaces";
import { deliverDueWebhooks, enqueueWebhookEvent } from "./webhooks";

interface StoredRow {
  id: string;
  alias_id: string | null;
  alias_address: string | null;
  envelope_to: string | null;
  header_from: string | null;
  envelope_from: string | null;
  subject: string | null;
  received_at: string;
  extracted_codes_json: string | null;
  parsed_r2_key: string | null;
}

/** Per message: safety verdict, then `message.received` webhooks (first attempt right away). */
export async function onAgentMailStored(env: Env, messageId: string): Promise<void> {
  try {
    const row = await env.DB.prepare(
      `SELECT m.id, m.alias_id, a.address AS alias_address, m.envelope_to, m.header_from, m.envelope_from, m.subject,
              m.received_at, m.extracted_codes_json, m.parsed_r2_key
         FROM messages m LEFT JOIN aliases a ON a.id = m.alias_id WHERE m.id = ?1`,
    )
      .bind(messageId)
      .first<StoredRow>();
    if (!row) return;
    const verdict = await computeAndStoreSafety(env, row.id, row.parsed_r2_key, row.subject);
    let codes: string[] = [];
    try {
      codes = ((JSON.parse(row.extracted_codes_json ?? "[]") as Array<{ value: string; confidence: number }>) ?? [])
        .sort((a, b) => b.confidence - a.confidence)
        .map((c) => c.value);
    } catch {
      codes = [];
    }
    const ids = await enqueueWebhookEvent(env.DB, "message.received", row.id, row.alias_id, {
      messageId: row.id,
      aliasId: row.alias_id,
      alias: row.alias_address,
      to: row.envelope_to?.toLowerCase() ?? null,
      from: row.header_from ?? row.envelope_from,
      subject: row.subject,
      receivedAt: row.received_at,
      codes,
      primaryCode: codes[0] ?? null,
      quarantine: { flagged: verdict.quarantined, risk: verdict.risk, reasons: verdict.reasons },
    });
    if (ids.length) await deliverDueWebhooks(env, { ids });
  } catch (err) {
    log.warn("agent_post_commit_failed", { messageId, error: err instanceof Error ? err.message : "error" });
  }
}

/** Once per committed batch. */
export async function onAgentBatchCommitted(env: Env, messageIds: string[]): Promise<void> {
  await wakeAgentWaiters(env);
  await Promise.allSettled(messageIds.map((id) => onAgentMailStored(env, id)));
}

/** A new request needs a person: push every device (the app reads what it is) + webhook. */
export async function onSendRequestCreated(env: Env, req: SendRequest): Promise<void> {
  await Promise.allSettled([
    pushToAll(env, env.DB),
    enqueueWebhookEvent(env.DB, "send_request.created", req.id, req.aliasId, {
      sendRequestId: req.id,
      from: req.from,
      to: req.to,
      subject: req.subject,
      keyLabel: req.keyLabel,
      expiresAt: req.expiresAt,
    }).then((ids) => (ids.length ? deliverDueWebhooks(env, { ids }) : undefined)),
  ]);
}

export async function onSendRequestDecided(env: Env, req: SendRequest): Promise<void> {
  const ids = await enqueueWebhookEvent(env.DB, "send_request.decided", `${req.id}:${req.status}`, req.aliasId, {
    sendRequestId: req.id,
    status: req.status,
    decidedAt: req.decidedAt,
    error: req.error,
  }).catch(() => [] as string[]);
  if (ids.length) await deliverDueWebhooks(env, { ids }).catch(() => undefined);
}

/** Cron: expire namespaces and stale requests, retry due webhooks. */
export async function runAgentMaintenance(env: Env): Promise<void> {
  try {
    const ns = await sweepExpiredNamespaces(env.DB);
    const expired = await expireStaleRequests(env.DB);
    const hooks = await deliverDueWebhooks(env, { limit: 50 });
    if (ns.expired || expired || hooks.ok || hooks.retry || hooks.dead) {
      log.info("agent_maintenance", { namespaces: ns.expired, trashed: ns.trashed, requestsExpired: expired, ...hooks });
    }
  } catch (err) {
    log.warn("agent_maintenance_failed", { error: err instanceof Error ? err.message : "error" });
  }
}
