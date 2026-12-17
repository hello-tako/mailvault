import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { AppError, badRequest, rateLimited, unauthorized } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, clientIpFromHeaders, rateLimitHeaders } from "../lib/rate-limit";
import { notifySendFailed } from "../live/hub";
import { consumeDeliveryEvents } from "../mail/delivery";

const MAX_WEBHOOK_BYTES = 256 * 1024;
const MAX_EVENTS_PER_REQUEST = 100;
const WEBHOOK_TS_TOLERANCE_SEC = 300;

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyEmailWebhookAuth(
  secret: string,
  headers: Headers,
  rawBody: string,
): Promise<boolean> {
  const sigHeader =
    headers.get("x-mailvault-signature")?.trim() ||
    headers.get("x-webhook-signature")?.trim();
  if (!sigHeader) return false;
  const providedHex = sigHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  const tsRaw =
    headers.get("x-mailvault-timestamp")?.trim() ||
    headers.get("webhook-timestamp")?.trim();
  if (tsRaw) {
    const tsSec = Number(tsRaw);
    if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > WEBHOOK_TS_TOLERANCE_SEC) {
      return false;
    }
    const expectedTsHex = await hmacSha256Hex(secret, `${tsRaw}.${rawBody}`);
    return constantTimeEqual(providedHex, expectedTsHex);
  }
  const expectedHex = await hmacSha256Hex(secret, rawBody);
  return constantTimeEqual(providedHex, expectedHex);
}

/**
 * Signed HTTP webhook receiver for email delivery events (delivered / deferred / bounced /
 * complained / rejected / failed). Supplements the Cloudflare Queues subscription
 * (`mail-delivery-events`) for external forwarders or custom relay webhooks.
 *
 * Fail-closed: returns 503 whenever `EMAIL_WEBHOOK_SECRET` is not configured.
 */
export const webhooksRoute = new Hono<AppEnv>().post("/api/webhooks/email-events", async (c) => {
  // Fail-closed & verify HMAC BEFORE touching D1 rate-limit storage (prevents unauthenticated write amplification).
  const secret = c.env.EMAIL_WEBHOOK_SECRET?.trim();
  if (!secret) {
    throw new AppError(503, "WEBHOOK_NOT_CONFIGURED", "Email delivery webhook is not enabled.");
  }

  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BYTES) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
  }
  const rawBody = await c.req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BYTES) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
  }

  const verified = await verifyEmailWebhookAuth(secret, c.req.raw.headers, rawBody);
  if (!verified) {
    log.warn("email_webhook_unauthorized", { path: c.req.path });
    throw unauthorized("Invalid webhook signature.");
  }

  const ip = clientIpFromHeaders(c.req.raw.headers);
  const rl = await checkRateLimit(c.env.DB, {
    key: `wh:email:${ip}`,
    limit: 120,
    windowSeconds: 60,
    failClosed: true,
  });
  for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
  if (!rl.allowed) {
    throw rateLimited("Webhook rate limit exceeded.", rl.retryAfterSeconds);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw badRequest("Webhook body must be valid JSON.");
  }

  let events: unknown[];
  if (Array.isArray(parsed)) {
    events = parsed;
  } else if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { events?: unknown }).events)
  ) {
    events = (parsed as { events: unknown[] }).events;
  } else if (parsed && typeof parsed === "object") {
    events = [parsed];
  } else {
    throw badRequest("Expected a delivery event object or array.");
  }

  if (events.length > MAX_EVENTS_PER_REQUEST) {
    throw badRequest(`At most ${MAX_EVENTS_PER_REQUEST} events per webhook request.`);
  }

  const tally = await consumeDeliveryEvents(events, c.env, c.env.DB);
  if (tally.failedMessages.length > 0) {
    try {
      c.executionCtx?.waitUntil(notifySendFailed(c.env).catch(() => undefined));
    } catch {
      /* executionCtx is absent in unit-test Hono invocations without a Worker ctx */
    }
  }
  log.info("email_webhook_processed", {
    received: events.length,
    applied: tally.applied,
    unmatched: tally.unmatched,
    malformed: tally.malformed,
  });
  return c.json({ ok: true, ...tally }, 200);
});
