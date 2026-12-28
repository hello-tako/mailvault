/**
 * Signed outbound webhooks for agents and CI.
 *
 * Each delivery is a POST of a small JSON document — metadata, the one-time codes and the
 * quarantine verdict, never the body — signed the way Stripe and Standard Webhooks sign:
 *
 *   X-MailVault-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *   X-MailVault-Event:     message.received
 *   X-MailVault-Delivery:  <delivery id>   (stable across retries — dedupe on it)
 *
 * The first attempt runs right after the message is committed; failures are retried by the cron
 * with exponential backoff (1m, 2m, 4m … capped at 6h) for up to 8 attempts. Twenty failures in a
 * row disable the hook so a dead endpoint stops costing anything; the owner re-enables it.
 *
 * The URL must be public https: no IP literals in private/link-local ranges, no localhost, no
 * credentials in the URL, and redirects are not followed.
 */
import type { Env } from "../env";
import { decryptSecret, encryptSecret } from "../saas/crypto";
import { isDevelopment } from "../env";
import { log } from "../lib/logging";
import { newId, nowIso, randomToken } from "../lib/util";

export const WEBHOOK_EVENTS = ["message.received", "send_request.created", "send_request.decided"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_LIMITS = {
  maxHooks: 10,
  maxAttempts: 8,
  disableAfterFailures: 20,
  timeoutMs: 10_000,
  backoffBaseSec: 60,
  backoffMaxSec: 6 * 3600,
} as const;

const AAD = "mailvault-agent-webhook-v1";

export interface AgentWebhook {
  id: string;
  label: string;
  url: string;
  secretHint: string;
  events: WebhookEvent[];
  aliasIds: string[];
  createdAt: string;
  disabledAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

interface HookRow {
  id: string;
  label: string;
  url: string;
  secret_enc: string;
  secret_hint: string;
  events: string;
  alias_ids_json: string;
  created_at: string;
  disabled_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
}

function toHook(r: HookRow): AgentWebhook {
  let aliasIds: string[] = [];
  try {
    aliasIds = JSON.parse(r.alias_ids_json) as string[];
  } catch {
    aliasIds = [];
  }
  return {
    id: r.id,
    label: r.label,
    url: r.url,
    secretHint: r.secret_hint,
    events: r.events.split(",").filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e)),
    aliasIds,
    createdAt: r.created_at,
    disabledAt: r.disabled_at,
    lastOkAt: r.last_ok_at,
    lastError: r.last_error,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
  };
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  );
}

/** Returns an error message, or null when the URL is an acceptable webhook target. */
export function checkWebhookUrl(raw: string, env: Pick<Env, "ENVIRONMENT">): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Not a valid URL.";
  }
  const dev = isDevelopment(env as Env);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";
  if (url.protocol !== "https:" && !(dev && url.protocol === "http:" && local)) return "Webhook URLs must use https.";
  if (url.username || url.password) return "Credentials in the URL are not allowed.";
  if (dev && local) return null;
  if (local || host.endsWith(".local") || host.endsWith(".internal") || host === "metadata.google.internal") return "Private hosts are not allowed.";
  if (isPrivateIpv4(host)) return "Private IP addresses are not allowed.";
  if (host.includes(":")) {
    if (host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host.startsWith("::ffff:")) {
      return "Private IP addresses are not allowed.";
    }
  }
  if (raw.length > 500) return "URL is too long.";
  return null;
}

export function mintWebhookSecret(): string {
  return `whsec_${randomToken(24)}`;
}

