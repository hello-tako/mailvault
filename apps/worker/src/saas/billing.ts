import {
  SAAS_PLAN_CATALOG,
  type BillingCheckoutInput,
  type BillingCheckoutResult,
  type BillingInvoice,
  type BillingProvider,
  type PaidPlanTier,
  type SaasPlanTier,
  type StoredBillingProvider,
  type WorkspaceBillingSummary,
} from "@mailvault/shared";
import type { Actor } from "../auth";
import type { Env } from "../env";
import { allowedAppOrigins, isDevelopment, saasPublicHosts } from "../env";
import { AppError, badRequest, notFound, unauthorized } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso } from "../lib/util";
import { sendBillingNotificationEmail } from "./auth-mail";
import { decryptSecret, encryptSecret, timingSafeEqualBytes } from "./crypto";
import { guard, clearGuards, guardFailed, checkOperation } from "./guards";
import {
  getEffectiveWorkspaceEntitlements,
  getWorkspaceUsageSnapshot,
  PAST_DUE_GRACE_MS,
} from "./entitlements";

const WEBHOOK_TOLERANCE_SEC = 300;
const INVOICE_TTL_MS = 24 * 60 * 60_000;

interface InvoiceRow {
  id: string;
  workspace_id: string;
  provider: StoredBillingProvider;
  provider_ref: string | null;
  provider_payment_id: string | null;
  plan: SaasPlanTier;
  charged_amount: number | null;
  refunded_amount?: number;
  tax_amount: number | null;
  discount_amount: number | null;
  amount_cents: number;
  currency: string;
  status: "PENDING" | "PAID" | "FAILED" | "REFUNDED" | "EXPIRED";
  payment_code: string | null;
  checkout_url: string | null;
  qr_url: string | null;
  expires_at: string | null;
  paid_at: string | null;
  created_at: string;
}

function toInvoice(r: InvoiceRow, mode?: BillingInvoice["mode"]): BillingInvoice {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    provider: r.provider,
    providerRef: r.provider_ref,
    plan: r.plan,
    chargedAmount: r.charged_amount,
    taxAmount: r.tax_amount,
    discountAmount: r.discount_amount,
    refundedAmount: r.refunded_amount,
    amountCents: Number(r.amount_cents),
    currency: r.currency,
    status: r.status,
    paymentCode: r.payment_code,
    checkoutUrl: r.provider !== "dodo" ||
      (r.status === "PENDING" && Date.parse(r.expires_at ?? "") > Date.now() &&
        Boolean(r.provider_ref) && isAllowedDodoCheckoutUrl(r.checkout_url))
      ? r.checkout_url
      : null,
    qrUrl: r.qr_url,
    expiresAt: r.expires_at ?? null,
    paidAt: r.paid_at,
    createdAt: r.created_at,
    ...(mode ? { mode } : {}),
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  return timingSafeEqualBytes(enc.encode(a), enc.encode(b));
}

async function hmacSha256Bytes(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

async function hmacSha256Base64(keyBytes: Uint8Array, message: string): Promise<string> {
  const bytes = await hmacSha256Bytes(keyBytes, message);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Strict Standard Webhooks secret decoding: `whsec_` prefix must be valid base64. */
function decodeStandardWebhookSecret(secret: string): Uint8Array {
  const trimmed = secret.trim();
  const stripped = trimmed.startsWith("whsec_") ? trimmed.slice("whsec_".length) : trimmed;
  try {
    const bin = atob(stripped);
    const decoded = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) decoded[i] = bin.charCodeAt(i);
    if (decoded.byteLength > 0) return decoded;
  } catch {
    if (trimmed.startsWith("whsec_")) {
      throw unauthorized("Invalid Standard Webhooks secret encoding.");
    }
  }
  return new TextEncoder().encode(trimmed);
}

export function isAllowedDodoCheckoutUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (host === "dodopayments.com" || host.endsWith(".dodopayments.com"));
  } catch {
    return false;
  }
}

function isDodoTestMode(env: Env): boolean {
  if (env.ENVIRONMENT === "staging") return true;
  const raw = env.DODO_PAYMENTS_ENV?.trim().toLowerCase();
  if (!raw) return isDevelopment(env);
  return raw === "test" || raw === "test_mode" || raw === "sandbox";
}

function dodoBaseUrl(env: Env): string {
  return isDodoTestMode(env) ? "https://test.dodopayments.com" : "https://live.dodopayments.com";
}

function dodoProductMap(env: Env): Record<PaidPlanTier, string> {
  const testMode = isDodoTestMode(env);
  return {
    PRO: env.DODO_PRODUCT_PRO?.trim() || (testMode ? "" : "pdt_0NuDiN8lh7whX9kxPp6uk"),
    TEAM: env.DODO_PRODUCT_TEAM?.trim() || (testMode ? "" : "pdt_0NuDiQQV9OYuMltj5uxB6"),
    AGENCY: env.DODO_PRODUCT_AGENCY?.trim() || (testMode ? "" : "pdt_0NuDiTKzDQJmHHkzFcrKr"),
  };
}

export function billingProvidersReadiness(env: Env): { dodo: boolean; sepay: boolean } {
  const dodo = Boolean(
    env.DODO_PAYMENTS_API_KEY?.trim() &&
    env.DODO_PAYMENTS_WEBHOOK_SECRET?.trim() &&
    (!isDodoTestMode(env) || Object.values(dodoProductMap(env)).every(Boolean)),
  );
  const sepay =
    env.ENVIRONMENT !== "staging" &&
    Boolean(
      env.SEPAY_BANK_CODE?.trim() &&
      env.SEPAY_BANK_ACCOUNT?.trim() &&
      env.SEPAY_WEBHOOK_SECRET?.trim(),
    );
  return { dodo, sepay };
}

export function resolveCheckoutReturnOrigin(
  env: Env,
  supplied?: string,
  requestUrl?: string,
): string {
  const configured = allowedAppOrigins(env);
  let reqOrigin: string | null = null;
  if (requestUrl) {
    try {
      reqOrigin = new URL(requestUrl).origin;
    } catch {
      reqOrigin = null;
    }
  }
  const publicHosts = saasPublicHosts(env);
  const preferredFallback =
    (reqOrigin && (configured.length === 0 || configured.includes(reqOrigin)) ? reqOrigin : null) ??
    (publicHosts[0] ? `https://${publicHosts[0]}` : null) ??
    configured[0] ??
    "https://mail.tung.codes";

  if (!supplied) return preferredFallback;

  let parsed: URL;
  try {
    parsed = new URL(supplied);
  } catch {
    throw badRequest("Invalid billing returnUrl.");
  }
  if (configured.length > 0 && !configured.includes(parsed.origin)) {
    throw badRequest("Billing returnUrl must match an allowed application origin.");
  }
  if (
    configured.length === 0 &&
    parsed.protocol !== "https:" &&
    parsed.hostname !== "localhost" &&
    parsed.hostname !== "127.0.0.1"
  ) {
    throw badRequest("Billing returnUrl must use HTTPS.");
  }
  return parsed.origin;
}

