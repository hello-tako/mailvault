import { Hono } from "hono";
import {
  BillingCheckoutInputSchema,
  BillingProviderSchema,
  SAAS_PLAN_CATALOG,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { verifyAccessIdentity } from "../auth";
import { ensureWorkspaceForActor, findSaasUserByEmail } from "../db/saas";
import { AppError, forbidden, rateLimited, unauthorized } from "../lib/errors";
import { checkRateLimit, clientIpFromHeaders, rateLimitHeaders } from "../lib/rate-limit";
import {
  cancelWorkspaceSubscription,
  createBillingCheckout,
  createBillingPortalSession,
  getWorkspaceBillingSummary,
  handleBillingReturn,
  processBillingWebhook,
  syncBillingInvoice,
} from "../saas/billing";
import { actorOf, readJson } from "./_helpers";

const MAX_WEBHOOK_BYTES = 256 * 1024;
const BILLING_JSON_CAP = 32 * 1024;

/** Commercial SaaS Billing routes (Dodo Payments & SePay VietQR). */
export const billingRoute = new Hono<AppEnv>()
  .get("/api/billing/plans", (c) => {
    c.header("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    return c.json({ plans: Object.values(SAAS_PLAN_CATALOG) });
  })

  .get("/api/billing/status", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    return c.json(await getWorkspaceBillingSummary(c.env, ws.id, actor));
  })

  .post("/api/billing/checkout", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can manage billing.");
    }
    const rl = await checkRateLimit(c.env.DB, {
      key: `bill:chk:${ws.id}`,
      limit: 12,
      windowSeconds: 300,
      failClosed: true,
    });
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
    if (!rl.allowed) {
      throw rateLimited("Too many checkout attempts. Please wait a few minutes.", rl.retryAfterSeconds);
    }
    const input = await readJson(c, BillingCheckoutInputSchema, BILLING_JSON_CAP);
    const profile = await findSaasUserByEmail(c.env.DB, actor.email).catch(() => null);
    const invoice = await createBillingCheckout(c.env, ws.id, actor.email, input, {
      requestUrl: c.req.url,
      displayName: profile?.displayName ?? null,
    });
    return c.json(invoice, 201);
  })

  .post("/api/billing/invoices/:id/sync", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const invoice = await syncBillingInvoice(c.env, ws.id, c.req.param("id"));
    return c.json(invoice);
  })

  .post("/api/billing/portal", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can open the billing portal.");
    }
    const portal = await createBillingPortalSession(c.env, ws.id, c.req.url);
    return c.json(portal);
  })

  .post("/api/billing/cancel", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can cancel a subscription.");
    }
    const out = await cancelWorkspaceSubscription(c.env, ws.id);
    return c.json(out);
  })

  /** Public hash-free return handler from hosted checkout; reconciles invoice and redirects to SPA. */
  .get("/api/billing/return", async (c) => {
    const actor = await verifyAccessIdentity(c.env, c.req.raw).catch(() => null);
    const wsId = actor ? (await ensureWorkspaceForActor(c.env.DB, actor).catch(() => null))?.id ?? null : null;
    const redirectUrl = await handleBillingReturn(c.env, c.req.url, wsId);
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl, "Cache-Control": "no-store" },
    });
  })

  /** Public provider-signed webhooks (exempted from browser session auth & CSRF in app.ts). */
  .post("/api/billing/webhooks/:provider", async (c) => {
    const parsedProvider = BillingProviderSchema.safeParse(c.req.param("provider"));
    if (!parsedProvider.success) {
      throw new AppError(404, "UNSUPPORTED_PROVIDER", "This billing provider is not enabled.");
    }
    const provider = parsedProvider.data;
    // Gate secret presence and required auth/signature headers BEFORE touching D1 rate limit
    // so unauthenticated floods cannot amplify D1 writes.
    if (provider === "dodo") {
      if (!c.env.DODO_PAYMENTS_WEBHOOK_SECRET?.trim()) {
        throw unauthorized("Dodo webhook secret is not configured.");
      }
      if (
        !c.req.header("webhook-id")?.trim() ||
        !c.req.header("webhook-timestamp")?.trim() ||
        !c.req.header("webhook-signature")?.trim()
      ) {
        throw unauthorized("Missing Dodo Standard Webhooks signature headers.");
      }
    } else if (provider === "sepay") {
      if (!c.env.SEPAY_WEBHOOK_SECRET?.trim()) {
        throw unauthorized("SePay webhook secret is not configured.");
      }
      const auth = c.req.header("authorization")?.trim() ?? "";
      if (!/^(?:Apikey|Bearer)\s+\S+/i.test(auth)) {
        throw unauthorized("Missing Apikey authorization scheme.");
      }
    }
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
    }
    const ip = clientIpFromHeaders(c.req.raw.headers);
    const rl = await checkRateLimit(c.env.DB, {
      key: `bill:wh:${provider}:${ip}`,
      limit: 120,
      windowSeconds: 60,
      failClosed: true,
    });
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
    if (!rl.allowed) {
      throw rateLimited("Billing webhook rate limit exceeded.", rl.retryAfterSeconds);
    }
    const rawBody = await c.req.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
    }
    const outcome = await processBillingWebhook(c.env, provider, c.req.raw.headers, rawBody);
    return c.json(outcome, 200);
  });
