import {
  PaidPlanTierSchema,
  SAAS_PLAN_CATALOG,
  type BillingCheckoutInput,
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
import { timingSafeEqualBytes } from "./crypto";
import { getEffectiveWorkspaceEntitlements, getWorkspaceUsageSnapshot } from "./entitlements";

const WEBHOOK_TOLERANCE_SEC = 300;
const INVOICE_TTL_MS = 24 * 60 * 60_000;
const CHECKOUT_DEDUP_WINDOW_MS = 10 * 60_000;
const PAST_DUE_GRACE_MS = 3 * 24 * 60 * 60_000;

interface InvoiceRow {
  id: string;
  workspace_id: string;
  provider: StoredBillingProvider;
  provider_ref: string | null;
  provider_payment_id: string | null;
  plan: SaasPlanTier;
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
    amountCents: Number(r.amount_cents),
    currency: r.currency,
    status: r.status,
    paymentCode: r.payment_code,
    checkoutUrl: r.checkout_url,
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

function isDodoTestMode(env: Env): boolean {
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
    env.DODO_PAYMENTS_API_KEY?.trim() && env.DODO_PAYMENTS_WEBHOOK_SECRET?.trim(),
  );
  const sepay = Boolean(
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
  if (configured.length === 0 && parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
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
  let periodEnd = opts.periodEndIso && Number.isFinite(Date.parse(opts.periodEndIso))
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
    .prepare(`SELECT plan, current_period_end FROM workspace_subscriptions WHERE workspace_id = ?1 LIMIT 1`)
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
            SET plan = 'FREE',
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

export async function getWorkspaceBillingSummary(
  env: Env,
  workspaceId: string,
  actor?: Actor | null,
): Promise<WorkspaceBillingSummary> {
  const [eff, usage, invRes] = await Promise.all([
    getEffectiveWorkspaceEntitlements(env, workspaceId, actor),
    getWorkspaceUsageSnapshot(env.DB, workspaceId),
    env.DB.prepare(
      `SELECT * FROM billing_invoices WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT 30`,
    )
      .bind(workspaceId)
      .all<InvoiceRow>(),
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
    invoices: (invRes.results ?? []).map((r) => toInvoice(r)),
  };
}

export async function createBillingCheckout(
  env: Env,
  workspaceId: string,
  actorEmail: string,
  input: BillingCheckoutInput,
  opts: { requestUrl?: string; displayName?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<BillingInvoice> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const planSpec = SAAS_PLAN_CATALOG[input.plan];
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + INVOICE_TTL_MS).toISOString();
  const origin = resolveCheckoutReturnOrigin(env, input.returnUrl, opts.requestUrl);
  const readiness = billingProvidersReadiness(env);

  // Deduplicate rapid identical PENDING checkouts (e.g. double-clicks or blocked-popup retries).
  const dedupFloor = new Date(nowMs - CHECKOUT_DEDUP_WINDOW_MS).toISOString();
  const recentPending = await env.DB.prepare(
    `SELECT * FROM billing_invoices
      WHERE workspace_id = ?1 AND plan = ?2 AND provider = ?3 AND status = 'PENDING'
        AND created_at >= ?4 AND (expires_at IS NULL OR expires_at > ?5)
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(workspaceId, input.plan, input.provider, dedupFloor, now)
    .first<InvoiceRow>();
  if (recentPending) {
    return toInvoice(recentPending, input.provider === "dodo" ? "redirect" : "qr");
  }

  if (input.provider === "dodo") {
    const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
    if (!dodoKey || !readiness.dodo) {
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
        throw new AppError(502, "DODO_UNAVAILABLE", "Could not reach Dodo Payments to update your plan.");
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
        log.error("billing_dodo_change_plan_failed", {
          workspaceId,
          status: changeRes.status,
          code: changeJson?.code ?? null,
        });
        throw new AppError(
          502,
          "DODO_CHANGE_PLAN_FAILED",
          changeJson?.message ?? changeJson?.error?.message ?? `Dodo plan change failed (HTTP ${changeRes.status})`,
        );
      }
      const invoiceId = newId();
      const payLink = changeJson?.payment_link ?? changeJson?.checkout_url ?? null;
      if (payLink) {
        await env.DB.prepare(
          `INSERT INTO billing_invoices (
             id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
             payment_code, checkout_url, qr_url, expires_at, created_at
           ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, 'USD', 'PENDING', NULL, ?6, NULL, ?7, ?8)`,
        )
          .bind(
            invoiceId,
            workspaceId,
            changeJson?.payment_id ?? `chg_${invoiceId}`,
            input.plan,
            amountCents,
            payLink,
            expiresAt,
            now,
          )
          .run();
        return {
          id: invoiceId,
          workspaceId,
          provider: "dodo",
          providerRef: changeJson?.payment_id ?? `chg_${invoiceId}`,
          plan: input.plan,
          amountCents,
          currency: "USD",
          status: "PENDING",
          paymentCode: null,
          checkoutUrl: payLink,
          qrUrl: null,
          expiresAt,
          paidAt: null,
          createdAt: now,
          mode: "redirect",
        };
      }
      // Changed inline using existing payment method.
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO billing_invoices (
             id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
             payment_code, checkout_url, qr_url, expires_at, paid_at, created_at
           ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, 'USD', 'PAID', NULL, NULL, NULL, NULL, ?6, ?6)`,
        ).bind(
          invoiceId,
          workspaceId,
          changeJson?.payment_id ?? `chg_${invoiceId}`,
          input.plan,
          amountCents,
          now,
        ),
        ...buildActivatePlanStatements(env.DB, workspaceId, input.plan, "dodo", {
          externalCustomerId: eff.externalCustomerId,
          externalSubscriptionId: eff.externalSubscriptionId,
          periodEndIso: changeJson?.next_billing_date ?? eff.currentPeriodEnd,
          now,
        }),
      ]);
      return {
        id: invoiceId,
        workspaceId,
        provider: "dodo",
        providerRef: changeJson?.payment_id ?? `chg_${invoiceId}`,
        plan: input.plan,
        amountCents,
        currency: "USD",
        status: "PAID",
        paymentCode: null,
        checkoutUrl: null,
        qrUrl: null,
        expiresAt: null,
        paidAt: now,
        createdAt: now,
        mode: "changed",
      };
    }

    const invoiceId = newId();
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
      throw new AppError(502, "DODO_UNAVAILABLE", "Could not connect to Dodo Payments. Please retry shortly.");
    }

    const json = (await res.json().catch(() => null)) as {
      session_id?: string;
      checkout_url?: string;
      code?: string;
      message?: string;
      error?: { message?: string };
    } | null;

    if (!res.ok || !json?.checkout_url) {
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

    const providerRef = json.session_id ?? `cks_${invoiceId}`;
    // payment_code is strictly NULL for Dodo invoices (only SePay VND invoices receive MV... codes).
    await env.DB.prepare(
      `INSERT INTO billing_invoices (
         id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
         payment_code, checkout_url, qr_url, expires_at, created_at
       ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, 'USD', 'PENDING', NULL, ?6, NULL, ?7, ?8)`,
    )
      .bind(invoiceId, workspaceId, providerRef, input.plan, amountCents, json.checkout_url, expiresAt, now)
      .run();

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
  if (!bankCode || !bankAcc || !readiness.sepay) {
    throw new AppError(
      503,
      "SEPAY_NOT_CONFIGURED",
      "SePay VietQR is not fully configured (requires SEPAY_BANK_CODE, SEPAY_BANK_ACCOUNT, and SEPAY_WEBHOOK_SECRET).",
    );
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
      await env.DB.prepare(
        `INSERT INTO billing_invoices (
           id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
           payment_code, checkout_url, qr_url, expires_at, created_at
         ) VALUES (?1, ?2, 'sepay', ?3, ?4, ?5, 'VND', 'PENDING', ?3, NULL, ?6, ?7, ?8)`,
      )
        .bind(invoiceId, workspaceId, paymentCode, input.plan, amountVnd, qrUrl, expiresAt, now)
        .run();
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
    res = await fetchImpl(
      `${dodoBaseUrl(env)}/checkouts/${encodeURIComponent(row.provider_ref)}`,
      {
        headers: { Authorization: `Bearer ${dodoKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      },
    );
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
  const now = nowIso();
  if (st === "succeeded" || st === "paid") {
    const existingSub = await env.DB.prepare(
      `SELECT plan, current_period_end FROM workspace_subscriptions WHERE workspace_id = ?1 LIMIT 1`,
    )
      .bind(workspaceId)
      .first<{ plan: SaasPlanTier; current_period_end: string | null }>()
      .catch(() => null);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE billing_invoices
            SET status = 'PAID',
                provider_payment_id = COALESCE(?2, provider_payment_id),
                paid_at = COALESCE(paid_at, ?3)
          WHERE id = ?1 AND status = 'PENDING'`,
      ).bind(row.id, session?.payment_id ?? null, now),
      ...buildActivatePlanStatements(env.DB, workspaceId, row.plan, "dodo", {
        externalCustomerId: session?.customer?.customer_id ?? null,
        externalSubscriptionId: session?.subscription_id ?? null,
        periodEndIso: session?.next_billing_date ?? null,
        existingPlan: existingSub?.plan ?? null,
        existingPeriodEnd: existingSub?.current_period_end ?? null,
        now,
      }),
    ]);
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

  if (row && (!sessionWorkspaceId || row.workspace_id === sessionWorkspaceId)) {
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
    throw new AppError(502, "DODO_PORTAL_FAILED", json?.message ?? `Could not open billing portal (HTTP ${res.status})`);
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
    throw new AppError(502, "DODO_CANCEL_FAILED", json?.message ?? `Cancel request failed (HTTP ${res.status})`);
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

async function claimWebhookEvent(
  db: D1Database,
  provider: string,
  eventId: string,
  eventType: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT OR IGNORE INTO billing_webhook_events (provider, event_id, event_type, received_at)
       VALUES (?1, ?2, ?3, ?4)
       RETURNING event_id`,
    )
    .bind(provider, eventId.slice(0, 200), eventType.slice(0, 120), nowIso())
    .first<{ event_id: string }>();
  return Boolean(row?.event_id);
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

    let event: {
      type?: string;
      data?: {
        subscription_id?: string;
        payment_id?: string;
        product_id?: string;
        product_cart?: Array<{ product_id?: string; quantity?: number }>;
        total_amount?: number;
        currency?: string;
        next_billing_date?: string;
        cancel_at_next_billing_date?: boolean;
        customer?: { customer_id?: string; email?: string };
        metadata?: { invoice_id?: string; workspace_id?: string; plan?: string };
      };
    };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw badRequest("Malformed Dodo webhook JSON.");
    }

    const eventType = event.type ?? "unknown";
    const claimed = await claimWebhookEvent(env.DB, "dodo", webhookId, eventType);
    if (!claimed) {
      return { handled: false };
    }

    const data = event.data;
    const meta = data?.metadata;
    const pMap = dodoProductMap(env);
    const productToPlan: Record<string, PaidPlanTier> = {};
    for (const [tier, pid] of Object.entries(pMap)) {
      if (pid) productToPlan[pid] = tier as PaidPlanTier;
    }

    // Authoritative product_id (top-level or product_cart[0]) beats stale metadata.plan.
    const rawProductId = data?.product_id ?? data?.product_cart?.[0]?.product_id ?? "";
    const parsedMetaPlan = PaidPlanTierSchema.safeParse(meta?.plan);
    const plan: PaidPlanTier | undefined =
      (rawProductId ? productToPlan[rawProductId] : undefined) ??
      (parsedMetaPlan.success ? parsedMetaPlan.data : undefined);

    let workspaceId = meta?.workspace_id?.trim() || "";
    if (!workspaceId && data?.subscription_id) {
      const existingSub = await env.DB.prepare(
        `SELECT workspace_id FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1`,
      )
        .bind(data.subscription_id)
        .first<{ workspace_id: string }>();
      workspaceId = existingSub?.workspace_id ?? "";
    }
    if (!workspaceId && data?.payment_id) {
      const byPay = await env.DB.prepare(
        `SELECT workspace_id FROM billing_invoices WHERE provider = 'dodo' AND (provider_payment_id = ?1 OR provider_ref = ?1) LIMIT 1`,
      )
        .bind(data.payment_id)
        .first<{ workspace_id: string }>();
      workspaceId = byPay?.workspace_id ?? "";
    }

    const now = nowIso();

    if (
      eventType === "subscription.active" ||
      eventType === "subscription.renewed" ||
      eventType === "payment.succeeded"
    ) {
      if (!workspaceId || !plan) return { handled: false };
      const expectedCents = SAAS_PLAN_CATALOG[plan].priceUsdMonthly * 100;
      const reportedAmount =
        typeof data?.total_amount === "number" && Number.isFinite(data.total_amount)
          ? data.total_amount
          : null;
      const reportedCurrency = data?.currency?.trim().toUpperCase() || "USD";
      if (
        eventType === "payment.succeeded" &&
        reportedAmount !== null &&
        reportedCurrency === "USD" &&
        reportedAmount < expectedCents
      ) {
        log.warn("billing_dodo_underpaid", { workspaceId, plan, reportedAmount, expectedCents });
        return { handled: false };
      }

      const existingSub = await env.DB.prepare(
        `SELECT plan, current_period_end FROM workspace_subscriptions WHERE workspace_id = ?1 LIMIT 1`,
      )
        .bind(workspaceId)
        .first<{ plan: SaasPlanTier; current_period_end: string | null }>()
        .catch(() => null);

      const activateStmts = buildActivatePlanStatements(env.DB, workspaceId, plan, "dodo", {
        externalCustomerId: data?.customer?.customer_id ?? null,
        externalSubscriptionId: data?.subscription_id ?? null,
        periodEndIso: data?.next_billing_date ?? null,
        existingPlan: existingSub?.plan ?? null,
        existingPeriodEnd: existingSub?.current_period_end ?? null,
        now,
      });

      const metaInvoiceId = meta?.invoice_id?.trim() || "";
      let invoiceId = metaInvoiceId;

      if (metaInvoiceId && eventType !== "subscription.renewed") {
        const existingInv = await env.DB.prepare(
          `SELECT id, status FROM billing_invoices WHERE id = ?1 AND workspace_id = ?2 LIMIT 1`,
        )
          .bind(metaInvoiceId, workspaceId)
          .first<{ id: string; status: string }>();
        if (existingInv?.status === "PENDING") {
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE billing_invoices
                  SET status = 'PAID',
                      plan = ?3,
                      provider_payment_id = COALESCE(?4, provider_payment_id),
                      paid_at = ?5
                WHERE id = ?1 AND workspace_id = ?2 AND status = 'PENDING'`,
            ).bind(metaInvoiceId, workspaceId, plan, data?.payment_id ?? null, now),
            ...activateStmts,
          ]);
          await notifyWorkspaceOwnerBilling(env, workspaceId, "receipt", plan, {
            amountLabel: `$${( (reportedAmount ?? expectedCents) / 100 ).toFixed(2)} ${reportedCurrency}`,
          });
          log.info("billing_dodo_activated", { workspaceId, invoiceId, plan, type: eventType });
          return { handled: true, invoiceId, plan };
        }
        if (existingInv?.status === "PAID") {
          // Out-of-order `subscription.active` after `payment.succeeded`: still backfill subscription/customer IDs!
          if (data?.subscription_id || data?.customer?.customer_id || data?.next_billing_date) {
            await env.DB.prepare(
              `UPDATE workspace_subscriptions
                  SET external_customer_id = COALESCE(?2, external_customer_id),
                      external_subscription_id = COALESCE(?3, external_subscription_id),
                      current_period_end = COALESCE(?4, current_period_end),
                      updated_at = ?5
                WHERE workspace_id = ?1 AND provider = 'dodo'`,
            )
              .bind(
                workspaceId,
                data?.customer?.customer_id ?? null,
                data?.subscription_id ?? null,
                data?.next_billing_date ?? null,
                now,
              )
              .run();
            return { handled: true, invoiceId, plan };
          }
          return { handled: false };
        }
      }

      // Renewal or direct subscription/payment event: use payment_id as provider_ref when available.
      const dedupRef = data?.payment_id?.trim() || webhookId;
      invoiceId = newId();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO billing_invoices (
             id, workspace_id, provider, provider_ref, provider_payment_id, plan, amount_cents,
             currency, status, payment_code, checkout_url, qr_url, expires_at, paid_at, created_at
           ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, ?6, ?7, 'PAID', NULL, NULL, NULL, NULL, ?8, ?8)
           ON CONFLICT(provider, provider_ref) WHERE provider_ref IS NOT NULL DO NOTHING`,
        ).bind(
          invoiceId,
          workspaceId,
          dedupRef,
          data?.payment_id ?? null,
          plan,
          reportedAmount ?? expectedCents,
          reportedCurrency,
          now,
        ),
        ...activateStmts,
      ]);
      await notifyWorkspaceOwnerBilling(
        env,
        workspaceId,
        eventType === "subscription.renewed" ? "renewed" : "receipt",
        plan,
        { periodEnd: data?.next_billing_date ?? null },
      );
      log.info("billing_dodo_activated", { workspaceId, invoiceId, plan, type: eventType });
      return { handled: true, invoiceId, plan };
    }

    if (eventType === "subscription.plan_changed" || eventType === "subscription.updated") {
      if (!data?.subscription_id) return { handled: false };
      const target = await env.DB.prepare(
        `SELECT workspace_id, plan FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1`,
      )
        .bind(data.subscription_id)
        .first<{ workspace_id: string; plan: SaasPlanTier }>();
      if (!target) return { handled: false };
      const nextPlan = plan ?? target.plan;
      const ent = SAAS_PLAN_CATALOG[nextPlan];
      const cancelFlag =
        typeof data.cancel_at_next_billing_date === "boolean"
          ? data.cancel_at_next_billing_date
            ? 1
            : 0
          : null;
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE workspace_subscriptions
              SET plan = ?2,
                  seats_limit = ?3,
                  domains_limit = ?4,
                  aliases_limit = ?5,
                  sends_per_day_limit = ?6,
                  ai_requests_per_day = ?7,
                  cancel_at_period_end = COALESCE(?8, cancel_at_period_end),
                  current_period_end = COALESCE(?9, current_period_end),
                  updated_at = ?10
            WHERE workspace_id = ?1 AND external_subscription_id = ?11`,
        ).bind(
          target.workspace_id,
          nextPlan,
          ent.seatsLimit,
          ent.domainsLimit,
          ent.aliasesLimit,
          ent.sendsPerDayLimit,
          ent.aiRequestsPerDay,
          cancelFlag,
          data.next_billing_date ?? null,
          now,
          data.subscription_id,
        ),
        env.DB.prepare(`UPDATE workspaces SET plan = ?2, updated_at = ?3 WHERE id = ?1`).bind(
          target.workspace_id,
          nextPlan,
          now,
        ),
      ]);
      return { handled: true, plan: nextPlan };
    }

    if (eventType === "subscription.cancelled" || eventType === "subscription.expired") {
      if (!data?.subscription_id) return { handled: false };
      const target = await env.DB.prepare(
        `SELECT workspace_id, plan FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1`,
      )
        .bind(data.subscription_id)
        .first<{ workspace_id: string; plan: SaasPlanTier }>();
      if (!target) return { handled: false };
      await env.DB.batch(buildDowngradeToFreeStatements(env.DB, target.workspace_id, now));
      await notifyWorkspaceOwnerBilling(env, target.workspace_id, "cancelled", target.plan);
      log.info("billing_dodo_cancelled", { workspaceId: target.workspace_id, type: eventType });
      return { handled: true, plan: "FREE" };
    }

    if (
      eventType === "subscription.on_hold" ||
      eventType === "subscription.failed" ||
      eventType === "subscription.paused"
    ) {
      if (!data?.subscription_id) return { handled: false };
      const graceUntil = new Date(Date.now() + PAST_DUE_GRACE_MS).toISOString();
      const target = await env.DB.prepare(
        `SELECT workspace_id, plan FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1`,
      )
        .bind(data.subscription_id)
        .first<{ workspace_id: string; plan: SaasPlanTier }>();
      if (!target) return { handled: false };
      await env.DB.prepare(
        `UPDATE workspace_subscriptions
            SET status = 'PAST_DUE', grace_until = COALESCE(grace_until, ?2), updated_at = ?3
          WHERE workspace_id = ?1 AND external_subscription_id = ?4`,
      )
        .bind(target.workspace_id, graceUntil, now, data.subscription_id)
        .run();
      await notifyWorkspaceOwnerBilling(env, target.workspace_id, "payment_failed", target.plan);
      return { handled: true };
    }

    if (eventType === "payment.failed") {
      const invId = meta?.invoice_id?.trim() || "";
      if (invId) {
        const res = await env.DB.prepare(
          `UPDATE billing_invoices SET status = 'FAILED' WHERE id = ?1 AND provider = 'dodo' AND status = 'PENDING'`,
        )
          .bind(invId)
          .run();
        if (workspaceId) {
          await notifyWorkspaceOwnerBilling(env, workspaceId, "payment_failed", plan ?? "PRO");
        }
        return { handled: Number(res.meta.changes ?? 0) > 0, invoiceId: invId };
      }
      return { handled: false };
    }

    if (eventType === "refund.succeeded" || eventType === "dispute.lost") {
      if (data?.payment_id || meta?.invoice_id) {
        await env.DB.prepare(
          `UPDATE billing_invoices SET status = 'REFUNDED'
            WHERE provider = 'dodo' AND (id = ?1 OR provider_payment_id = ?2 OR provider_ref = ?2)`,
        )
          .bind(meta?.invoice_id ?? "", data?.payment_id ?? "")
          .run();
      }
      if (workspaceId) {
        await env.DB.batch(buildDowngradeToFreeStatements(env.DB, workspaceId, now));
        return { handled: true, plan: "FREE" };
      }
      return { handled: true };
    }

    if (eventType === "dispute.opened") {
      log.warn("billing_dodo_dispute_opened", { workspaceId: workspaceId || null, paymentId: data?.payment_id ?? null });
      return { handled: true };
    }

    return { handled: false };
  }

  // SePay VietQR Webhook (`Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`)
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
  if (payload.transferType !== "in") return { handled: false };

  // Verify destination bank account matches configured SEPAY_BANK_ACCOUNT.
  const expectedAcc = env.SEPAY_BANK_ACCOUNT?.trim().replace(/\s+/g, "");
  if (expectedAcc) {
    const gotAcc = (payload.accountNumber ?? "").trim().replace(/\s+/g, "");
    const gotSub = (payload.subAccount ?? "").trim().replace(/\s+/g, "");
    if (gotAcc !== expectedAcc && gotSub !== expectedAcc) {
      log.warn("billing_sepay_account_mismatch", { gotAccLen: gotAcc.length });
      return { handled: false };
    }
  }

  if (payload.id !== undefined && payload.id !== null && String(payload.id).trim() !== "") {
    const claimed = await claimWebhookEvent(env.DB, "sepay", String(payload.id), "transfer.in");
    if (!claimed) return { handled: false };
  }

  const haystack = `${payload.content ?? ""} ${payload.description ?? ""}`.toUpperCase();
  const match = /\b(MV[A-Z0-9]{10})\b/.exec(haystack);
  if (!match) return { handled: false };
  const code = match[1]!;
  const now = nowIso();

  // Strictly scope to SePay VND unexpired PENDING invoices (defeats cross-provider 252x bypass).
  const inv = await env.DB.prepare(
    `SELECT * FROM billing_invoices
      WHERE payment_code = ?1
        AND provider = 'sepay'
        AND currency = 'VND'
        AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > ?2)
      LIMIT 1`,
  )
    .bind(code, now)
    .first<InvoiceRow>();
  if (!inv) return { handled: false };

  const paidAmount = Number(payload.transferAmount);
  if (!Number.isFinite(paidAmount) || paidAmount < Number(inv.amount_cents)) {
    log.warn("billing_sepay_underpaid", { code, paidAmount, expected: inv.amount_cents });
    return { handled: false };
  }

  const refCode = payload.referenceCode?.trim() || null;
  const existingSub = await env.DB.prepare(
    `SELECT plan, current_period_end FROM workspace_subscriptions WHERE workspace_id = ?1 LIMIT 1`,
  )
    .bind(inv.workspace_id)
    .first<{ plan: SaasPlanTier; current_period_end: string | null }>()
    .catch(() => null);

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE billing_invoices
          SET status = 'PAID',
              provider_payment_id = COALESCE(?2, provider_payment_id),
              paid_at = ?3
        WHERE id = ?1 AND provider = 'sepay' AND currency = 'VND' AND status = 'PENDING'`,
    ).bind(inv.id, refCode, now),
    ...buildActivatePlanStatements(env.DB, inv.workspace_id, inv.plan, "sepay", {
      externalCustomerId: null,
      externalSubscriptionId: null,
      existingPlan: existingSub?.plan ?? null,
      existingPeriodEnd: existingSub?.current_period_end ?? null,
      now,
    }),
  ]);

  await notifyWorkspaceOwnerBilling(env, inv.workspace_id, "receipt", inv.plan, {
    amountLabel: `${paidAmount.toLocaleString("en-US")} VND`,
  });
  log.info("billing_sepay_activated", { workspaceId: inv.workspace_id, invoiceId: inv.id, plan: inv.plan });
  return { handled: true, invoiceId: inv.id, plan: inv.plan };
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
        WHERE status = 'PENDING' AND expires_at IS NOT NULL AND expires_at <= ?1`,
    )
    .bind(now)
    .run();

  const { results: lapsed } = await db
    .prepare(
      `SELECT workspace_id FROM workspace_subscriptions
        WHERE plan <> 'FREE'
          AND (
            status = 'CANCELLED'
            OR (status IN ('ACTIVE', 'TRIALING') AND current_period_end IS NOT NULL AND current_period_end <= ?1)
            OR (status = 'PAST_DUE' AND COALESCE(grace_until, current_period_end) IS NOT NULL AND COALESCE(grace_until, current_period_end) <= ?1)
          )
        LIMIT 100`,
    )
    .bind(now)
    .all<{ workspace_id: string }>();

  const stmts: D1PreparedStatement[] = [];
  for (const row of lapsed ?? []) {
    stmts.push(...buildDowngradeToFreeStatements(db, row.workspace_id, now));
  }
  if (stmts.length > 0) {
    await db.batch(stmts);
  }

  const webhookCutoff = new Date(nowMs - 30 * 24 * 60 * 60_000).toISOString();
  const pruned = await db
    .prepare(`DELETE FROM billing_webhook_events WHERE received_at < ?1`)
    .bind(webhookCutoff)
    .run();

  return {
    expiredInvoices: Number(invRes.meta.changes ?? 0),
    downgradedWorkspaces: (lapsed ?? []).length,
    prunedWebhookEvents: Number(pruned.meta.changes ?? 0),
  };
}
