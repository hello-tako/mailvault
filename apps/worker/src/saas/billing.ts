import {
  SAAS_PLAN_CATALOG,
  SaasPlanTierSchema,
  type BillingCheckoutInput,
  type BillingInvoice,
  type BillingProvider,
  type SaasPlanTier,
  type WorkspaceBillingSummary,
} from "@mailvault/shared";
import type { Env } from "../env";
import { appOrigin } from "../env";
import { AppError, badRequest, unauthorized } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso } from "../lib/util";

interface SubscriptionRow {
  workspace_id: string;
  plan: SaasPlanTier;
  provider: "manual" | BillingProvider;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
  current_period_end: string | null;
}

interface InvoiceRow {
  id: string;
  workspace_id: string;
  provider: BillingProvider;
  provider_ref: string | null;
  plan: SaasPlanTier;
  amount_cents: number;
  currency: string;
  status: "PENDING" | "PAID" | "FAILED" | "REFUNDED";
  payment_code: string | null;
  checkout_url: string | null;
  qr_url: string | null;
  paid_at: string | null;
  created_at: string;
}

function toInvoice(r: InvoiceRow): BillingInvoice {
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
    paidAt: r.paid_at,
    createdAt: r.created_at,
  };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const bytes = await hmacSha256Bytes(new TextEncoder().encode(secret), message);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Base64(keyBytes: Uint8Array, message: string): Promise<string> {
  const bytes = await hmacSha256Bytes(keyBytes, message);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function decodeStandardWebhookSecret(secret: string): Uint8Array[] {
  const candidates: Uint8Array[] = [new TextEncoder().encode(secret)];
  const stripped = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  try {
    const bin = atob(stripped);
    const decoded = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) decoded[i] = bin.charCodeAt(i);
    candidates.unshift(decoded);
  } catch {
    /* not base64, raw UTF-8 secret remains available */
  }
  return candidates;
}

const WEBHOOK_TOLERANCE_SEC = 300;

function resolveCheckoutReturnOrigin(env: Env, supplied?: string): string {
  const configured = appOrigin(env)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      try {
        return new URL(item).origin;
      } catch {
        return null;
      }
    })
    .filter((o): o is string => Boolean(o));

  const fallback = configured[0] ?? "https://mailvault.app";
  if (!supplied) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(supplied);
  } catch {
    throw badRequest("Invalid billing returnUrl.");
  }
  if (configured.length > 0 && !configured.includes(parsed.origin)) {
    throw badRequest("Billing returnUrl must match an allowed application origin.");
  }
  if (configured.length === 0 && parsed.protocol !== "https:") {
    throw badRequest("Billing returnUrl must use HTTPS.");
  }
  return parsed.origin;
}

