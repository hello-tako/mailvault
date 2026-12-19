import { Hono } from "hono";
import {
  BillingCheckoutInputSchema,
  BillingProviderSchema,
  BillingReviewActionSchema,
  type BillingReviewItem,
  PlanRevisionSchema,
  type PaidPlanTier,
  SAAS_PLAN_CATALOG,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner, verifyAccessIdentity } from "../auth";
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
import { parsePlanLimits } from "../saas/plan-limits";
import { clearGuards, guard, guardFailed } from "../saas/guards";
import { newId, nowIso } from "../lib/util";
import { actorOf, readJson } from "./_helpers";

const MAX_WEBHOOK_BYTES = 256 * 1024;
const BILLING_JSON_CAP = 32 * 1024;

/** Commercial SaaS Billing routes (Dodo Payments & SePay VietQR). */
export const billingRoute = new Hono<AppEnv>()
  .get("/api/billing/plans", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT plan, limits_json FROM plan_revisions
      WHERE rowid IN (SELECT MAX(rowid) FROM plan_revisions GROUP BY plan)`,
    ).all<{ plan: string; limits_json: string }>();
    c.header("Cache-Control", "no-store");
    return c.json({
      plans: Object.values(SAAS_PLAN_CATALOG).map((p) => ({
        ...p,
        ...parsePlanLimits(results.find((r) => r.plan === p.tier)?.limits_json),
      })),
    });
  })

  .get("/api/billing/review", async (c) => {
    if (!isDataPlaneOwner(c.env, actorOf(c))) throw forbidden("Operator access required.");
    c.header("Cache-Control", "private, no-store");
    const cursor = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0)
      throw new AppError(400, "CURSOR", "Invalid cursor.");
    const { results } = await c.env.DB.prepare(
      `SELECT b.rowid AS cursor,b.provider,b.event_id AS eventId,
        b.revision,COALESCE(b.review_reason,'RETRY_LIMIT') AS reason,COALESCE(b.event_type,'unknown') AS eventType,
        b.received_at AS receivedAt,b.attempts,b.invoice_id AS invoiceId,b.reported_amount AS amount,
        b.currency,i.amount_cents AS expected,i.status
      FROM billing_inbox b LEFT JOIN billing_invoices i ON i.id=b.invoice_id AND i.provider=b.provider
      WHERE b.state='REVIEW' AND b.rowid>? ORDER BY b.rowid LIMIT 26`,
    )
      .bind(cursor)
      .all<BillingReviewItem & { cursor: number }>();
    // Legacy checkout links can block a workspace even when no webhook needs review.
    const pendingDodo = cursor ? null : await c.env.DB.prepare(
      `SELECT COUNT(*) AS workspaces, COALESCE(SUM(n),0) AS invoices,
        COALESCE(SUM(missing),0) AS missingExpiry, COALESCE(SUM(payable>1),0) AS multiple
       FROM (
         SELECT COUNT(*) AS n, SUM(julianday(expires_at) IS NULL) AS missing,
           SUM(julianday(expires_at) IS NULL OR julianday(expires_at)>julianday('now')) AS payable
         FROM billing_invoices WHERE provider='dodo' AND status='PENDING' GROUP BY workspace_id
       )`,
    ).first();
    return c.json({
      pendingDodo,
      items: results.slice(0, 25),
      next: results.length > 25 ? results[24]!.cursor : null,
    });
  })
  .post("/api/billing/review", async (c) => {
    const actor = actorOf(c);
    if (!isDataPlaneOwner(c.env, actor)) throw forbidden("Operator access required.");
    const { provider, eventId, revision, action, ticket } = await readJson(
      c,
      BillingReviewActionSchema,
      2048,
    );
    const db = c.env.DB;
    const now = nowIso();
    // Record the decision and move only the reviewed revision. Never accept a client-supplied payment.
    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO billing_review_log(provider,event_id,revision,actor,action,ticket,reason,created_at)
          SELECT provider,event_id,revision,?4,?5,?6,COALESCE(review_reason,'RETRY_LIMIT'),?7
          FROM billing_inbox WHERE provider=?1 AND event_id=?2 AND state='REVIEW' AND revision=?3 AND envelope IS NOT NULL`,
          )
          .bind(provider, eventId, revision, actor.email, action, ticket, now),
        guard(db, "changes()=1"),
        db
          .prepare(
            `UPDATE billing_inbox SET revision=revision+1,attempts=0,retry_at=?3,
          state=CASE WHEN ?4='retry' THEN 'PENDING' ELSE 'DONE' END,
          envelope=CASE WHEN ?4='retry' THEN envelope END,review_reason=NULL
          WHERE provider=?1 AND event_id=?2`,
          )
          .bind(provider, eventId, now, action),
        clearGuards(db),
      ]);
    } catch (err) {
      if (guardFailed(err)) throw new AppError(409, "REVIEW_CHANGED", "Refresh the review list.");
      throw err;
    }
    return c.json({ state: action === "retry" ? "PENDING" : "DONE" });
  })

  .get("/api/billing/revisions", async (c) => {
    if (!isDataPlaneOwner(c.env, actorOf(c))) throw forbidden("Operator access required.");
    const { results } = await c.env.DB.prepare(
      `SELECT version,plan,limits_json,reason,created_at FROM plan_revisions
      WHERE plan=? ORDER BY rowid DESC LIMIT 20`,
    )
      .bind(c.req.query("plan") ?? "")
      .all<{
        version: string;
        plan: PaidPlanTier;
        limits_json: string;
        reason: string;
        created_at: string;
      }>();
    return c.json({
      items: results.map((r) => ({
        version: r.version,
        plan: r.plan,
        limits: parsePlanLimits(r.limits_json, SAAS_PLAN_CATALOG[r.plan]),
        createdAt: r.created_at,
        reason: r.reason,
      })),
    });
  })

  .post("/api/billing/revisions", async (c) => {
    const actor = actorOf(c);
    if (!isDataPlaneOwner(c.env, actor)) throw forbidden("Operator access required.");
    const input = await readJson(c, PlanRevisionSchema, BILLING_JSON_CAP);
    const version = newId();
    const saved = await c.env.DB.prepare(
      `INSERT INTO plan_revisions(version,plan,limits_json,created_by,created_at,reason)
      SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT version FROM plan_revisions WHERE plan=?2 ORDER BY rowid DESC LIMIT 1) IS ?7
      RETURNING version`,
    )
      .bind(
        version,
        input.plan,
        JSON.stringify(input.limits),
        actor.email,
        nowIso(),
        input.reason,
        input.basedOn,
      )
      .first();
    if (!saved)
      throw new AppError(409, "PLAN_CHANGED", "Reload the latest revision before publishing.");
    return c.json({ version }, 201);
  })

  .get("/api/billing/status", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const summary = await getWorkspaceBillingSummary(c.env, ws.id, actor);
    c.header("Cache-Control", "private, no-store");
    if (ws.role === "member" || (!actor.emailVerified && !isDataPlaneOwner(c.env, actor))) {
      summary.invoices = [];
      summary.pendingChangeUrl = null;
      summary.sepayBank = null;
      summary.hasCustomerPortal = false;
      summary.canCancel = false;
    }
    return c.json(summary);
  })

  .post("/api/billing/checkout", async (c) => {
    const actor = actorOf(c);
    if (!actor.emailVerified && !isDataPlaneOwner(c.env, actor))
      throw forbidden("Verify your email before checkout.");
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
      throw rateLimited(
        "Too many checkout attempts. Please wait a few minutes.",
        rl.retryAfterSeconds,
      );
    }
    const input = await readJson(c, BillingCheckoutInputSchema, BILLING_JSON_CAP);
    const profile = await findSaasUserByEmail(c.env.DB, actor.email).catch(() => null);
    const invoice = await createBillingCheckout(c.env, ws.id, actor.email, input, {
      requestUrl: c.req.url,
      displayName: profile?.displayName ?? null,
    });
    return c.json(invoice, invoice.mode === "pending_change" ? 202 : 201);
  })

  .post("/api/billing/invoices/:id/sync", async (c) => {
    const actor = actorOf(c);
    if (!actor.emailVerified && !isDataPlaneOwner(c.env, actor))
      throw forbidden("Verify your email before syncing billing.");
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") throw forbidden("Billing permissions required.");
    const invoice = await syncBillingInvoice(c.env, ws.id, c.req.param("id"));
    return c.json({ ...invoice, checkoutUrl: null, qrUrl: null, paymentCode: null });
  })

  .post("/api/billing/portal", async (c) => {
    const actor = actorOf(c);
    if (!actor.emailVerified && !isDataPlaneOwner(c.env, actor))
      throw forbidden("Verify your email before managing billing.");
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can open the billing portal.");
    }
    const portal = await createBillingPortalSession(c.env, ws.id, c.req.url);
    return c.json(portal);
  })

  .post("/api/billing/cancel", async (c) => {
    const actor = actorOf(c);
    if (!actor.emailVerified && !isDataPlaneOwner(c.env, actor))
      throw forbidden("Verify your email before managing billing.");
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
    let wsId: string | null = null;
    if (actor && (actor.emailVerified || isDataPlaneOwner(c.env, actor))) {
      const ws = await ensureWorkspaceForActor(c.env.DB, actor).catch(() => null);
      if (ws && (ws.role === "owner" || ws.role === "admin")) wsId = ws.id;
    }
    const redirectUrl = await handleBillingReturn(c.env, c.req.url, wsId);
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl, "Cache-Control": "no-store" },
    });
  })

  /** Public provider-signed webhooks (exempted from browser session auth & CSRF in app.ts). */
  .post("/api/billing/webhooks/:provider", async (c) => {
    const parsedProvider = BillingProviderSchema.safeParse(c.req.param("provider"));
    if (!parsedProvider.success || (c.env.ENVIRONMENT === "staging" && parsedProvider.data === "sepay")) {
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