function buildActivatePlanStatements(
  db: D1Database,
  workspaceId: string,
  plan: SaasPlanTier,
  provider: "manual" | BillingProvider,
  opts: {
    externalCustomerId?: string | null;
    externalSubscriptionId?: string | null;
    periodEndIso?: string | null;
    durationDays?: number;
    existingPeriodEnd?: string | null;
    existingPlan?: SaasPlanTier | null;
    now?: string;
  } = {},
): D1PreparedStatement[] {
  const ent = SAAS_PLAN_CATALOG[plan];
  const now = opts.now ?? nowIso();
  const nowMs = Date.parse(now);
  let periodEnd =
    opts.periodEndIso && Number.isFinite(Date.parse(opts.periodEndIso))
      ? new Date(Date.parse(opts.periodEndIso)).toISOString()
      : null;
  if (!periodEnd) {
    const existingEndMs = opts.existingPeriodEnd ? Date.parse(opts.existingPeriodEnd) : 0;
    const baseMs =
      opts.existingPlan === plan && Number.isFinite(existingEndMs) && existingEndMs > nowMs
        ? existingEndMs
        : nowMs;
    periodEnd = new Date(baseMs + (opts.durationDays ?? 30) * 86_400_000).toISOString();
  }

  return [
    db
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
           current_period_end, cancel_at_period_end, grace_until,
           seats_limit, domains_limit, aliases_limit, sends_per_day_limit, ai_requests_per_day, updated_at
         ) VALUES (?1, ?2, ?3, 'ACTIVE', ?4, ?5, ?6, 0, NULL, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(workspace_id) DO UPDATE SET
           plan = excluded.plan,
           provider = excluded.provider,
           status = 'ACTIVE',
           plan_version = CASE WHEN workspace_subscriptions.plan=excluded.plan THEN workspace_subscriptions.plan_version END,
           last_invoice_id = NULL,
           provider_event_at = CASE WHEN workspace_subscriptions.provider=excluded.provider THEN workspace_subscriptions.provider_event_at END,
           -- Clear provider-specific IDs when switching providers instead of retaining stale ones.
           external_customer_id = CASE
             WHEN workspace_subscriptions.provider = excluded.provider
               THEN COALESCE(excluded.external_customer_id, workspace_subscriptions.external_customer_id)
             ELSE excluded.external_customer_id
           END,
           external_subscription_id = CASE
             WHEN workspace_subscriptions.provider = excluded.provider
               THEN COALESCE(excluded.external_subscription_id, workspace_subscriptions.external_subscription_id)
             ELSE excluded.external_subscription_id
           END,
           current_period_end = excluded.current_period_end,
           cancel_at_period_end = 0,
           grace_until = NULL,
           seats_limit = excluded.seats_limit,
           domains_limit = excluded.domains_limit,
           aliases_limit = excluded.aliases_limit,
           sends_per_day_limit = excluded.sends_per_day_limit,
           ai_requests_per_day = excluded.ai_requests_per_day,
           updated_at = excluded.updated_at`,
      )
      .bind(
        workspaceId,
        plan,
        provider,
        opts.externalCustomerId ?? null,
        opts.externalSubscriptionId ?? null,
        periodEnd,
        ent.seatsLimit,
        ent.domainsLimit,
        ent.aliasesLimit,
        ent.sendsPerDayLimit,
        ent.aiRequestsPerDay,
        now,
      ),
    db
      .prepare(`UPDATE workspaces SET plan = ?2, updated_at = ?3 WHERE id = ?1`)
      .bind(workspaceId, plan, now),
  ];
}

export async function activateWorkspacePlan(
  db: D1Database,
  workspaceId: string,
  plan: SaasPlanTier,
  provider: "manual" | BillingProvider,
  opts: {
    externalCustomerId?: string | null;
    externalSubscriptionId?: string | null;
    periodEndIso?: string | null;
    durationDays?: number;
  } = {},
): Promise<void> {
  const existing = await db
    .prepare(
      `SELECT plan, current_period_end FROM workspace_subscriptions WHERE workspace_id = ?1 LIMIT 1`,
    )
    .bind(workspaceId)
    .first<{ plan: SaasPlanTier; current_period_end: string | null }>()
    .catch(() => null);
  await db.batch(
    buildActivatePlanStatements(db, workspaceId, plan, provider, {
      ...opts,
      existingPlan: existing?.plan ?? null,
      existingPeriodEnd: existing?.current_period_end ?? null,
    }),
  );
}

function buildDowngradeToFreeStatements(
  db: D1Database,
  workspaceId: string,
  now: string,
): D1PreparedStatement[] {
  const free = SAAS_PLAN_CATALOG.FREE;
  return [
    db
      .prepare(
        `UPDATE workspace_subscriptions
            SET plan = 'FREE', plan_version = NULL,
                status = 'CANCELLED',
                cancel_at_period_end = 0,
                grace_until = NULL,
                seats_limit = ?2,
                domains_limit = ?3,
                aliases_limit = ?4,
                sends_per_day_limit = ?5,
                ai_requests_per_day = ?6,
                updated_at = ?7
          WHERE workspace_id = ?1`,
      )
      .bind(
        workspaceId,
        free.seatsLimit,
        free.domainsLimit,
        free.aliasesLimit,
        free.sendsPerDayLimit,
        free.aiRequestsPerDay,
        now,
      ),
    db
      .prepare(`UPDATE workspaces SET plan = 'FREE', updated_at = ?2 WHERE id = ?1`)
      .bind(workspaceId, now),
  ];
}

async function notifyWorkspaceOwnerBilling(
  env: Env,
  workspaceId: string,
  event: "receipt" | "renewed" | "payment_failed" | "cancelled",
  plan: string,
  opts: { amountLabel?: string; periodEnd?: string | null } = {},
): Promise<void> {
  const owner = await env.DB.prepare(
    `SELECT u.email FROM workspaces w JOIN users u ON u.id = w.owner_user_id WHERE w.id = ?1 LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{ email: string }>()
    .catch(() => null);
  if (!owner?.email) return;
  const origin = resolveCheckoutReturnOrigin(env);
  await sendBillingNotificationEmail(env, {
    to: owner.email,
    event,
    plan,
    amountLabel: opts.amountLabel,
    periodEnd: opts.periodEnd,
    billingUrl: `${origin}/#/console/billing`,
  }).catch(() => undefined);
}

// Legacy or indeterminate checkouts may have no expiry, duplicate payable links, or no usable hosted URL. Do not guess which one is valid.
async function pendingCheckout(db: D1Database, workspaceId: string) {
  const { results } = await db
    .prepare(
      `SELECT * FROM billing_invoices WHERE workspace_id=?1 AND status='PENDING'
     AND (julianday(expires_at) IS NULL OR julianday(expires_at)>julianday('now'))
     ORDER BY created_at DESC LIMIT 2`,
    )
    .bind(workspaceId)
    .all<InvoiceRow>();
  const invoice = results[0];
  const review =
    results.length > 1 ||
    Boolean(
      invoice &&
        (!Number.isFinite(Date.parse(invoice.expires_at ?? "")) ||
          (invoice.provider === "dodo" &&
            (!invoice.provider_ref || !isAllowedDodoCheckoutUrl(invoice.checkout_url)))),
    );
  return { invoice, review };
}

export async function getWorkspaceBillingSummary(
  env: Env,
  workspaceId: string,
  actor?: Actor | null,
): Promise<WorkspaceBillingSummary> {
  const effPromise = getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  const [eff, usage, invRes, intent, pending] = await Promise.all([
    effPromise,
    effPromise.then((resolved) => getWorkspaceUsageSnapshot(env.DB, resolved)),
    env.DB.prepare(
      `SELECT i.*, (SELECT COALESCE(SUM(amount),0) FROM billing_refunds WHERE invoice_id=i.id) AS refunded_amount
         FROM billing_invoices i WHERE workspace_id = ?1 ORDER BY (status='PENDING') DESC,created_at DESC LIMIT 30`,
    )
      .bind(workspaceId)
      .all<InvoiceRow>(),
    env.DB.prepare(
      `SELECT plan,checkout_url FROM billing_checkout_intents
      WHERE workspace_id=?1 AND expires_at > ?2`,
    )
      .bind(workspaceId, nowIso())
      .first<{ plan: PaidPlanTier; checkout_url: string | null }>(),
    pendingCheckout(env.DB, workspaceId),
  ]);

  const providersConfigured = billingProvidersReadiness(env);
  const sepayBank = providersConfigured.sepay
    ? {
        bankCode: env.SEPAY_BANK_CODE!.trim(),
        accountNumber: env.SEPAY_BANK_ACCOUNT!.trim(),
        accountName: env.SEPAY_ACCOUNT_NAME?.trim() || null,
      }
    : null;

  const isActiveDodo =
    eff.provider === "dodo" &&
    Boolean(eff.externalSubscriptionId) &&
    (eff.status === "ACTIVE" || eff.status === "TRIALING");

  return {
    plan: eff.storedPlan,
    planVersion: eff.planVersion,
    pendingChange: intent?.plan ?? null,
    pendingChangeUrl: pending.review || !isAllowedDodoCheckoutUrl(intent?.checkout_url)
      ? null
      : intent.checkout_url,
    checkoutReview: pending.review,
    effectivePlan: eff.effectivePlan,
    provider: eff.provider,
    status: eff.status,
    currentPeriodEnd: eff.currentPeriodEnd,
    cancelAtPeriodEnd: eff.cancelAtPeriodEnd,
    graceUntil: eff.graceUntil,
    hasCustomerPortal: Boolean(
      providersConfigured.dodo && eff.provider === "dodo" && eff.externalCustomerId,
    ),
    canCancel: Boolean(providersConfigured.dodo && isActiveDodo && !eff.cancelAtPeriodEnd),
    isSelfHostedExempt: eff.isSelfHostedExempt,
    entitlements: eff.entitlements,
    usage,
    providersConfigured,
    sepayBank,
    invoices: invRes.results.map((r) =>
      pending.review ||
      (r.provider !== "sepay" && r.provider !== "dodo") ||
      !providersConfigured[r.provider]
        ? { ...toInvoice(r), checkoutUrl: null, qrUrl: null, paymentCode: null }
        : toInvoice(r),
    ),
  };
}

export async function createBillingCheckout(
  env: Env,
  workspaceId: string,
  actorEmail: string,
  input: BillingCheckoutInput,
  opts: { requestUrl?: string; displayName?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<BillingCheckoutResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  await checkOperation(env.DB, workspaceId, "checkout");
  const planSpec = SAAS_PLAN_CATALOG[input.plan];
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + INVOICE_TTL_MS).toISOString();
  const origin = resolveCheckoutReturnOrigin(env, input.returnUrl, opts.requestUrl);
  const readiness = billingProvidersReadiness(env);
  if (!readiness[input.provider])
    throw new AppError(
      503,
      input.provider === "dodo" ? "DODO_NOT_CONFIGURED" : "SEPAY_NOT_CONFIGURED",
      "This payment provider is unavailable.",
    );

  const { invoice: recentPending, review } = await pendingCheckout(env.DB, workspaceId);
  if (review)
    throw new AppError(
      409,
      "CHECKOUT_REVIEW",
      "Reconcile earlier payments before starting a checkout.",
    );
  const key = input.idempotencyKey ?? null;
  if (key) {
    const previous = await env.DB.prepare(
      "SELECT * FROM billing_invoices WHERE workspace_id=? AND checkout_key=?",
    )
      .bind(workspaceId, key)
      .first<InvoiceRow>();
    if (previous) {
      if (previous.plan !== input.plan || previous.provider !== input.provider)
        throw new AppError(409, "CHECKOUT_CONFLICT", "This key belongs to another checkout.");
      return toInvoice(previous);
    }
  }

  // A payable link remains usable until expiry, even after the user switches tabs or providers.
  if (recentPending) {
    if (recentPending.plan !== input.plan || recentPending.provider !== input.provider)
      throw new AppError(
        409,
        "CHECKOUT_PENDING",
        "Resolve the open invoice before starting another checkout.",
      );
    return toInvoice(recentPending, input.provider === "dodo" ? "redirect" : "qr");
  }

  const intent = await env.DB.prepare(
    "SELECT plan FROM billing_checkout_intents WHERE workspace_id=?1 AND expires_at>?2",
  )
    .bind(workspaceId, now)
    .first<{ plan: PaidPlanTier }>();
  if (intent) return { mode: "pending_change", plan: intent.plan };

  if (input.provider === "dodo") {
    const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
    if (!dodoKey) {
      throw new AppError(
        503,
        "DODO_NOT_CONFIGURED",
        "Dodo Payments is not fully configured (requires API key and webhook secret).",
      );
    }
    const productId = dodoProductMap(env)[input.plan];
    if (!productId) {
      throw new AppError(
        503,
        "DODO_PRODUCT_UNCONFIGURED",
        `Dodo product ID for ${input.plan} is not configured for the active Dodo environment.`,
      );
    }
    const baseUrl = dodoBaseUrl(env);
    const amountCents = planSpec.priceUsdMonthly * 100;

    // Prevent double-billing: if the workspace already has an active Dodo subscription, change plan instead.
    const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId);
    if (
      eff.provider === "dodo" &&
      eff.externalSubscriptionId &&
      (eff.status === "ACTIVE" || eff.status === "TRIALING") &&
      eff.effectivePlan !== "FREE"
    ) {
      if (eff.effectivePlan === input.plan) {
        throw badRequest(`Workspace is already on the active ${input.plan} plan.`);
      }
      const intentId = newId();
      const claimed = await env.DB.prepare(
        `INSERT INTO billing_checkout_intents
        (workspace_id,id,plan,provider,created_at,expires_at,plan_version)
        VALUES (?1,?2,?3,'dodo',?4,?5,(SELECT version FROM plan_revisions WHERE plan=?3 ORDER BY rowid DESC LIMIT 1))
        ON CONFLICT(workspace_id) DO UPDATE SET id=excluded.id, plan=excluded.plan, created_at=excluded.created_at,
          checkout_url=NULL,expires_at=excluded.expires_at,plan_version=excluded.plan_version WHERE expires_at<=?4 RETURNING id`,
      )
        .bind(workspaceId, intentId, input.plan, now, expiresAt)
        .first();
      if (!claimed)
        throw new AppError(409, "CHANGE_PENDING", "Another subscription change is pending.");
      let changeRes: Response;
      try {
        changeRes = await fetchImpl(
          `${baseUrl}/subscriptions/${encodeURIComponent(eff.externalSubscriptionId)}/change-plan`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${dodoKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              product_id: productId,
              quantity: 1,
              proration_billing_mode: "prorated_immediately",
              on_payment_failure: "prevent_change",
              collect_via_payment_link: true,
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );
      } catch (err) {
        log.error("billing_dodo_change_plan_network_error", {
          workspaceId,
          plan: input.plan,
          error: err instanceof Error ? err.message : "network_error",
        });
        throw new AppError(
          502,
          "DODO_UNAVAILABLE",
          "Could not reach Dodo Payments to update your plan.",
        );
      }
      const changeJson = (await changeRes.json().catch(() => null)) as {
        payment_link?: string;
        checkout_url?: string;
        payment_id?: string;
        next_billing_date?: string;
        message?: string;
        code?: string;
        error?: { message?: string };
      } | null;
      if (!changeRes.ok) {
        if (changeRes.status < 500)
          await env.DB.prepare("DELETE FROM billing_checkout_intents WHERE id=?")
            .bind(intentId)
            .run();
        log.error("billing_dodo_change_plan_failed", {
          workspaceId,
          status: changeRes.status,
          code: changeJson?.code ?? null,
        });
        throw new AppError(
          502,
          "DODO_CHANGE_PLAN_FAILED",
          changeJson?.message ??
            changeJson?.error?.message ??
            `Dodo plan change failed (HTTP ${changeRes.status})`,
        );
      }
      const payLink = changeJson?.payment_link ?? changeJson?.checkout_url ?? null;
      if (payLink && isAllowedDodoCheckoutUrl(payLink)) {
        await env.DB.prepare("UPDATE billing_checkout_intents SET checkout_url=? WHERE id=?")
          .bind(payLink, intentId)
          .run();
        return { mode: "pending_change", plan: input.plan, checkoutUrl: payLink };
      }
      if (payLink) {
        await env.DB.prepare("UPDATE billing_checkout_intents SET checkout_url=NULL WHERE id=?")
          .bind(intentId)
          .run();
      }
      // A successful change-plan request can precede settlement. Only a confirmed
      // subscription event can change access. The quoted list price is not a receipt.
      return { mode: "pending_change", plan: input.plan };
    }

    const invoiceId = newId();
    const reserved = await env.DB.prepare(
      `INSERT INTO billing_invoices
      (id,workspace_id,provider,plan,amount_cents,currency,status,expires_at,created_at,checkout_key)
      SELECT ?1,?2,'dodo',?3,?4,'USD','PENDING',?5,?6,?7 WHERE NOT EXISTS (
        SELECT 1 FROM billing_invoices WHERE workspace_id=?2 AND status='PENDING'
          AND (expires_at IS NULL OR expires_at>?6))
      ON CONFLICT DO NOTHING RETURNING id`,
    )
      .bind(invoiceId, workspaceId, input.plan, amountCents, expiresAt, now, key)
      .first();
    if (!reserved) throw new AppError(409, "CHECKOUT_PENDING", "A checkout is already pending.");
    const customerName = opts.displayName?.trim() || actorEmail.split("@")[0] || "Customer";
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}/checkouts`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${dodoKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          product_cart: [{ product_id: productId, quantity: 1 }],
          customer: { email: actorEmail, name: customerName },
          // Clean hash-free return route so Dodo's query params never corrupt the SPA hash.
          return_url: `${origin}/api/billing/return?invoice=${encodeURIComponent(invoiceId)}`,
          metadata: {
            invoice_id: invoiceId,
            workspace_id: workspaceId,
            plan: input.plan,
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      log.error("billing_dodo_checkout_network_error", {
        workspaceId,
        plan: input.plan,
        error: err instanceof Error ? err.message : "network_error",
      });
      throw new AppError(
        502,
        "DODO_UNAVAILABLE",
        "Checkout confirmation is missing. Check billing status before paying.",
      );
    }

    const json = (await res.json().catch(() => null)) as {
      session_id?: string;
      checkout_url?: string;
      code?: string;
      message?: string;
      error?: { message?: string };
    } | null;

    if (
      !res.ok || typeof json?.session_id !== "string" || !json.session_id.trim() ||
      !isAllowedDodoCheckoutUrl(json?.checkout_url)
    ) {
      if (!res.ok && res.status < 500) {
        await env.DB.prepare(
          "UPDATE billing_invoices SET status='FAILED' WHERE id=? AND status='PENDING'",
        )
          .bind(invoiceId)
          .run();
      }
      log.error("billing_dodo_checkout_failed", {
        workspaceId,
        plan: input.plan,
        status: res.status,
        code: json?.code ?? null,
      });
      throw new AppError(
        502,
        "DODO_CHECKOUT_FAILED",
        json?.message ?? json?.error?.message ?? `Dodo checkout failed (HTTP ${res.status})`,
      );
    }

    const providerRef = json.session_id.trim();
    const updated = await env.DB.prepare(
      `UPDATE billing_invoices SET provider_ref=?2, checkout_url=?3
      WHERE id=?1 AND status='PENDING' RETURNING id`,
    )
      .bind(invoiceId, providerRef, json.checkout_url)
      .first();
    if (!updated) {
      const settled = await env.DB.prepare("SELECT * FROM billing_invoices WHERE id=?")
        .bind(invoiceId)
        .first<InvoiceRow>();
      if (!settled) throw notFound("Invoice not found.");
      return toInvoice(settled);
    }

    return {
      id: invoiceId,
      workspaceId,
      provider: "dodo",
      providerRef,
      plan: input.plan,
      amountCents,
      currency: "USD",
      status: "PENDING",
      paymentCode: null,
      checkoutUrl: json.checkout_url,
      qrUrl: null,
      expiresAt,
      paidAt: null,
      createdAt: now,
      mode: "redirect",
    };
  }

  // SePay VietQR (VND)
  const bankCode = env.SEPAY_BANK_CODE?.trim();
  const bankAcc = env.SEPAY_BANK_ACCOUNT?.trim();
  if (!bankCode || !bankAcc) {
    throw new AppError(
      503,
      "SEPAY_NOT_CONFIGURED",
      "SePay VietQR is not fully configured (requires SEPAY_BANK_CODE, SEPAY_BANK_ACCOUNT, and SEPAY_WEBHOOK_SECRET).",
    );
  }
  const current = await getEffectiveWorkspaceEntitlements(env, workspaceId);
  if (
    current.provider === "dodo" &&
    current.externalSubscriptionId &&
    current.effectivePlan !== "FREE"
  ) {
    throw badRequest("Wait for your Dodo subscription to end before switching payment providers.");
  }
  const amountVnd = planSpec.priceVndMonthly;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const invoiceId = newId();
    const paymentCode = `MV${newId().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    const qrUrl =
      `https://qr.sepay.vn/img?acc=${encodeURIComponent(bankAcc)}` +
      `&bank=${encodeURIComponent(bankCode)}` +
      `&amount=${amountVnd}` +
      `&des=${encodeURIComponent(paymentCode)}`;
    try {
      const created = await env.DB.prepare(
        `INSERT INTO billing_invoices (
           id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
           payment_code, checkout_url, qr_url, expires_at, created_at,checkout_key
         ) SELECT ?1,?2,'sepay',?3,?4,?5,'VND','PENDING',?3,NULL,?6,?7,?8,?9
           WHERE NOT EXISTS (SELECT 1 FROM billing_invoices WHERE workspace_id=?2
             AND status='PENDING' AND (expires_at IS NULL OR expires_at>?8))
           ON CONFLICT(workspace_id,checkout_key) WHERE checkout_key IS NOT NULL DO NOTHING RETURNING id`,
      )
        .bind(
          invoiceId,
          workspaceId,
          paymentCode,
          input.plan,
          amountVnd,
          qrUrl,
          expiresAt,
          now,
          key,
        )
        .first();
      if (!created) throw new AppError(409, "CHECKOUT_PENDING", "A checkout is already pending.");
      return {
        id: invoiceId,
        workspaceId,
        provider: "sepay",
        providerRef: paymentCode,
        plan: input.plan,
        amountCents: amountVnd,
        currency: "VND",
        status: "PENDING",
        paymentCode,
        checkoutUrl: null,
        qrUrl,
        expiresAt,
        paidAt: null,
        createdAt: now,
        mode: "qr",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (!/UNIQUE constraint failed/i.test(msg) || attempt === 2) throw err;
    }
  }
  throw new AppError(500, "INVOICE_CREATE_FAILED", "Could not allocate a unique payment code.");
}

/** Query Dodo Payments checkout session directly to reconcile delayed/missed webhooks. */
export async function syncBillingInvoice(
  env: Env,
  workspaceId: string,
  invoiceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BillingInvoice> {
  const row = await env.DB.prepare(
    `SELECT * FROM billing_invoices WHERE id = ?1 AND workspace_id = ?2 LIMIT 1`,
  )
    .bind(invoiceId, workspaceId)
    .first<InvoiceRow>();
  if (!row) throw notFound("Invoice not found.");
  if (row.status !== "PENDING" || row.provider !== "dodo" || !row.provider_ref) {
    return toInvoice(row);
  }
  const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
  if (!dodoKey) return toInvoice(row);

  let res: Response;
  try {
    res = await fetchImpl(`${dodoBaseUrl(env)}/checkouts/${encodeURIComponent(row.provider_ref)}`, {
      headers: { Authorization: `Bearer ${dodoKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    return toInvoice(row);
  }
  if (!res.ok) return toInvoice(row);
  const session = (await res.json().catch(() => null)) as {
    payment_status?: string;
    payment_id?: string;
    subscription_id?: string;
    customer?: { customer_id?: string };
    next_billing_date?: string;
  } | null;
  const st = (session?.payment_status ?? "").toLowerCase();
  if (st === "succeeded" || st === "paid") {
    if (!session?.payment_id) return toInvoice(row);
    // A checkout status alone does not attest product, currency or amount.
    const details = await fetchImpl(
      `${dodoBaseUrl(env)}/payments/${encodeURIComponent(session.payment_id)}`,
      {
        headers: { Authorization: `Bearer ${dodoKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (!details.ok) return toInvoice(row);
    const payment = await details.json<DodoData>();
    if (
      payment.status !== "succeeded" ||
      payment.payment_id !== session.payment_id ||
      payment.metadata?.invoice_id !== row.id ||
      payment.metadata?.workspace_id !== workspaceId ||
      payment.refund_status ||
      payment.dispute_status
    )
      return toInvoice(row);
    await storeVerifiedEvent(
      env,
      "dodo",
      `sync:${session.payment_id}`,
      JSON.stringify({ type: "payment.succeeded", data: payment }),
    );
  } else if (st === "failed") {
    await env.DB.prepare(
      `UPDATE billing_invoices SET status = 'FAILED' WHERE id = ?1 AND status = 'PENDING'`,
    )
      .bind(row.id)
      .run();
  }
  const updated = await env.DB.prepare(`SELECT * FROM billing_invoices WHERE id = ?1 LIMIT 1`)
    .bind(row.id)
    .first<InvoiceRow>();
  return toInvoice(updated ?? row);
}

/** Hash-free checkout return handler; reconciles status against Dodo API instead of trusting query params. */
export async function handleBillingReturn(
  env: Env,
  requestUrl: string,
  sessionWorkspaceId: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const url = new URL(requestUrl);
  const origin = resolveCheckoutReturnOrigin(env, undefined, requestUrl);
  const invoiceId = url.searchParams.get("invoice")?.trim() ?? "";
  const queryStatus = (url.searchParams.get("status") ?? "").trim().toLowerCase();

  if (!invoiceId) {
    return `${origin}/#/console/billing`;
  }

  // A hosted return is public. Reconcile only after the route proves a verified
  // owner/admin session for the invoice's workspace.
  if (!sessionWorkspaceId) {
    return `${origin}/#/console/billing?invoice=${encodeURIComponent(invoiceId)}&result=pending`;
  }

  let result: "succeeded" | "pending" | "failed" | "cancelled" = "pending";
  if (queryStatus === "cancelled" || queryStatus === "canceled") {
    result = "cancelled";
  } else if (queryStatus === "failed") {
    result = "failed";
  }

  const row = await env.DB.prepare(
    `SELECT id, workspace_id, status FROM billing_invoices WHERE id = ?1 LIMIT 1`,
  )
    .bind(invoiceId)
    .first<{ id: string; workspace_id: string; status: string }>();

  if (row && row.workspace_id === sessionWorkspaceId) {
    if (row.status === "PAID") {
      result = "succeeded";
    } else if (row.status === "PENDING") {
      const synced = await syncBillingInvoice(env, row.workspace_id, row.id, fetchImpl).catch(
        () => null,
      );
      if (synced?.status === "PAID") result = "succeeded";
      else if (synced?.status === "FAILED") result = "failed";
    } else if (row.status === "FAILED") {
      result = "failed";
    }
  }

  return `${origin}/#/console/billing?invoice=${encodeURIComponent(invoiceId)}&result=${result}`;
}

export async function createBillingPortalSession(
  env: Env,
  workspaceId: string,
  requestUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url: string }> {
  const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
  if (!dodoKey) throw new AppError(503, "DODO_NOT_CONFIGURED", "Dodo Payments is not configured.");
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId);
  if (eff.provider !== "dodo" || !eff.externalCustomerId) {
    throw badRequest("No Dodo Payments customer record found for this workspace.");
  }
  const returnUrl = `${resolveCheckoutReturnOrigin(env, undefined, requestUrl)}/#/console/billing`;
  const endpoint = `${dodoBaseUrl(env)}/customers/${encodeURIComponent(eff.externalCustomerId)}/customer-portal/session?return_url=${encodeURIComponent(returnUrl)}`;
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${dodoKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  const json = (await res.json().catch(() => null)) as { link?: string; message?: string } | null;
  if (!res.ok || !json?.link) {
    log.error("billing_dodo_portal_failed", { workspaceId, status: res.status });
    throw new AppError(
      502,
      "DODO_PORTAL_FAILED",
      json?.message ?? `Could not open billing portal (HTTP ${res.status})`,
    );
  }
  return { url: json.link };
}

export async function cancelWorkspaceSubscription(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ cancelledAtPeriodEnd: boolean; currentPeriodEnd: string | null }> {
  const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
  if (!dodoKey) throw new AppError(503, "DODO_NOT_CONFIGURED", "Dodo Payments is not configured.");
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId);
  if (
    eff.provider !== "dodo" ||
    !eff.externalSubscriptionId ||
    (eff.status !== "ACTIVE" && eff.status !== "TRIALING")
  ) {
    throw badRequest("No active Dodo Payments subscription to cancel.");
  }
  const res = await fetchImpl(
    `${dodoBaseUrl(env)}/subscriptions/${encodeURIComponent(eff.externalSubscriptionId)}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${dodoKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cancel_at_next_billing_date: true }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const json = (await res.json().catch(() => null)) as {
    next_billing_date?: string;
    message?: string;
  } | null;
  if (!res.ok) {
    log.error("billing_dodo_cancel_failed", { workspaceId, status: res.status });
    throw new AppError(
      502,
      "DODO_CANCEL_FAILED",
      json?.message ?? `Cancel request failed (HTTP ${res.status})`,
    );
  }
  const now = nowIso();
  const periodEnd = json?.next_billing_date ?? eff.currentPeriodEnd;
  await env.DB.prepare(
    `UPDATE workspace_subscriptions
        SET cancel_at_period_end = 1,
            current_period_end = COALESCE(?2, current_period_end),
            updated_at = ?3
      WHERE workspace_id = ?1 AND external_subscription_id = ?4`,
  )
    .bind(workspaceId, periodEnd, now, eff.externalSubscriptionId)
    .run();
  await notifyWorkspaceOwnerBilling(env, workspaceId, "cancelled", eff.effectivePlan, {
    periodEnd,
  });
  return { cancelledAtPeriodEnd: true, currentPeriodEnd: periodEnd };
}

type BillingOutcome = { handled: boolean; invoiceId?: string; plan?: SaasPlanTier };
type DodoData = {
  payment_id?: string;
  subscription_id?: string;
  product_id?: string;
  product_cart?: Array<{ product_id?: string; quantity?: number }> | null;
  subscription_ids?: string[];
  charge_type?: string | null;
  quantity?: number;
  total_amount?: number;
  status?: string;
  refund_status?: string | null;
  dispute_status?: string | null;
  tax?: number | null;
  discounts?: Array<{ type: string; amount: number; discount_id: string }> | null;
  refund_id?: string;
  dispute_id?: string;
  is_partial?: boolean;
  amount?: number;
  currency?: string;
  next_billing_date?: string;
  cancel_at_next_billing_date?: boolean;
  customer?: { customer_id?: string };
  metadata?: { invoice_id?: string; workspace_id?: string };
};

function matchedCharge(inv: InvoiceRow, data: DodoData) {
  const total = data.total_amount;
  const tax = data.tax ?? 0;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    data.currency !== inv.currency ||
    !Number.isSafeInteger(tax) ||
    tax < 0 ||
    tax >= total
  )
    return null;
  const discounts = data.discounts ?? [];
  if (!Array.isArray(discounts) || discounts.length > 1) return null;
  // ponytail: one percentage discount in basis points. Require itemized evidence for stacked or flat discounts.
  const d = discounts[0];
  if (
    discounts.length &&
    (!d?.discount_id ||
      d.type !== "percentage" ||
      !Number.isSafeInteger(d.amount) ||
      d.amount <= 0 ||
      d.amount >= 10000)
  )
    return null;
  const discount = d ? (inv.amount_cents * d.amount) / 10000 : 0;
  if (!Number.isInteger(discount) || total !== inv.amount_cents - discount + tax) return null;
  return { total, tax, discount };
}

async function settleInvoice(
  db: D1Database,
  invoice: InvoiceRow,
  reference: string,
  now: string,
  data?: DodoData,
  charge?: NonNullable<ReturnType<typeof matchedCharge>>,
) {
  const ws = invoice.workspace_id;
  const existing = await db
    .prepare(
      `SELECT plan, current_period_end, updated_at FROM workspace_subscriptions
    WHERE workspace_id=?`,
    )
    .bind(ws)
    .first<{ plan: SaasPlanTier; current_period_end: string | null; updated_at: string }>();
  const provider = data ? "dodo" : "sepay";
  return [
    guard(
      db,
      `(SELECT updated_at FROM workspace_subscriptions WHERE workspace_id=?1) IS ?2`,
      ws,
      existing?.updated_at ?? null,
    ),
    guard(
      db,
      `NOT EXISTS (SELECT 1 FROM billing_effects WHERE provider=?1 AND reference=?2)
      AND NOT EXISTS (SELECT 1 FROM billing_invoices WHERE provider=?1 AND provider_payment_id=?2 AND id<>?3)`,
      provider,
      reference,
      invoice.id,
    ),
    db
      .prepare(
        `UPDATE billing_invoices SET status='PAID',provider_payment_id=?4,paid_at=?5,
        charged_amount=?6,tax_amount=?7,discount_amount=?8
      WHERE id=?1 AND workspace_id=?2 AND provider=?3 AND status='PENDING'
        AND (expires_at IS NULL OR julianday(expires_at)>julianday(?5))`,
      )
      .bind(
        invoice.id,
        ws,
        provider,
        reference,
        now,
        charge?.total ?? invoice.amount_cents,
        charge?.tax ?? 0,
        charge?.discount ?? 0,
      ),
    guard(db, "changes() = 1"),
    db
      .prepare(
        "INSERT INTO billing_effects(provider,reference,workspace_id,invoice_id,applied_at) VALUES(?,?,?,?,?)",
      )
      .bind(provider, reference, ws, invoice.id, now),
    ...buildActivatePlanStatements(db, ws, invoice.plan, provider, {
      externalCustomerId: data?.customer?.customer_id,
      externalSubscriptionId: data?.subscription_id,
      periodEndIso: data?.next_billing_date,
      existingPlan: existing?.plan,
      existingPeriodEnd: existing?.current_period_end,
      now,
    }),
    db
      .prepare(
        `UPDATE workspace_subscriptions SET last_invoice_id=?2,
      plan_version=(SELECT plan_version FROM billing_invoices WHERE id=?2) WHERE workspace_id=?1`,
      )
      .bind(ws, invoice.id),
    db
      .prepare("DELETE FROM billing_checkout_intents WHERE workspace_id=? AND plan=?")
      .bind(ws, invoice.plan),
  ];
}

type VerifiedEvent = {
  provider: BillingProvider;
  event_id: string;
  envelope: string;
  received_at: string;
  revision: number;
};

/** Check recent unconfirmed Dodo sessions. Legacy checkouts without a TTL require manual review. */
export async function checkPendingDodo(env: Env) {
  if (!billingProvidersReadiness(env).dodo) return;
  const before = new Date(Date.now() - 300000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id,workspace_id FROM billing_invoices i
    WHERE provider='dodo' AND status='PENDING' AND provider_ref IS NOT NULL AND julianday(expires_at)>julianday(?1)
      AND created_at<?2 AND (last_checked_at IS NULL OR last_checked_at<?2)
      AND NOT EXISTS (SELECT 1 FROM billing_invoices j WHERE j.workspace_id=i.workspace_id
        AND j.status='PENDING' AND j.id<>i.id AND (julianday(j.expires_at) IS NULL OR julianday(j.expires_at)>julianday('now')))
    ORDER BY last_checked_at,created_at LIMIT 5`,
  )
    .bind(nowIso(), before)
    .all<{ id: string; workspace_id: string }>();
  for (const row of results) {
    const claim = await env.DB.prepare(
      `UPDATE billing_invoices SET last_checked_at=?1 WHERE id=?2
      AND status='PENDING' AND (last_checked_at IS NULL OR last_checked_at<?3) RETURNING id`,
    )
      .bind(nowIso(), row.id, before)
      .first();
    if (claim)
      await syncBillingInvoice(env, row.workspace_id, row.id).catch(() =>
        log.warn("billing_sync_failed", {}),
      );
  }
}

export async function retryBillingInbox(env: Env) {
  const due = await env.DB.prepare(
    `SELECT provider,event_id,envelope,received_at,revision FROM billing_inbox
    WHERE state='PENDING' AND retry_at<=? AND (?=0 OR provider='dodo') ORDER BY retry_at LIMIT 10`,
  )
    .bind(nowIso(), Number(env.ENVIRONMENT === "staging"))
    .all<VerifiedEvent>();
  for (const row of due.results) {
    try {
      await applyVerifiedEvent(env, row);
    } catch {
      await env.DB.prepare(
        `UPDATE billing_inbox SET attempts=attempts+1, retry_at=?3,
        state=CASE WHEN attempts>=7 THEN 'REVIEW' ELSE 'PENDING' END
        WHERE provider=?1 AND event_id=?2 AND state='PENDING' AND revision=?4`,
      )
        .bind(
          row.provider,
          row.event_id,
          new Date(Date.now() + 300_000).toISOString(),
          row.revision,
        )
        .run();
      log.warn("billing_retry_failed", { provider: row.provider });
    }
  }
}

async function storeVerifiedEvent(env: Env, provider: BillingProvider, id: string, body: string) {
  if (!id || id.length > 200) throw badRequest("Invalid billing event ID.");
  if (
    await env.DB.prepare(
      "SELECT 1 FROM billing_review_log WHERE provider=? AND event_id=? AND action='close'",
    )
      .bind(provider, id)
      .first()
  )
    return { handled: false };
  const envelope = await encryptSecret(env, body, `billing:${provider}:${id}`);
  const row = await env.DB.prepare(
    `INSERT INTO billing_inbox(provider,event_id,envelope,received_at,retry_at)
    SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (
      SELECT 1 FROM billing_webhook_events WHERE provider=?1 AND event_id=?2)
    ON CONFLICT DO NOTHING RETURNING provider,event_id,envelope,received_at,revision`,
  )
    .bind(provider, id, envelope, nowIso(), new Date(Date.now() + 60_000).toISOString())
    .first<VerifiedEvent>();
  return row ? applyVerifiedEvent(env, row) : { handled: false };
}

async function applyVerifiedEvent(env: Env, row: VerifiedEvent): Promise<BillingOutcome> {
  const { provider, event_id: id, received_at: now } = row;
  const db = env.DB;
  const payload = JSON.parse(await decryptSecret(env, row.envelope, `billing:${provider}:${id}`));
  const type = provider === "dodo" ? String(payload.type ?? "unknown") : "transfer.in";
  const review = async (reason = "MATCH_REQUIRED", invoice?: InvoiceRow | null) => {
    const amount =
      provider === "sepay"
        ? payload.transferAmount
        : (payload.data?.total_amount ?? payload.data?.amount);
    const currency = provider === "sepay" ? "VND" : payload.data?.currency;
    const changed = await db
      .prepare(
        `UPDATE billing_inbox SET state='REVIEW',review_reason=?4,event_type=?5,invoice_id=?6,reported_amount=?7,currency=?8
         WHERE provider=?1 AND event_id=?2 AND state='PENDING' AND revision=?3`,
      )
      .bind(
        provider,
        id,
        row.revision,
        reason,
        /^[a-z_.]{1,60}$/.test(type) ? type : "unknown",
        invoice?.id ?? null,
        Number.isSafeInteger(amount) ? amount : null,
        typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : null,
      )
      .run();
    if (changed.meta.changes) log.warn("billing_review_required", { provider, type });
    return { handled: false };
  };
  const commit = async (writes: D1PreparedStatement[]) => {
    await db.batch([
      db
        .prepare(
          `UPDATE billing_inbox SET state='DONE',envelope=NULL WHERE provider=? AND event_id=? AND state='PENDING' AND revision=?`,
        )
        .bind(provider, id, row.revision),
      guard(db, "changes() = 1"),
      ...writes,
      db
        .prepare(
          "INSERT INTO billing_webhook_events(provider,event_id,event_type,received_at) VALUES(?,?,?,?)",
        )
        .bind(provider, id, type.slice(0, 120), now),
      clearGuards(db),
    ]);
  };
  try {
    if (provider === "sepay") {
      const codes = new Set(
        `${payload.content ?? ""} ${payload.description ?? ""}`
          .toUpperCase()
          .match(/\bMV[A-Z0-9]{10}\b/g),
      );
      if (codes.size !== 1) return review();
      const inv = await db
        .prepare(
          `SELECT * FROM billing_invoices WHERE provider='sepay' AND currency='VND'
        AND payment_code=? AND status='PENDING'`,
        )
        .bind([...codes][0])
        .first<InvoiceRow>();
      if (
        !inv ||
        !Number.isSafeInteger(payload.transferAmount) ||
        payload.transferAmount !== inv.amount_cents
      )
        return review(
          !inv ? "INVOICE" : payload.transferAmount < inv.amount_cents ? "UNDERPAID" : "OVERPAID",
          inv,
        );
      const ref = String(payload.referenceCode ?? "").trim() || id;
      await commit(await settleInvoice(db, inv, ref, now));
      await notifyWorkspaceOwnerBilling(env, inv.workspace_id, "receipt", inv.plan, {
        amountLabel: `${inv.amount_cents.toLocaleString("en-US")} VND`,
      });
      return { handled: true, invoiceId: inv.id, plan: inv.plan };
    }
    const data: DodoData = payload.data ?? {};
    const meta = data.metadata;
    // Dodo product_cart can be empty for subscription payments. Verify the actual subscription
    // before granting access. Neither the checkout plan nor customer metadata proves the product.
    if (type === "payment.succeeded") {
      if (
        data.refund_status ||
        data.dispute_status ||
        (data.status && data.status !== "succeeded") ||
        (data.charge_type && data.charge_type !== "new") ||
        (data.subscription_ids &&
          (data.subscription_ids.length !== 1 ||
            data.subscription_ids[0] !== data.subscription_id)) ||
        (data.product_cart?.[0]?.quantity != null && data.product_cart[0].quantity !== 1)
      )
        return review("PAYMENT_EVIDENCE");
      if (!data.product_id && !data.product_cart?.length && data.subscription_id) {
        const key = env.DODO_PAYMENTS_API_KEY?.trim();
        if (!key || !meta?.workspace_id || !meta.invoice_id || !data.customer?.customer_id)
          return review("SUBSCRIPTION_EVIDENCE");
        const response = await fetch(
          `${dodoBaseUrl(env)}/subscriptions/${encodeURIComponent(data.subscription_id)}`,
          {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(12_000),
          },
        );
        if (!response.ok) throw new Error("Subscription lookup failed.");
        const sub = await response.json<DodoData>();
        if (sub.status === "pending") throw new Error("Subscription not active yet.");
        if (
          sub.status !== "active" ||
          sub.subscription_id !== data.subscription_id ||
          sub.metadata?.invoice_id !== meta.invoice_id ||
          sub.metadata?.workspace_id !== meta.workspace_id ||
          sub.customer?.customer_id !== data.customer.customer_id ||
          sub.quantity !== 1 ||
          !sub.product_id ||
          sub.currency !== data.currency ||
          !sub.next_billing_date
        )
          return review("SUBSCRIPTION_EVIDENCE");
        data.product_id = sub.product_id;
        data.next_billing_date = sub.next_billing_date;
      }
    }
    const productId = data.product_id ?? data.product_cart?.[0]?.product_id;
    const plan = Object.entries(dodoProductMap(env)).find(
      ([, pid]) => pid && pid === productId,
    )?.[0] as PaidPlanTier | undefined;
    const sid = data.subscription_id;
    const payment = data.payment_id;
    const eventTime = Date.parse(payload.timestamp ?? now);
    if (!Number.isFinite(eventTime) || eventTime > Date.now() + 300_000) return review();
    const at = new Date(eventTime).toISOString();
    const inv =
      meta?.invoice_id || payment
        ? await db
            .prepare(
              `SELECT * FROM billing_invoices WHERE provider='dodo'
      AND (id=?1 OR provider_ref=?2 OR provider_payment_id=?2) ORDER BY (provider_payment_id=?2) DESC LIMIT 1`,
            )
            .bind(meta?.invoice_id ?? "", payment ?? "")
            .first<InvoiceRow>()
        : null;
    if (
      inv &&
      ((meta?.workspace_id && inv.workspace_id !== meta.workspace_id) ||
        (meta?.invoice_id && inv.id !== meta.invoice_id))
    )
      return review("IDENTITY");
    if (type === "refund.succeeded" || type === "dispute.lost") {
      if (!inv || !payment || inv.provider_payment_id !== payment) return review();
      const refundId = type === "refund.succeeded" ? data.refund_id : data.dispute_id;
      const amount = data.amount;
      if (
        !refundId ||
        typeof refundId !== "string" ||
        typeof amount !== "number" ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        data.currency !== inv.currency ||
        !inv.charged_amount
      )
        return review("REFUND_EVIDENCE", inv);
      const reference = `${type}:${refundId}`;
      const duplicate = await db
        .prepare("SELECT invoice_id,amount FROM billing_refunds WHERE reference=?")
        .bind(reference)
        .first<{ invoice_id: string; amount: number }>();
      if (duplicate) {
        if (duplicate.invoice_id !== inv.id || duplicate.amount !== amount)
          return review("REFUND_CONFLICT", inv);
        await commit([]);
        return { handled: false };
      }
      if (inv.status !== "PAID") return review("REFUND_STATE", inv);
      const credited =
        (await db
          .prepare("SELECT COALESCE(SUM(amount),0) AS n FROM billing_refunds WHERE invoice_id=?")
          .bind(inv.id)
          .first<number>("n")) ?? 0;
      const balance = inv.charged_amount - credited - amount;
      if (
        balance < 0 ||
        (data.is_partial === false && balance !== 0) ||
        (data.is_partial === true && amount === inv.charged_amount)
      )
        return review("REFUND_AMOUNT", inv);
      const writes = [
        guard(
          db,
          `(SELECT COALESCE(SUM(amount),0) FROM billing_refunds WHERE invoice_id=?1)=?2
          AND EXISTS(SELECT 1 FROM billing_invoices WHERE id=?1 AND status='PAID')`,
          inv.id,
          credited,
        ),
        db
          .prepare(
            "INSERT INTO billing_refunds(reference,invoice_id,amount,received_at) VALUES(?,?,?,?)",
          )
          .bind(reference, inv.id, amount, now),
      ];
      if (balance === 0) {
        const latest = await db
          .prepare("SELECT last_invoice_id FROM workspace_subscriptions WHERE workspace_id=?")
          .bind(inv.workspace_id)
          .first<string>("last_invoice_id");
        writes.push(
          db
            .prepare("UPDATE billing_invoices SET status='REFUNDED' WHERE id=? AND status='PAID'")
            .bind(inv.id),
          guard(db, "changes()=1"),
        );
        if (latest === inv.id)
          writes.push(
            guard(
              db,
              "EXISTS (SELECT 1 FROM workspace_subscriptions WHERE workspace_id=? AND provider='dodo' AND last_invoice_id=?)",
              inv.workspace_id,
              inv.id,
            ),
            ...buildDowngradeToFreeStatements(db, inv.workspace_id, now),
          );
      }
      await commit(writes);
      return { handled: true, invoiceId: inv.id };
    }
    if (type === "payment.failed") {
      if (!inv || inv.status !== "PENDING") return review();
      await commit([
        db
          .prepare("UPDATE billing_invoices SET status='FAILED' WHERE id=? AND status='PENDING'")
          .bind(inv.id),
        guard(db, "changes() = 1"),
        db.prepare("DELETE FROM billing_checkout_intents WHERE id=?").bind(inv.id),
      ]);
      await notifyWorkspaceOwnerBilling(env, inv.workspace_id, "payment_failed", inv.plan);
      return { handled: true, invoiceId: inv.id };
    }
    if (type === "payment.succeeded" || type === "subscription.active") {
      if (
        (type === "payment.succeeded" && !payment) ||
        (type === "subscription.active" && !sid) ||
        (data.next_billing_date && !(Date.parse(data.next_billing_date) > Date.parse(now)))
      )
        return review();
      if (
        !plan ||
        !inv ||
        plan !== inv.plan ||
        (!payment && !sid) ||
        (data.product_cart != null &&
          (!Array.isArray(data.product_cart) ||
            data.product_cart.length > 1 ||
            (data.product_cart.length === 1 && data.product_cart[0]?.product_id !== productId))) ||
        (data.currency && data.currency.toUpperCase() !== inv.currency)
      )
        return review();
      const charge = matchedCharge(inv, data);
      if (
        type === "payment.succeeded" &&
        (!charge || (inv.charged_amount != null && inv.charged_amount !== charge.total))
      ) {
        return review(
          typeof data.total_amount === "number" && data.total_amount < inv.amount_cents
            ? "UNDERPAID"
            : "CHARGE_MISMATCH",
          inv,
        );
      }
      if (type === "subscription.active" && inv.status === "PENDING") {
        // A subscription can be created before collection. Let the verified payment arrive first.
        await db
          .prepare(
            `UPDATE billing_inbox SET attempts=attempts+1,retry_at=?4,
          review_reason='WAIT_PAYMENT',event_type='subscription.active',invoice_id=?5,
          state=CASE WHEN attempts>=7 THEN 'REVIEW' ELSE 'PENDING' END
          WHERE provider=?1 AND event_id=?2 AND revision=?3 AND state='PENDING'`,
          )
          .bind(provider, id, row.revision, new Date(Date.now() + 300000).toISOString(), inv.id)
          .run();
        return { handled: false };
      }
      if (inv.status === "PAID") {
        if (
          payment &&
          inv.provider_payment_id &&
          !inv.provider_payment_id.startsWith("invoice:") &&
          inv.provider_payment_id !== payment
        )
          return review();
        await commit([
          db
            .prepare(
              `UPDATE workspace_subscriptions SET external_customer_id=COALESCE(external_customer_id,?1),
            external_subscription_id=COALESCE(external_subscription_id,?2)
            WHERE workspace_id=?3 AND last_invoice_id=?4 AND provider='dodo' AND plan=?5
            AND (external_subscription_id IS NULL OR ?2 IS NULL OR external_subscription_id=?2)`,
            )
            .bind(data.customer?.customer_id ?? null, sid ?? null, inv.workspace_id, inv.id, plan),
          guard(db, "changes() = 1"),
          db
            .prepare(
              "UPDATE billing_invoices SET provider_payment_id=COALESCE(?,provider_payment_id) WHERE id=?",
            )
            .bind(payment ?? null, inv.id),
        ]);
      } else {
        if (inv.status !== "PENDING") return review();
        if (!charge || !payment) return review("PAYMENT_EVIDENCE", inv);
        const writes = await settleInvoice(db, inv, payment, now, data, charge);
        writes.unshift(
          guard(
            db,
            `NOT EXISTS (SELECT 1 FROM workspace_subscriptions
          WHERE workspace_id=?1 AND provider='dodo' AND (provider_event_at>?2 OR
            (status IN ('ACTIVE','TRIALING') AND external_subscription_id IS NOT NULL AND external_subscription_id<>?3)))`,
            inv.workspace_id,
            at,
            sid ?? "",
          ),
        );
        writes.push(
          db
            .prepare("UPDATE workspace_subscriptions SET provider_event_at=? WHERE workspace_id=?")
            .bind(at, inv.workspace_id),
        );
        await commit(writes);
        if (payment && data.total_amount !== undefined)
          await notifyWorkspaceOwnerBilling(env, inv.workspace_id, "receipt", plan, {
            amountLabel: `${(data.total_amount / 100).toFixed(2)} ${inv.currency}`,
          });
      }
      return { handled: true, invoiceId: inv.id, plan };
    }
    if (!sid) return review();
    const target = await db
      .prepare(
        `SELECT workspace_id,plan,current_period_end FROM workspace_subscriptions
      WHERE provider='dodo' AND external_subscription_id=? AND status<>'CANCELLED'`,
      )
      .bind(sid)
      .first<{ workspace_id: string; plan: SaasPlanTier; current_period_end: string | null }>();
    if (!target || (meta?.workspace_id && target.workspace_id !== meta.workspace_id))
      return review();
    const ws = target.workspace_id;
    const writes = [
      db
        .prepare(
          `UPDATE workspace_subscriptions SET provider_event_at=?1,updated_at=?2
        WHERE workspace_id=?3 AND provider='dodo' AND external_subscription_id=?4 AND status<>'CANCELLED'
          AND (provider_event_at IS NULL OR provider_event_at<=?1)`,
        )
        .bind(at, now, ws, sid),
      guard(db, "changes() = 1"),
    ];
    const next = data.next_billing_date;
    if (next && !Number.isFinite(Date.parse(next))) return review();
    if (type === "subscription.renewed") {
      if (
        plan !== target.plan ||
        !next ||
        Date.parse(next) <= Date.parse(target.current_period_end ?? now)
      )
        return review();
      writes.push(
        db
          .prepare(
            `UPDATE workspace_subscriptions SET status='ACTIVE', current_period_end=?1,
        grace_until=NULL, last_invoice_id=NULL WHERE workspace_id=?2 AND julianday(current_period_end)<julianday(?1)`,
          )
          .bind(next, ws),
        guard(db, "changes() = 1"),
      );
      await commit(writes);
      await notifyWorkspaceOwnerBilling(env, ws, "renewed", plan, { periodEnd: next });
      return { handled: true, plan };
    }
    if (type === "subscription.updated" || type === "subscription.plan_changed") {
      if (
        next &&
        target.plan === plan &&
        target.current_period_end &&
        Date.parse(next) < Date.parse(target.current_period_end)
      )
        return review();
      if (!plan || (next && Date.parse(next) <= Date.now())) return review();
      const ent = SAAS_PLAN_CATALOG[plan];
      if (target.plan !== plan)
        writes.push(
          guard(
            db,
            `EXISTS (SELECT 1 FROM billing_checkout_intents
        WHERE workspace_id=? AND plan=? AND expires_at>?)`,
            ws,
            plan,
            now,
          ),
        );
      writes.push(
        db
          .prepare(
            `UPDATE workspace_subscriptions SET plan=?2, seats_limit=?3,domains_limit=?4,
          aliases_limit=?5,sends_per_day_limit=?6,ai_requests_per_day=?7,
          cancel_at_period_end=COALESCE(?8,cancel_at_period_end), current_period_end=COALESCE(?9,current_period_end),
          plan_version=CASE WHEN plan=?2 THEN plan_version ELSE (SELECT plan_version FROM billing_checkout_intents WHERE workspace_id=?1) END,
          last_invoice_id=CASE WHEN plan=?2 THEN last_invoice_id END WHERE workspace_id=?1`,
          )
          .bind(
            ws,
            plan,
            ent.seatsLimit,
            ent.domainsLimit,
            ent.aliasesLimit,
            ent.sendsPerDayLimit,
            ent.aiRequestsPerDay,
            typeof data.cancel_at_next_billing_date === "boolean"
              ? Number(data.cancel_at_next_billing_date)
              : null,
            next ?? null,
          ),
        db.prepare("UPDATE workspaces SET plan=?,updated_at=? WHERE id=?").bind(plan, now, ws),
        db
          .prepare("DELETE FROM billing_checkout_intents WHERE workspace_id=? AND plan=?")
          .bind(ws, plan),
      );
      await commit(writes);
      return { handled: true, plan };
    }
    if (type === "subscription.cancelled" || type === "subscription.expired") {
      await commit([...writes, ...buildDowngradeToFreeStatements(db, ws, now)]);
      await notifyWorkspaceOwnerBilling(env, ws, "cancelled", target.plan);
      return { handled: true, plan: "FREE" };
    }
    if (["subscription.on_hold", "subscription.failed", "subscription.paused"].includes(type)) {
      writes.push(
        db
          .prepare(
            `UPDATE workspace_subscriptions SET status='PAST_DUE',grace_until=COALESCE(grace_until,?)
        WHERE workspace_id=?`,
          )
          .bind(new Date(eventTime + PAST_DUE_GRACE_MS).toISOString(), ws),
      );
      await commit(writes);
      await notifyWorkspaceOwnerBilling(env, ws, "payment_failed", target.plan);
      return { handled: true };
    }
    return review();
  } catch (err) {
    if (guardFailed(err)) return review();
    throw err;
  }
}

/** Verify & apply incoming Dodo Payments or SePay VietQR webhooks atomically & idempotently. */
export async function processBillingWebhook(
  env: Env,
  provider: BillingProvider,
  headers: Headers,
  rawBody: string,
): Promise<{ handled: boolean; invoiceId?: string; plan?: SaasPlanTier }> {
  if (provider === "dodo") {
    const secret = env.DODO_PAYMENTS_WEBHOOK_SECRET?.trim();
    if (!secret) throw unauthorized("Dodo webhook secret is not configured.");
    const webhookId = headers.get("webhook-id")?.trim() ?? "";
    const webhookTs = headers.get("webhook-timestamp")?.trim() ?? "";
    const sigHeader = headers.get("webhook-signature")?.trim() ?? "";
    const tsSec = Number(webhookTs);
    if (
      !webhookId ||
      !webhookTs ||
      !sigHeader ||
      !Number.isFinite(tsSec) ||
      Math.abs(Date.now() / 1000 - tsSec) > WEBHOOK_TOLERANCE_SEC
    ) {
      throw unauthorized("Missing or expired Dodo Standard Webhooks signature headers.");
    }

    const signedContent = `${webhookId}.${webhookTs}.${rawBody}`;
    const suppliedSigs = sigHeader
      .split(/\s+/)
      .filter((part) => part.startsWith("v1,"))
      .map((part) => part.slice(3));
    if (suppliedSigs.length === 0) {
      throw unauthorized("Missing Dodo v1 webhook signature.");
    }
    const keyBytes = decodeStandardWebhookSecret(secret);
    const expectedB64 = await hmacSha256Base64(keyBytes, signedContent);
    if (!suppliedSigs.some((s) => timingSafeEqualStr(expectedB64, s))) {
      throw unauthorized("Invalid Dodo webhook signature.");
    }

    try {
      if (!JSON.parse(rawBody)?.type) throw new Error();
    } catch {
      throw badRequest("Malformed Dodo webhook JSON.");
    }
    return storeVerifiedEvent(env, provider, webhookId, rawBody);
  }

  // SePay VietQR Webhook (`Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`)
  if (env.ENVIRONMENT === "staging") throw notFound("Provider disabled.");
  const sepaySecret = env.SEPAY_WEBHOOK_SECRET?.trim();
  if (!sepaySecret) throw unauthorized("SePay webhook secret is not configured.");
  const auth = headers.get("authorization")?.trim() ?? "";
  if (!/^(?:Apikey|Bearer)\s+/i.test(auth)) {
    throw unauthorized("Missing Apikey authorization scheme.");
  }
  const supplied = auth.replace(/^(?:Apikey|Bearer)\s+/i, "").trim();
  if (!supplied || !timingSafeEqualStr(sepaySecret, supplied)) {
    throw unauthorized("Invalid SePay webhook authorization.");
  }

  let payload: {
    id?: string | number;
    accountNumber?: string;
    subAccount?: string | null;
    gateway?: string;
    content?: string;
    description?: string;
    transferAmount?: number;
    transferType?: string;
    referenceCode?: string;
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw badRequest("Malformed SePay webhook JSON.");
  }
  if (payload?.transferType !== "in") return { handled: false };

  // Verify destination bank account matches configured SEPAY_BANK_ACCOUNT.
  const expectedAcc = env.SEPAY_BANK_ACCOUNT?.trim().replace(/\s+/g, "");
  if (!expectedAcc) return { handled: false };
  const gotAcc = String(payload.accountNumber ?? "")
    .trim()
    .replace(/\s+/g, "");
  const gotSub = String(payload.subAccount ?? "")
    .trim()
    .replace(/\s+/g, "");
  if (gotAcc !== expectedAcc && gotSub !== expectedAcc) {
    log.warn("billing_sepay_account_mismatch", { gotAccLen: gotAcc.length });
    return { handled: false };
  }

  const id =
    typeof payload.id === "string" || Number.isSafeInteger(payload.id)
      ? String(payload.id).trim()
      : "";
  if (!id) return { handled: false };
  return storeVerifiedEvent(env, provider, id, rawBody);
}

/** Cron sweep: expire stale PENDING invoices and downgrade lapsed subscriptions back to FREE. */
export async function sweepExpiredBilling(
  db: D1Database,
  nowMs = Date.now(),
): Promise<{ expiredInvoices: number; downgradedWorkspaces: number; prunedWebhookEvents: number }> {
  const now = new Date(nowMs).toISOString();
  const invRes = await db
    .prepare(
      `UPDATE billing_invoices
          SET status = 'EXPIRED'
        WHERE status = 'PENDING' AND julianday(expires_at) <= julianday(?1)`,
    )
    .bind(now)
    .run();

  // Both writes select the same subscriptions in one D1 transaction. A renewal cannot
  // interleave between reading the expiry and downgrading the workspace.
  const lapsed = `SELECT workspace_id FROM workspace_subscriptions
    WHERE plan <> 'FREE' AND (
      status = 'CANCELLED'
      OR (status IN ('ACTIVE', 'TRIALING') AND julianday(current_period_end) <= julianday(?1))
      OR (status = 'PAST_DUE' AND (
        julianday(grace_until) <= julianday(?1)
        OR (grace_until IS NULL AND julianday(current_period_end) <= julianday(?2))
      ))
    ) ORDER BY workspace_id LIMIT 100`;
  const cutoff = new Date(nowMs - PAST_DUE_GRACE_MS).toISOString();
  const free = SAAS_PLAN_CATALOG.FREE;
  const [, downgraded] = await db.batch([
    db
      .prepare(`UPDATE workspaces SET plan = 'FREE', updated_at = ?1 WHERE id IN (${lapsed})`)
      .bind(now, cutoff),
    db
      .prepare(
        `UPDATE workspace_subscriptions
       SET plan = 'FREE', plan_version = NULL, status = 'CANCELLED', cancel_at_period_end = 0, grace_until = NULL,
           seats_limit = ?3, domains_limit = ?4, aliases_limit = ?5, sends_per_day_limit = ?6,
           ai_requests_per_day = ?7, updated_at = ?1
       WHERE workspace_id IN (${lapsed})`,
      )
      .bind(
        now,
        cutoff,
        free.seatsLimit,
        free.domainsLimit,
        free.aliasesLimit,
        free.sendsPerDayLimit,
        free.aiRequestsPerDay,
      ),
  ]);

  const webhookCutoff = new Date(nowMs - 30 * 24 * 60 * 60_000).toISOString();
  await db.batch([
    db.prepare("DELETE FROM domain_reservations WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM billing_checkout_intents WHERE expires_at <= ?").bind(now),
    db
      .prepare("DELETE FROM billing_inbox WHERE state='DONE' AND received_at < ?")
      .bind(webhookCutoff),
    db
      .prepare("DELETE FROM byoc_sends WHERE state='REJECTED' AND updated_at < ?")
      .bind(webhookCutoff),
  ]);
  const pruned = await db
    .prepare(`DELETE FROM billing_webhook_events WHERE received_at < ?1`)
    .bind(webhookCutoff)
    .run();

  return {
    expiredInvoices: Number(invRes.meta.changes ?? 0),
    downgradedWorkspaces: Number(downgraded!.meta.changes ?? 0),
    prunedWebhookEvents: Number(pruned.meta.changes ?? 0),
  };
}