export async function getWorkspaceBillingSummary(
  env: Env,
  workspaceId: string,
): Promise<WorkspaceBillingSummary> {
  const [sub, invRes] = await Promise.all([
    env.DB.prepare(
      `SELECT workspace_id, plan, provider, status, current_period_end
         FROM workspace_subscriptions WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .first<SubscriptionRow>(),
    env.DB.prepare(
      `SELECT * FROM billing_invoices WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT 20`,
    )
      .bind(workspaceId)
      .all<InvoiceRow>(),
  ]);

  const plan: SaasPlanTier = sub?.plan ?? "FREE";
  return {
    plan,
    provider: sub?.provider ?? "manual",
    status: sub?.status ?? "ACTIVE",
    currentPeriodEnd: sub?.current_period_end ?? null,
    entitlements: SAAS_PLAN_CATALOG[plan],
    providersConfigured: {
      dodo: Boolean(env.DODO_PAYMENTS_API_KEY?.trim()),
      stripe: Boolean(env.STRIPE_SECRET_KEY),
      polar: Boolean(env.POLAR_API_KEY),
      sepay: Boolean(env.SEPAY_BANK_CODE && env.SEPAY_BANK_ACCOUNT),
    },
    invoices: (invRes.results ?? []).map(toInvoice),
  };
}

export async function activateWorkspacePlan(
  db: D1Database,
  workspaceId: string,
  plan: SaasPlanTier,
  provider: "manual" | BillingProvider,
  opts: {
    externalCustomerId?: string | null;
    externalSubscriptionId?: string | null;
    durationDays?: number;
  } = {},
): Promise<void> {
  const ent = SAAS_PLAN_CATALOG[plan];
  const now = nowIso();
  const periodEnd = new Date(Date.now() + (opts.durationDays ?? 30) * 86_400_000).toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO workspace_subscriptions (
           workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
           current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at
         ) VALUES (?1, ?2, ?3, 'ACTIVE', ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(workspace_id) DO UPDATE SET
           plan = excluded.plan,
           provider = excluded.provider,
           status = 'ACTIVE',
           external_customer_id = COALESCE(excluded.external_customer_id, workspace_subscriptions.external_customer_id),
           external_subscription_id = COALESCE(excluded.external_subscription_id, workspace_subscriptions.external_subscription_id),
           current_period_end = excluded.current_period_end,
           seats_limit = excluded.seats_limit,
           domains_limit = excluded.domains_limit,
           sends_per_day_limit = excluded.sends_per_day_limit,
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
        ent.sendsPerDayLimit,
        now,
      ),
    db
      .prepare(`UPDATE workspaces SET plan = ?2, updated_at = ?3 WHERE id = ?1`)
      .bind(workspaceId, plan, now),
  ]);
}

export async function createBillingCheckout(
  env: Env,
  workspaceId: string,
  actorEmail: string,
  input: BillingCheckoutInput,
  fetchImpl: typeof fetch = fetch,
): Promise<BillingInvoice> {
  const planSpec = SAAS_PLAN_CATALOG[input.plan];
  const invoiceId = newId();
  const now = nowIso();
  const paymentCode = `MV${invoiceId.replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  const origin = resolveCheckoutReturnOrigin(env, input.returnUrl);

  if (input.provider === "dodo") {
    const dodoKey = env.DODO_PAYMENTS_API_KEY?.trim();
    if (!dodoKey) {
      throw new AppError(503, "DODO_NOT_CONFIGURED", "Dodo Payments API key is not configured.");
    }
    const productMap: Record<"PRO" | "TEAM" | "AGENCY", string> = {
      PRO: env.DODO_PRODUCT_PRO?.trim() || "pdt_0NuDiN8lh7whX9kxPp6uk",
      TEAM: env.DODO_PRODUCT_TEAM?.trim() || "pdt_0NuDiQQV9OYuMltj5uxB6",
      AGENCY: env.DODO_PRODUCT_AGENCY?.trim() || "pdt_0NuDiTKzDQJmHHkzFcrKr",
    };
    const productId = productMap[input.plan];
    const baseUrl =
      (env.DODO_PAYMENTS_ENV ?? "live").trim().toLowerCase() === "test"
        ? "https://test.dodopayments.com"
        : "https://live.dodopayments.com";
    const amountCents = planSpec.priceUsdMonthly * 100;
    const customerName = actorEmail.split("@")[0] || "Customer";

    const res = await fetchImpl(`${baseUrl}/checkouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dodoKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        product_cart: [{ product_id: productId, quantity: 1 }],
        customer: { email: actorEmail, name: customerName },
        return_url: `${origin}/#/cloud?tab=pricing&billing=success&invoice=${invoiceId}`,
        metadata: {
          invoice_id: invoiceId,
          workspace_id: workspaceId,
          plan: input.plan,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const json = (await res.json().catch(() => null)) as {
      session_id?: string;
      checkout_url?: string;
      message?: string;
      error?: { message?: string };
    } | null;

    if (!res.ok || !json?.checkout_url) {
      throw new AppError(
        502,
        "DODO_CHECKOUT_FAILED",
        json?.message ?? json?.error?.message ?? `Dodo checkout failed (HTTP ${res.status})`,
      );
    }

    const providerRef = json.session_id ?? paymentCode;
    await env.DB.prepare(
      `INSERT INTO billing_invoices (
         id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
         payment_code, checkout_url, qr_url, created_at
       ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, 'USD', 'PENDING', ?6, ?7, NULL, ?8)`,
    )
      .bind(invoiceId, workspaceId, providerRef, input.plan, amountCents, paymentCode, json.checkout_url, now)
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
      paymentCode,
      checkoutUrl: json.checkout_url,
      qrUrl: null,
      paidAt: null,
      createdAt: now,
    };
  }

  if (input.provider === "sepay") {
    const bankCode = env.SEPAY_BANK_CODE?.trim() || "MBBank";
    const bankAcc = env.SEPAY_BANK_ACCOUNT?.trim();
    if (!bankAcc) {
      throw new AppError(
        503,
        "SEPAY_NOT_CONFIGURED",
        "SePay VietQR bank account is not configured on this server (set SEPAY_BANK_CODE & SEPAY_BANK_ACCOUNT).",
      );
    }
    const amountVnd = planSpec.priceVndMonthly;
    const qrUrl =
      `https://qr.sepay.vn/img?acc=${encodeURIComponent(bankAcc)}` +
      `&bank=${encodeURIComponent(bankCode)}` +
      `&amount=${amountVnd}` +
      `&des=${encodeURIComponent(paymentCode)}`;

    await env.DB.prepare(
      `INSERT INTO billing_invoices (
         id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
         payment_code, checkout_url, qr_url, created_at
       ) VALUES (?1, ?2, 'sepay', ?3, ?4, ?5, 'VND', 'PENDING', ?3, NULL, ?6, ?7)`,
    )
      .bind(invoiceId, workspaceId, paymentCode, input.plan, amountVnd, qrUrl, now)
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
      paidAt: null,
      createdAt: now,
    };
  }

  if (input.provider === "stripe") {
    const key = env.STRIPE_SECRET_KEY?.trim();
    if (!key) {
      throw new AppError(503, "STRIPE_NOT_CONFIGURED", "Stripe secret key is not configured.");
    }
    const amountCents = planSpec.priceUsdMonthly * 100;
    const form = new URLSearchParams({
      mode: "subscription",
      customer_email: actorEmail,
      success_url: `${origin}/settings?billing=success&invoice=${invoiceId}`,
      cancel_url: `${origin}/settings?billing=cancel`,
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(amountCents),
      "line_items[0][price_data][recurring][interval]": "month",
      "line_items[0][price_data][product_data][name]": `MailVault ${planSpec.name}`,
      "line_items[0][quantity]": "1",
      "metadata[invoice_id]": invoiceId,
      "metadata[workspace_id]": workspaceId,
      "metadata[plan]": input.plan,
    });
    const res = await fetchImpl("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as {
      id?: string;
      url?: string;
      error?: { message?: string };
    } | null;
    if (!res.ok || !json?.id || !json?.url) {
      throw new AppError(
        502,
        "STRIPE_CHECKOUT_FAILED",
        json?.error?.message ?? `Stripe checkout failed (HTTP ${res.status})`,
      );
    }

    await env.DB.prepare(
      `INSERT INTO billing_invoices (
         id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
         payment_code, checkout_url, qr_url, created_at
       ) VALUES (?1, ?2, 'stripe', ?3, ?4, ?5, 'USD', 'PENDING', ?6, ?7, NULL, ?8)`,
    )
      .bind(invoiceId, workspaceId, json.id, input.plan, amountCents, paymentCode, json.url, now)
      .run();

    return {
      id: invoiceId,
      workspaceId,
      provider: "stripe",
      providerRef: json.id,
      plan: input.plan,
      amountCents,
      currency: "USD",
      status: "PENDING",
      paymentCode,
      checkoutUrl: json.url,
      qrUrl: null,
      paidAt: null,
      createdAt: now,
    };
  }

  // Polar.sh checkout
  const polarKey = env.POLAR_API_KEY?.trim();
  if (!polarKey) {
    throw new AppError(503, "POLAR_NOT_CONFIGURED", "Polar API key is not configured.");
  }
  const amountCents = planSpec.priceUsdMonthly * 100;
  const res = await fetchImpl("https://api.polar.sh/v1/checkouts/", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${polarKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      customer_email: actorEmail,
      success_url: `${origin}/settings?billing=success&invoice=${invoiceId}`,
      amount: amountCents,
      metadata: { invoice_id: invoiceId, workspace_id: workspaceId, plan: input.plan },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as {
    id?: string;
    url?: string;
    detail?: string;
  } | null;
  if (!res.ok || !json?.id || !json?.url) {
    throw new AppError(
      502,
      "POLAR_CHECKOUT_FAILED",
      json?.detail ?? `Polar checkout failed (HTTP ${res.status})`,
    );
  }

  await env.DB.prepare(
    `INSERT INTO billing_invoices (
       id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
       payment_code, checkout_url, qr_url, created_at
     ) VALUES (?1, ?2, 'polar', ?3, ?4, ?5, 'USD', 'PENDING', ?6, ?7, NULL, ?8)`,
  )
    .bind(invoiceId, workspaceId, json.id, input.plan, amountCents, paymentCode, json.url, now)
    .run();

  return {
    id: invoiceId,
    workspaceId,
    provider: "polar",
    providerRef: json.id,
    plan: input.plan,
    amountCents,
    currency: "USD",
    status: "PENDING",
    paymentCode,
    checkoutUrl: json.url,
    qrUrl: null,
    paidAt: null,
    createdAt: now,
  };
}

/** Verify & apply incoming Dodo Payments, Stripe, Polar, or SePay VietQR webhooks. */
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
    let verified = false;
    for (const keyBytes of decodeStandardWebhookSecret(secret)) {
      const expectedB64 = await hmacSha256Base64(keyBytes, signedContent);
      if (suppliedSigs.some((s) => timingSafeEqualStr(expectedB64, s))) {
        verified = true;
        break;
      }
    }
    if (!verified) {
      throw unauthorized("Invalid Dodo webhook signature.");
    }

    let event: {
      type?: string;
      data?: {
        subscription_id?: string;
        payment_id?: string;
        product_id?: string;
        customer?: { customer_id?: string; email?: string };
        metadata?: { invoice_id?: string; workspace_id?: string; plan?: string };
      };
    };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw badRequest("Malformed Dodo webhook JSON.");
    }

    const data = event.data;
    const meta = data?.metadata;
    const productToPlan: Record<string, SaasPlanTier> = {
      [env.DODO_PRODUCT_PRO?.trim() || "pdt_0NuDiN8lh7whX9kxPp6uk"]: "PRO",
      [env.DODO_PRODUCT_TEAM?.trim() || "pdt_0NuDiQQV9OYuMltj5uxB6"]: "TEAM",
      [env.DODO_PRODUCT_AGENCY?.trim() || "pdt_0NuDiTKzDQJmHHkzFcrKr"]: "AGENCY",
    };
    const parsedMetaPlan = SaasPlanTierSchema.safeParse(meta?.plan);
    const plan: SaasPlanTier | undefined = parsedMetaPlan.success
      ? parsedMetaPlan.data
      : data?.product_id
        ? productToPlan[data.product_id]
        : undefined;

    let workspaceId = meta?.workspace_id?.trim() || "";
    if (!workspaceId && data?.subscription_id) {
      const existingSub = await env.DB.prepare(
        `SELECT workspace_id FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1`,
      )
        .bind(data.subscription_id)
        .first<{ workspace_id: string }>();
      workspaceId = existingSub?.workspace_id ?? "";
    }

    if (
      event.type === "subscription.active" ||
      event.type === "subscription.renewed" ||
      event.type === "payment.succeeded"
    ) {
      if (!workspaceId || !plan) return { handled: false };
      let invoiceId = meta?.invoice_id?.trim() || "";
      if (invoiceId && event.type !== "subscription.renewed") {
        const upd = await env.DB.prepare(
          `UPDATE billing_invoices
              SET status = 'PAID', paid_at = ?4
            WHERE id = ?1 AND workspace_id = ?2 AND plan = ?3 AND status = 'PENDING'`,
        )
          .bind(invoiceId, workspaceId, plan, nowIso())
          .run();
        if (Number(upd.meta.changes ?? 0) !== 1) return { handled: false };
      } else {
        // Renewal or direct subscription event: deduplicate by Standard Webhooks webhook-id.
        const existingWebhook = await env.DB.prepare(
          `SELECT id FROM billing_invoices WHERE provider = 'dodo' AND provider_ref = ?1 LIMIT 1`,
        )
          .bind(webhookId)
          .first<{ id: string }>();
        if (existingWebhook) return { handled: false };

        if (invoiceId && event.type === "subscription.renewed") {
          const pendingOriginal = await env.DB.prepare(
            `UPDATE billing_invoices
                SET status = 'PAID', paid_at = ?4
              WHERE id = ?1 AND workspace_id = ?2 AND plan = ?3 AND status = 'PENDING'`,
          )
            .bind(invoiceId, workspaceId, plan, nowIso())
            .run();
          if (Number(pendingOriginal.meta.changes ?? 0) === 1) {
            await activateWorkspacePlan(env.DB, workspaceId, plan, "dodo", {
              externalCustomerId: data?.customer?.customer_id ?? null,
              externalSubscriptionId: data?.subscription_id ?? null,
            });
            log.info("billing_dodo_activated", { workspaceId, invoiceId, plan, type: event.type });
            return { handled: true, invoiceId, plan };
          }
        }

        invoiceId = newId();
        const now = nowIso();
        await env.DB.prepare(
          `INSERT INTO billing_invoices (
             id, workspace_id, provider, provider_ref, plan, amount_cents, currency, status,
             payment_code, checkout_url, qr_url, paid_at, created_at
           ) VALUES (?1, ?2, 'dodo', ?3, ?4, ?5, 'USD', 'PAID', NULL, NULL, NULL, ?6, ?6)`,
        )
          .bind(invoiceId, workspaceId, webhookId, plan, SAAS_PLAN_CATALOG[plan].priceUsdMonthly * 100, now)
          .run();
      }

      await activateWorkspacePlan(env.DB, workspaceId, plan, "dodo", {
        externalCustomerId: data?.customer?.customer_id ?? null,
        externalSubscriptionId: data?.subscription_id ?? null,
      });
      log.info("billing_dodo_activated", { workspaceId, invoiceId, plan, type: event.type });
      return { handled: true, invoiceId, plan };
    }

    if (event.type === "subscription.cancelled" || event.type === "subscription.expired") {
      if (!workspaceId && !data?.subscription_id) return { handled: false };
      const res = workspaceId
        ? await env.DB.prepare(
            `UPDATE workspace_subscriptions SET status = 'CANCELLED', updated_at = ?2 WHERE workspace_id = ?1`,
          )
            .bind(workspaceId, nowIso())
            .run()
        : await env.DB.prepare(
            `UPDATE workspace_subscriptions SET status = 'CANCELLED', updated_at = ?2 WHERE external_subscription_id = ?1`,
          )
            .bind(data!.subscription_id!, nowIso())
            .run();
      return { handled: Number(res.meta.changes ?? 0) > 0 };
    }

    if (event.type === "subscription.on_hold" || event.type === "subscription.failed") {
      if (!workspaceId && !data?.subscription_id) return { handled: false };
      const res = workspaceId
        ? await env.DB.prepare(
            `UPDATE workspace_subscriptions SET status = 'PAST_DUE', updated_at = ?2 WHERE workspace_id = ?1`,
          )
            .bind(workspaceId, nowIso())
            .run()
        : await env.DB.prepare(
            `UPDATE workspace_subscriptions SET status = 'PAST_DUE', updated_at = ?2 WHERE external_subscription_id = ?1`,
          )
            .bind(data!.subscription_id!, nowIso())
            .run();
      return { handled: Number(res.meta.changes ?? 0) > 0 };
    }

    return { handled: false };
  }

  if (provider === "stripe") {
    const secret = env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!secret) throw unauthorized("Stripe webhook secret is not configured.");
    const sigHeader = headers.get("stripe-signature") ?? "";
    let ts = "";
    const v1Digests: string[] = [];
    for (const kv of sigHeader.split(",")) {
      const idx = kv.indexOf("=");
      if (idx <= 0) continue;
      const k = kv.slice(0, idx).trim();
      const v = kv.slice(idx + 1).trim();
      if (k === "t" && !ts) ts = v;
      else if (k === "v1" && v) v1Digests.push(v);
    }
    const tsSec = Number(ts);
    if (!ts || !Number.isFinite(tsSec) || v1Digests.length === 0) {
      throw unauthorized("Missing Stripe signature timestamp or v1 digest.");
    }
    if (Math.abs(Date.now() / 1000 - tsSec) > WEBHOOK_TOLERANCE_SEC) {
      throw unauthorized("Stripe webhook timestamp is outside the allowed 5-minute window.");
    }
    const expected = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
    if (!v1Digests.some((digest) => timingSafeEqualStr(expected, digest))) {
      throw unauthorized("Invalid Stripe webhook signature.");
    }

    let event: {
      type?: string;
      data?: {
        object?: {
          id?: string;
          customer?: string;
          subscription?: string;
          payment_status?: string;
          metadata?: { invoice_id?: string; workspace_id?: string; plan?: string };
        };
      };
    };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw badRequest("Malformed Stripe webhook JSON.");
    }
    if (event.type !== "checkout.session.completed") return { handled: false };
    const obj = event.data?.object;
    if (obj?.payment_status !== "paid") return { handled: false };
    const invoiceId = obj.metadata?.invoice_id;
    const workspaceId = obj.metadata?.workspace_id;
    const parsedPlan = SaasPlanTierSchema.safeParse(obj.metadata?.plan);
    if (!invoiceId || !workspaceId || !parsedPlan.success) return { handled: false };
    const plan = parsedPlan.data;

    // Atomic state transition prevents replay attacks and cross-workspace/plan tampering.
    const upd = await env.DB.prepare(
      `UPDATE billing_invoices
          SET status = 'PAID', paid_at = ?4
        WHERE id = ?1 AND workspace_id = ?2 AND plan = ?3 AND status = 'PENDING'`,
    )
      .bind(invoiceId, workspaceId, plan, nowIso())
      .run();
    if (Number(upd.meta.changes ?? 0) !== 1) return { handled: false };

    await activateWorkspacePlan(env.DB, workspaceId, plan, "stripe", {
      externalCustomerId: obj.customer ?? null,
      externalSubscriptionId: obj.subscription ?? null,
    });
    log.info("billing_stripe_activated", { workspaceId, invoiceId, plan });
    return { handled: true, invoiceId, plan };
  }

  if (provider === "polar") {
    const secret = env.POLAR_WEBHOOK_SECRET?.trim();
    if (!secret) throw unauthorized("Polar webhook secret is not configured.");
    const webhookId = headers.get("webhook-id")?.trim() ?? "";
    const webhookTs = headers.get("webhook-timestamp")?.trim() ?? "";
    const sigHeader = headers.get("webhook-signature")?.trim() ?? "";
    const legacySig = headers.get("x-polar-signature")?.trim() ?? "";

    let verified = false;
    if (webhookId && webhookTs && sigHeader) {
      const tsSec = Number(webhookTs);
      if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > WEBHOOK_TOLERANCE_SEC) {
        throw unauthorized("Polar webhook timestamp is outside the allowed 5-minute window.");
      }
      const signedContent = `${webhookId}.${webhookTs}.${rawBody}`;
      const suppliedSigs = sigHeader
        .split(/\s+/)
        .filter((part) => part.startsWith("v1,"))
        .map((part) => part.slice(3));
      const keyCandidates = decodeStandardWebhookSecret(secret);
      for (const keyBytes of keyCandidates) {
        const expectedB64 = await hmacSha256Base64(keyBytes, signedContent);
        if (suppliedSigs.some((s) => timingSafeEqualStr(expectedB64, s))) {
          verified = true;
          break;
        }
      }
    } else if (legacySig) {
      const expected = await hmacSha256Hex(secret, rawBody);
      const cleaned = legacySig.replace(/^sha256=/i, "").trim();
      verified = Boolean(cleaned && timingSafeEqualStr(expected, cleaned));
    }

    if (!verified) {
      throw unauthorized("Invalid Polar webhook signature.");
    }

    let event: {
      type?: string;
      data?: {
        id?: string;
        customer_id?: string;
        metadata?: { invoice_id?: string; workspace_id?: string; plan?: string };
      };
    };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw badRequest("Malformed Polar webhook JSON.");
    }
    if (event.type !== "order.paid" && event.type !== "subscription.active") {
      return { handled: false };
    }
    const meta = event.data?.metadata;
    const parsedPlan = SaasPlanTierSchema.safeParse(meta?.plan);
    if (!meta?.invoice_id || !meta.workspace_id || !parsedPlan.success) return { handled: false };
    const plan = parsedPlan.data;

    const upd = await env.DB.prepare(
      `UPDATE billing_invoices
          SET status = 'PAID', paid_at = ?4
        WHERE id = ?1 AND workspace_id = ?2 AND plan = ?3 AND status = 'PENDING'`,
    )
      .bind(meta.invoice_id, meta.workspace_id, plan, nowIso())
      .run();
    if (Number(upd.meta.changes ?? 0) !== 1) return { handled: false };

    await activateWorkspacePlan(env.DB, meta.workspace_id, plan, "polar", {
      externalCustomerId: event.data?.customer_id ?? null,
      externalSubscriptionId: event.data?.id ?? null,
    });
    log.info("billing_polar_activated", { workspaceId: meta.workspace_id, plan });
    return { handled: true, invoiceId: meta.invoice_id, plan };
  }

  // SePay VietQR Webhook (`Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`)
  const sepaySecret = env.SEPAY_WEBHOOK_SECRET?.trim();
  if (!sepaySecret) throw unauthorized("SePay webhook secret is not configured.");
  const auth = headers.get("authorization") ?? "";
  const supplied = auth.replace(/^(?:Apikey|Bearer)\s+/i, "").trim();
  if (!supplied || !timingSafeEqualStr(sepaySecret, supplied)) {
    throw unauthorized("Invalid SePay webhook authorization.");
  }

  let payload: {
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
  const haystack = `${payload.content ?? ""} ${payload.description ?? ""}`.toUpperCase();
  const match = /\b(MV[A-Z0-9]{10})\b/.exec(haystack);
  if (!match) return { handled: false };
  const code = match[1]!;

  const inv = await env.DB.prepare(
    `SELECT * FROM billing_invoices WHERE payment_code = ?1 AND status = 'PENDING' LIMIT 1`,
  )
    .bind(code)
    .first<InvoiceRow>();
  if (!inv) return { handled: false };

  const paidAmount = Number(payload.transferAmount);
  if (!Number.isFinite(paidAmount) || paidAmount < Number(inv.amount_cents)) {
    log.warn("billing_sepay_underpaid", { code, paidAmount, expected: inv.amount_cents });
    return { handled: false };
  }

  const upd = await env.DB.prepare(
    `UPDATE billing_invoices
        SET status = 'PAID', provider_ref = COALESCE(?2, provider_ref), paid_at = ?3
      WHERE id = ?1 AND status = 'PENDING'`,
  )
    .bind(inv.id, payload.referenceCode ?? null, nowIso())
    .run();
  if (Number(upd.meta.changes ?? 0) !== 1) return { handled: false };

  await activateWorkspacePlan(env.DB, inv.workspace_id, inv.plan, "sepay");
  log.info("billing_sepay_activated", { workspaceId: inv.workspace_id, invoiceId: inv.id, plan: inv.plan });
  return { handled: true, invoiceId: inv.id, plan: inv.plan };
}
