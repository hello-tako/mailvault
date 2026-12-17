import { Hono } from "hono";
import { MAILVAULT_VERSION } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { getBacklogSnapshot, getDeliveryMetrics, getStorageAndCostSnapshot } from "../db/ops";
import { cloudflareOAuthConfigured, googleOAuthConfigured } from "../env";
import { billingProvidersReadiness } from "../saas/billing";
import { Elapsed } from "../lib/metrics";
import { listOpsAlertStates } from "../lib/ops-alert";
import { nowIso } from "../lib/util";

/**
 * Authenticated, owner-only operations & observability snapshot.
 * Reports binding latencies, readiness booleans (never secret values), queue/job backlogs,
 * 24h/7d email delivery & bounce metrics, alert streaks, and Cloudflare cost guardrails.
 *
 * Protected automatically by `isDataPlaneOwner` in `app.ts` (excluded from `isControlPlaneAllowedPath`).
 */
export const opsRoute = new Hono<AppEnv>().get("/api/ops/status", async (c) => {
  const d1Timer = new Elapsed();
  let d1Ok = true;
  try {
    await c.env.DB.prepare(`SELECT 1`).first();
  } catch {
    d1Ok = false;
  }
  const d1LatencyMs = d1Timer.stop();

  const r2Timer = new Elapsed();
  let r2Ok = true;
  try {
    // Class B head probe (12.5x cheaper than Class A list). A `null` miss still confirms reachability.
    await c.env.MAIL_BUCKET.head("__health_probe__");
  } catch {
    r2Ok = false;
  }
  const r2LatencyMs = r2Timer.stop();

  const [last24h, last7d, backlog, costGuardrails, alertStreaks] = d1Ok
    ? await Promise.all([
        getDeliveryMetrics(c.env.DB, 24),
        getDeliveryMetrics(c.env.DB, 24 * 7),
        getBacklogSnapshot(c.env.DB),
        getStorageAndCostSnapshot(c.env, c.env.DB),
        listOpsAlertStates(c.env.DB),
      ])
    : [null, null, null, null, null];

  const ok = d1Ok && r2Ok && costGuardrails?.status !== "critical";
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      ok,
      version: MAILVAULT_VERSION,
      time: nowIso(),
      checks: {
        d1: { status: d1Ok ? "ok" : "error", latencyMs: d1LatencyMs },
        r2: { status: r2Ok ? "ok" : "error", latencyMs: r2LatencyMs },
      },
      readiness: {
        cloudflareTokenConfigured: Boolean(c.env.CLOUDFLARE_API_TOKEN?.trim()),
        emailSendingBound: Boolean(c.env.EMAIL),
        ingestQueueBound: Boolean(c.env.MAIL_INGEST_QUEUE),
        schedulerQueueBound: Boolean(c.env.SCHEDULER_Q),
        analyticsBound: Boolean(c.env.ANALYTICS),
        aiBound: Boolean(c.env.AI),
        vectorizeBound: Boolean(c.env.VECTORIZE),
        googleOAuthConfigured: googleOAuthConfigured(c.env),
        cloudflareOAuthConfigured: cloudflareOAuthConfigured(c.env),
        dodoBillingConfigured: billingProvidersReadiness(c.env).dodo,
        sepayBillingConfigured: billingProvidersReadiness(c.env).sepay,
        emailWebhookConfigured: Boolean(c.env.EMAIL_WEBHOOK_SECRET?.trim()),
        opsAlertWebhookConfigured: Boolean(c.env.OPS_ALERT_WEBHOOK_URL?.trim()),
        encryptionKeyConfigured: Boolean(c.env.ENCRYPTION_MASTER_KEY?.trim()),
      },
      delivery: last24h && last7d ? { last24h, last7d } : null,
      backlog,
      costGuardrails,
      alertStreaks,
    },
    d1Ok && r2Ok ? 200 : 503,
  );
});