export async function signWebhook(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Receiver-side check, exported for tests and quoted in the docs. */
export async function verifyWebhookSignature(secret: string, header: string, body: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300): Promise<boolean> {
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > toleranceSec || !parts.v1) return false;
  const expected = await signWebhook(secret, t, body);
  if (expected.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}

export async function createWebhook(
  env: Env,
  input: { label: string; url: string; events: WebhookEvent[]; aliasIds: string[]; createdBy?: string | null },
): Promise<{ hook: AgentWebhook; secret: string }> {
  const secret = mintWebhookSecret();
  const id = newId();
  const sealed = await encryptSecret(env, secret, `${AAD}:${id}`);
  const row: HookRow = {
    id,
    label: input.label,
    url: input.url,
    secret_enc: sealed,
    secret_hint: `${secret.slice(0, 9)}…${secret.slice(-4)}`,
    events: input.events.join(","),
    alias_ids_json: JSON.stringify([...new Set(input.aliasIds)]),
    created_at: nowIso(),
    disabled_at: null,
    last_ok_at: null,
    last_error: null,
    consecutive_failures: 0,
  };
  await env.DB.prepare(
    `INSERT INTO agent_webhooks (id, label, url, secret_enc, secret_hint, events, alias_ids_json, created_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(row.id, row.label, row.url, row.secret_enc, row.secret_hint, row.events, row.alias_ids_json, input.createdBy ?? null, row.created_at)
    .run();
  return { hook: toHook(row), secret };
}

export async function listWebhooks(db: D1Database): Promise<AgentWebhook[]> {
  const { results } = await db.prepare(`SELECT * FROM agent_webhooks ORDER BY created_at DESC LIMIT 50`).all<HookRow>();
  return (results ?? []).map(toHook);
}

export async function deleteWebhook(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM agent_webhooks WHERE id = ?1`).bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function setWebhookEnabled(db: D1Database, id: string, enabled: boolean): Promise<boolean> {
  const res = await db
    .prepare(
      enabled
        ? `UPDATE agent_webhooks SET disabled_at = NULL, consecutive_failures = 0 WHERE id = ?1`
        : `UPDATE agent_webhooks SET disabled_at = ?2 WHERE id = ?1`,
    )
    .bind(id, ...(enabled ? [] : [nowIso()]))
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function recentDeliveries(db: D1Database, webhookId: string, limit = 10) {
  const { results } = await db
    .prepare(
      `SELECT id, event, status, attempts, last_status_code, last_error, created_at, delivered_at, next_attempt_at
         FROM agent_webhook_deliveries WHERE webhook_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
    )
    .bind(webhookId, limit)
    .all<Record<string, unknown>>();
  return results ?? [];
}

/**
 * Queue one event for every enabled hook that wants it and covers the alias. Idempotent per
 * (hook, event, subject id), so a re-delivered queue job never sends a second webhook.
 */
export async function enqueueWebhookEvent(
  db: D1Database,
  event: WebhookEvent,
  subjectId: string,
  aliasId: string | null,
  data: Record<string, unknown>,
): Promise<string[]> {
  const hooks = (await listWebhooks(db)).filter(
    (h) => !h.disabledAt && h.events.includes(event) && (h.aliasIds.length === 0 || (aliasId !== null && h.aliasIds.includes(aliasId))),
  );
  const ids: string[] = [];
  const now = nowIso();
  for (const h of hooks) {
    const id = newId();
    const payload = JSON.stringify({ id, type: event, createdAt: now, data });
    const res = await db
      .prepare(
        `INSERT INTO agent_webhook_deliveries (id, webhook_id, event, payload_json, status, attempts, next_attempt_at, created_at, dedupe_key)
         VALUES (?1, ?2, ?3, ?4, 'PENDING', 0, ?5, ?5, ?6) ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .bind(id, h.id, event, payload, now, `${h.id}:${event}:${subjectId}`)
      .run();
    if (Number(res.meta.changes ?? 0) > 0) ids.push(id);
  }
  return ids;
}

export function backoffSeconds(attempts: number): number {
  return Math.min(WEBHOOK_LIMITS.backoffBaseSec * 2 ** Math.max(0, attempts - 1), WEBHOOK_LIMITS.backoffMaxSec);
}

interface DueRow {
  id: string;
  webhook_id: string;
  event: string;
  payload_json: string;
  attempts: number;
  url: string;
  secret_enc: string;
  consecutive_failures: number;
}

async function attempt(env: Env, row: DueRow, fetchImpl: typeof fetch): Promise<"ok" | "retry" | "dead"> {
  const now = nowIso();
  const attempts = row.attempts + 1;
  let status: number | null = null;
  let error: string | null = null;
  try {
    if (checkWebhookUrl(row.url, env)) throw new Error("url_rejected");
    const secret = await decryptSecret(env, row.secret_enc, `${AAD}:${row.webhook_id}`);
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signWebhook(secret, ts, row.payload_json);
    const res = await fetchImpl(row.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_LIMITS.timeoutMs),
      headers: {
        "content-type": "application/json",
        "user-agent": "MailVault-Webhooks/1",
        "x-mailvault-event": row.event,
        "x-mailvault-delivery": row.id,
        "x-mailvault-signature": `t=${ts},v1=${sig}`,
      },
      body: row.payload_json,
    });
    status = res.status;
    if (res.status >= 200 && res.status < 300) {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE agent_webhook_deliveries SET status = 'DELIVERED', attempts = ?2, last_status_code = ?3, last_error = NULL, delivered_at = ?4 WHERE id = ?1`,
        ).bind(row.id, attempts, status, now),
        env.DB.prepare(`UPDATE agent_webhooks SET last_ok_at = ?2, last_error = NULL, consecutive_failures = 0 WHERE id = ?1`).bind(row.webhook_id, now),
      ]);
      return "ok";
    }
    error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message.slice(0, 200) : "error";
  }
  const dead = attempts >= WEBHOOK_LIMITS.maxAttempts;
  const next = new Date(Date.now() + backoffSeconds(attempts) * 1000).toISOString();
  const failures = row.consecutive_failures + 1;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE agent_webhook_deliveries SET status = ?2, attempts = ?3, last_status_code = ?4, last_error = ?5, next_attempt_at = ?6 WHERE id = ?1`,
    ).bind(row.id, dead ? "FAILED" : "PENDING", attempts, status, error, next),
    env.DB.prepare(
      `UPDATE agent_webhooks SET last_error = ?2, consecutive_failures = ?3,
         disabled_at = CASE WHEN ?3 >= ?4 AND disabled_at IS NULL THEN ?5 ELSE disabled_at END WHERE id = ?1`,
    ).bind(row.webhook_id, error, failures, WEBHOOK_LIMITS.disableAfterFailures, now),
  ]);
  log.warn("agent_webhook_attempt_failed", { deliveryId: row.id, webhookId: row.webhook_id, attempts, status, dead });
  return dead ? "dead" : "retry";
}

