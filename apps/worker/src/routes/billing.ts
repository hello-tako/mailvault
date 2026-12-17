import { Hono } from "hono";
import {
  BillingCheckoutInputSchema,
  BillingProviderSchema,
  SAAS_PLAN_CATALOG,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { ensureWorkspaceForActor } from "../db/saas";
import { AppError, forbidden } from "../lib/errors";
import {
  createBillingCheckout,
  getWorkspaceBillingSummary,
  processBillingWebhook,
} from "../saas/billing";
import { actorOf, readJson } from "./_helpers";

const MAX_WEBHOOK_BYTES = 256 * 1024;

/** Phase 5: Commercial SaaS Billing routes (Stripe, Polar, SePay VietQR). */
export const billingRoute = new Hono<AppEnv>()
  .get("/api/billing/plans", (c) => {
    c.header("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    return c.json({ plans: Object.values(SAAS_PLAN_CATALOG) });
  })

  .get("/api/billing/status", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json(await getWorkspaceBillingSummary(c.env, ws.id));
  })

  .post("/api/billing/checkout", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can manage billing.");
    }
    const input = await readJson(c, BillingCheckoutInputSchema);
    const invoice = await createBillingCheckout(c.env, ws.id, actor.email, input);
    return c.json(invoice, 201);
  })

  /** Public provider-signed webhooks (exempted from browser session auth & CSRF in app.ts). */
  .post("/api/billing/webhooks/:provider", async (c) => {
    const provider = BillingProviderSchema.parse(c.req.param("provider"));
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
    }
    const rawBody = await c.req.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds 256 KiB limit.");
    }
    const outcome = await processBillingWebhook(c.env, provider, c.req.raw.headers, rawBody);
    return c.json(outcome, 200);
  });