/** Deliver what is due (or exactly `ids`). Used right after commit and by the cron. */
export async function deliverDueWebhooks(
  env: Env,
  opts: { ids?: string[]; limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: number; retry: number; dead: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const binds: unknown[] = [];
  let where = `d.status = 'PENDING' AND w.disabled_at IS NULL`;
  if (opts.ids && opts.ids.length) {
    where += ` AND d.id IN (${opts.ids.map((id) => (binds.push(id), `?${binds.length}`)).join(", ")})`;
  } else {
    binds.push(nowIso());
    where += ` AND d.next_attempt_at <= ?${binds.length}`;
  }
  binds.push(Math.min(opts.limit ?? 25, 100));
  const { results } = await env.DB.prepare(
    `SELECT d.id, d.webhook_id, d.event, d.payload_json, d.attempts, w.url, w.secret_enc, w.consecutive_failures
       FROM agent_webhook_deliveries d JOIN agent_webhooks w ON w.id = d.webhook_id
      WHERE ${where} ORDER BY d.next_attempt_at LIMIT ?${binds.length}`,
  )
    .bind(...binds)
    .all<DueRow>();
  const tally = { ok: 0, retry: 0, dead: 0 };
  const settled = await Promise.allSettled((results ?? []).map((r) => attempt(env, r, fetchImpl)));
  for (const s of settled) {
    if (s.status === "fulfilled") tally[s.value] += 1;
    else tally.retry += 1;
  }
  return tally;
}

/** Owner's "send test event" button. */
export async function sendTestEvent(env: Env, hookId: string, fetchImpl: typeof fetch = fetch) {
  const id = newId();
  const now = nowIso();
  const payload = JSON.stringify({ id, type: "ping", createdAt: now, data: { message: "MailVault webhook test" } });
  await env.DB.prepare(
    `INSERT INTO agent_webhook_deliveries (id, webhook_id, event, payload_json, status, attempts, next_attempt_at, created_at, dedupe_key)
     VALUES (?1, ?2, 'ping', ?3, 'PENDING', ?4, ?5, ?5, ?6)`,
  )
    // A test is one attempt: start it at the last attempt so it is never retried.
    .bind(id, hookId, payload, WEBHOOK_LIMITS.maxAttempts - 1, now, `${hookId}:ping:${id}`)
    .run();
  return deliverDueWebhooks(env, { ids: [id], fetchImpl });
}
