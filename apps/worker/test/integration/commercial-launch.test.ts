import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { completeGoogleOAuth } from "../../src/saas/google-oauth";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let BASE_ENV: Env;
let DB: D1Database;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeReq(origin: string, path: string, init: RequestInit = {}): Request {
  return new Request(`${origin}${path}`, {
    ...init,
    headers: {
      origin,
      "x-mailvault": "1",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function extractCookieValue(setCookieHeader: string | null, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}=([^;]+)`).exec(setCookieHeader ?? "");
  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

async function standardWebhookSig(secret: string, id: string, ts: string, body: string): Promise<string> {
  const stripped = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const bin = atob(stripped);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${ts}.${body}`),
  );
  let out = "";
  for (const b of new Uint8Array(sig)) out += String.fromCharCode(b);
  return `v1,${btoa(out)}`;
}

beforeAll(async () => {
  bindings = await getTestBindings();
  BASE_ENV = bindings.env;
  DB = bindings.db;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await bindings.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare(`DELETE FROM oauth_states`).run();
  await DB.prepare(`DELETE FROM auth_tokens`).run();
  await DB.prepare(`DELETE FROM billing_invoices`).run();
  await DB.prepare(`DELETE FROM workspace_subscriptions`).run();
  await DB.prepare(`DELETE FROM fleet_nodes`).run();
  await DB.prepare(`DELETE FROM fleet_releases`).run();
  await DB.prepare(`DELETE FROM byoc_deployments`).run();
  await DB.prepare(`DELETE FROM byoc_connections`).run();
  await DB.prepare(`DELETE FROM user_sessions`).run();
  await DB.prepare(`DELETE FROM workspace_members`).run();
  await DB.prepare(`DELETE FROM workspaces`).run();
  await DB.prepare(`DELETE FROM users`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();
});

describe("Commercial SaaS Launch (mail.tung.codes, Auth, Google OAuth, Dodo Payments, 60s BYOC Express)", () => {
  it("enforces host-scoped registration, email verification, password reset session revocation, and legal pages", async () => {
    const sentEmails: Array<{ from: unknown; to: unknown; replyTo?: unknown; subject?: string; text?: string }> = [];
    const env: Env = {
      ...BASE_ENV,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_SIGNUP: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      AUTH_EMAIL_FROM: "noreply@send.tung.codes",
      ENCRYPTION_MASTER_KEY: "test-commercial-launch-master-key-32b",
      ALLOWED_EMAILS: "owner@tung.codes",
      EMAIL: {
        send: async (msg: Record<string, unknown>) => {
          sentEmails.push(msg as typeof sentEmails[number]);
          return { messageId: `msg-${sentEmails.length}` };
        },
      } as unknown as SendEmail,
    };

    // Public legal routes work without auth
    const privRes = await worker.fetch(makeReq("https://mail.tung.codes", "/privacy", { method: "GET" }), env, CTX);
    expect(privRes.status).toBe(200);
    expect(await privRes.text()).toContain("MailVault BYOC");
    const termsRes = await worker.fetch(makeReq("https://mail.tung.codes", "/terms", { method: "GET" }), env, CTX);
    expect(termsRes.status).toBe(200);

    // Non-SaaS Access host refuses registration even on empty DB
    const blockedHostReg = await worker.fetch(
      makeReq("https://mail.tungjp.store", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "stranger@acme.example", password: "StrongPassword!1" }),
      }),
      env,
      CTX,
    );
    expect(blockedHostReg.status).toBe(403);

    // Commercial host mail.tung.codes allows self-registration
    const regRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({
          email: "buyer@startup.example",
          password: "InitialPassword!1",
          displayName: "Startup Buyer",
          workspaceName: "Startup Mail",
        }),
      }),
      env,
      CTX,
    );
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as { verificationEmailSent: boolean };
    expect(regJson.verificationEmailSent).toBe(true);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.from).toEqual({ email: "noreply@send.tung.codes", name: "MailVault" });
    expect(sentEmails[0]!.replyTo).toBe("noreply@tung.codes");

    const sessionToken = extractCookieValue(regRes.headers.get("set-cookie"), "mv_session");
    expect(sessionToken.startsWith("mv_sess_")).toBe(true);
    const buyerCookie = { Cookie: `mv_session=${encodeURIComponent(sessionToken)}` };

    // P0 Multi-Tenant Isolation: external SaaS buyer gets controlPlaneOnly=true & 403 on personal mailbox routes
    const sessView = (await (
      await worker.fetch(makeReq("https://mail.tung.codes", "/api/saas/session", { headers: buyerCookie }), env, CTX)
    ).json()) as { controlPlaneOnly: boolean; emailSendingAvailable: boolean; saasRegistrationOpen: boolean };
    expect(sessView).toMatchObject({
      controlPlaneOnly: true,
      emailSendingAvailable: true,
      saasRegistrationOpen: true,
    });

    const deniedMessages = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/messages", { headers: buyerCookie }),
      env,
      CTX,
    );
    expect(deniedMessages.status).toBe(403);

    const deniedDomains = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/domains", { headers: buyerCookie }),
      env,
      CTX,
    );
    expect(deniedDomains.status).toBe(403);

    // Control-plane endpoints succeed
    const billingStatusRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/billing/status", { headers: buyerCookie }),
      env,
      CTX,
    );
    expect(billingStatusRes.status).toBe(200);

    // Verify email using token dispatched in the verification email
    const verifyMatch = /token=([A-Za-z0-9_-]+)/.exec(sentEmails[0]!.text ?? "");
    expect(verifyMatch?.[1]).toBeTruthy();
    const verifyRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/verify-email", {
        method: "POST",
        body: JSON.stringify({ token: decodeURIComponent(verifyMatch![1]!) }),
      }),
      env,
      CTX,
    );
    expect(verifyRes.status).toBe(200);

    // Request password reset + reset password -> must revoke previous session cookie!
    const forgotRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email: "buyer@startup.example" }),
      }),
      env,
      CTX,
    );
    expect(forgotRes.status).toBe(200);
    expect(sentEmails).toHaveLength(2);

    const resetMatch = /token=([A-Za-z0-9_-]+)/.exec(sentEmails[1]!.text ?? "");
    expect(resetMatch?.[1]).toBeTruthy();

    const resetRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({
          token: decodeURIComponent(resetMatch![1]!),
          newPassword: "RotatedPassword!2",
        }),
      }),
      env,
      CTX,
    );
    expect(resetRes.status).toBe(200);

    // Old session cookie must now be rejected (401)
    const staleBilling = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/billing/status", { headers: buyerCookie }),
      env,
      CTX,
    );
    expect(staleBilling.status).toBe(401);

    // Login with new password succeeds
    const loginNew = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: "buyer@startup.example", password: "RotatedPassword!2" }),
      }),
      env,
      CTX,
    );
    expect(loginNew.status).toBe(200);

    // Allowlisted owner logging in via native SaaS gets full personal Data Plane access
    const ownerReg = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "owner@tung.codes", password: "OwnerPassword!1" }),
      }),
      env,
      CTX,
    );
    expect(ownerReg.status).toBe(201);
    const ownerTok = extractCookieValue(ownerReg.headers.get("set-cookie"), "mv_session");
    // Unverified allowlisted owner registration cannot immediately claim the personal Data Plane.
    const unverifiedDash = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/dashboard", {
        headers: { Cookie: `mv_session=${encodeURIComponent(ownerTok)}` },
      }),
      env,
      CTX,
    );
    expect(unverifiedDash.status).toBe(403);
    // Once email is verified, allowlisted owner gains full personal Data Plane access.
    await DB.prepare(`UPDATE users SET email_verified_at = ?1 WHERE email = 'owner@tung.codes'`)
      .bind(new Date().toISOString())
      .run();
    const ownerDash = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/dashboard", {
        headers: { Cookie: `mv_session=${encodeURIComponent(ownerTok)}` },
      }),
      env,
      CTX,
    );
    expect(ownerDash.status).toBe(200);
  });

  it("completes Google OAuth 2.0 PKCE start -> callback flow with state & cookie validation", async () => {
    const oauthEnv: Env = {
      ...BASE_ENV,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      GOOGLE_CLIENT_ID: "google-client-test.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "google-secret-test",
    };

    const startRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/google/start", { method: "GET" }),
      oauthEnv,
      CTX,
    );
    expect(startRes.status).toBe(302);
    const location = startRes.headers.get("location") ?? "";
    expect(location).toContain("https://accounts.google.com/o/oauth2/v2/auth");
    expect(location).toContain("code_challenge_method=S256");

    const authUrl = new URL(location);
    const state = authUrl.searchParams.get("state") ?? "";
    const stateCookie = extractCookieValue(startRes.headers.get("set-cookie"), "mv_oauth_state");
    expect(state).toBeTruthy();
    expect(stateCookie).toBe(state);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        expect(init?.method).toBe("POST");
        return Response.json({ access_token: "ya29.mock-access-token" });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({
          sub: "google-sub-10293847",
          email: "founder.oauth@gmail.com",
          email_verified: true,
          name: "OAuth Founder",
          picture: "https://lh3.googleusercontent.com/avatar.png",
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const cbReq = new Request(
      `https://mail.tung.codes/api/saas/auth/google/callback?code=4/mock_auth_code&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `mv_oauth_state=${encodeURIComponent(stateCookie)}` } },
    );
    const outcome = await completeGoogleOAuth(oauthEnv, cbReq, {
      allowNewRegistration: true,
      fetchImpl: mockFetch,
    });
    expect(outcome.email).toBe("founder.oauth@gmail.com");
    expect(outcome.sessionToken.startsWith("mv_sess_")).toBe(true);
    expect(outcome.redirectUrl).toBe("https://mail.tung.codes/#/onboarding");

    // Replaying the same OAuth state must fail because oauth_states row was atomically deleted
    await expect(
      completeGoogleOAuth(oauthEnv, cbReq, { allowNewRegistration: true, fetchImpl: mockFetch }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("creates Dodo Payments live checkout and activates/cancels plan via Standard Webhooks", async () => {
    const dodoWebhookSecret = `whsec_${btoa("super_secret_dodo_signing_key_32b")}`;
    const env: Env = {
      ...BASE_ENV,
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      ENCRYPTION_MASTER_KEY: "test-commercial-launch-master-key-32b",
      DODO_PAYMENTS_API_KEY: "dodo_live_mock_key",
      DODO_PAYMENTS_WEBHOOK_SECRET: dodoWebhookSecret,
      DODO_PAYMENTS_ENV: "live",
      DODO_PRODUCT_PRO: "pdt_0NuDiN8lh7whX9kxPp6uk",
    };

    const regRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "dodo@customer.io", password: "DodoPassword!1" }),
      }),
      env,
      CTX,
    );
    const cookie = { Cookie: `mv_session=${encodeURIComponent(extractCookieValue(regRes.headers.get("set-cookie"), "mv_session"))}` };

    const unverified = await worker.fetch(makeReq("https://mail.tung.codes","/api/billing/checkout",{
      method:"POST",headers:cookie,body:JSON.stringify({plan:"PRO",provider:"dodo"}),
    }),env,CTX);
    expect(unverified.status).toBe(403);
    await DB.prepare("UPDATE users SET email_verified_at=? WHERE email='dodo@customer.io'").bind(new Date().toISOString()).run();
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://live.dodopayments.com/checkouts") {
        const sentBody = JSON.parse(String(init?.body ?? "{}")) as {
          product_cart?: Array<{ product_id?: string; quantity?: number }>;
        };
        expect(sentBody.product_cart?.[0]?.product_id).toBe("pdt_0NuDiN8lh7whX9kxPp6uk");
        return Response.json({
          session_id: "cks_live_98765",
          checkout_url: "https://checkout.dodopayments.com/session/cks_live_98765",
        });
      }
      return realFetch(input, init);
    });

    const checkoutRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/billing/checkout", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({ plan: "PRO", provider: "dodo" }),
      }),
      env,
      CTX,
    );
    expect(checkoutRes.status).toBe(201);
    const inv = (await checkoutRes.json()) as {
      id: string;
      workspaceId: string;
      provider: string;
      checkoutUrl: string;
    };
    expect(inv.provider).toBe("dodo");
    expect(inv.checkoutUrl).toBe("https://checkout.dodopayments.com/session/cks_live_98765");

    const ts = String(Math.floor(Date.now() / 1000));
    const hookPayload = JSON.stringify({
      type: "payment.succeeded",
      data: {
        payment_id: "pay_dodo_1", total_amount: 900, currency: "USD",
        subscription_id: "sub_dodo_1",
        product_id: "pdt_0NuDiN8lh7whX9kxPp6uk",
        customer: { customer_id: "cus_dodo_1", email: "dodo@customer.io" },
        metadata: { invoice_id: inv.id, workspace_id: inv.workspaceId, plan: "PRO" },
      },
    });
    const sig = await standardWebhookSig(dodoWebhookSecret, "msg_wh_1", ts, hookPayload);

    // Invalid signature rejected (401)
    const badHook = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_wh_1",
          "webhook-timestamp": ts,
          "webhook-signature": "v1,invalid",
        },
        body: hookPayload,
      }),
      env,
      CTX,
    );
    expect(badHook.status).toBe(401);

    // Valid webhook activates PRO
    const okHook = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_wh_1",
          "webhook-timestamp": ts,
          "webhook-signature": sig,
        },
        body: hookPayload,
      }),
      env,
      CTX,
    );
    expect(okHook.status).toBe(200);
    expect(await okHook.json()).toMatchObject({ handled: true, plan: "PRO" });

    // Replay is safely ignored
    const replayHook = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_wh_1",
          "webhook-timestamp": ts,
          "webhook-signature": sig,
        },
        body: hookPayload,
      }),
      env,
      CTX,
    );
    expect(replayHook.status).toBe(200);
    expect(await replayHook.json()).toMatchObject({ handled: false });

    const statusAfter = (await (
      await worker.fetch(makeReq("https://mail.tung.codes", "/api/billing/status", { headers: cookie }), env, CTX)
    ).json()) as { plan: string; provider: string; providersConfigured: { dodo: boolean } };
    expect(statusAfter).toMatchObject({
      plan: "PRO",
      provider: "dodo",
      providersConfigured: { dodo: true },
    });
  });

  it("completes Express BYOC setup without sending welcome mail by default", async () => {
    const sentEmails: Array<{ to: unknown; subject?: string }> = [];
    const env: Env = {
      ...BASE_ENV,
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      AUTH_EMAIL_FROM: "noreply@send.tung.codes",
      ENCRYPTION_MASTER_KEY: "test-express-byoc-master-key-32bytes",
      EMAIL: {
        send: async (msg: Record<string, unknown>) => {
          sentEmails.push(msg as { to: unknown; subject?: string });
          return { messageId: "welcome-1" };
        },
      } as unknown as SendEmail,
    };

    const regRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "express@brand.example", password: "ExpressPassword!1" }),
      }),
      env,
      CTX,
    );
    const cookie = { Cookie: `mv_session=${encodeURIComponent(extractCookieValue(regRes.headers.get("set-cookie"), "mv_session"))}` };
    await DB.prepare(`UPDATE users SET email_verified_at = ?1 WHERE email = 'express@brand.example'`)
      .bind(new Date().toISOString())
      .run();

    const custAccId = "11111111111111111111111111111111";
    const custZoneId = "22222222222222222222222222222222";
    let schemaExecuted = false;
    let workerUploadedAt = 0;
    let catchAllSetAt = 0;
    let workersDomainHadZoneId = false;
    let callSeq = 0;
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const ok = (result: unknown, extra?: Record<string, unknown>) =>
        Response.json({ success: true, errors: [], messages: [], result, ...extra });

      if (url.includes("/tokens/verify")) return ok({ status: "active" });
      if (url.includes("/accounts?per_page=")) return ok([{ id: custAccId, name: "Brand CF" }]);
      if (url.includes("/zones?")) {
        return ok(
          [{ id: custZoneId, name: "brand.example", status: "active", type: "full", account: { id: custAccId, name: "Brand CF" } }],
          { result_info: { page: 1, per_page: 50, total_pages: 1, count: 1, total_count: 1 } },
        );
      }
      if (url.includes("/d1/database/") && url.endsWith("/query") && method === "POST") {
        schemaExecuted = true;
        return ok([{ success: true, results: String(init?.body).includes("RETURNING status") ? [{ status: "ACTIVE" }] : [] }]);
      }
      if (url.includes("/d1/database") && method === "GET") return ok([]);
      if (url.includes("/d1/database") && method === "POST") return ok({ uuid: "cust-d1-777", name: "mail-vault-db" });
      if (url.includes("/workers/scripts") && method === "GET") return ok([]);
      if (url.includes("/r2/buckets") && method === "GET") return ok({ buckets: [] });
      if (url.includes("/r2/buckets") && method === "POST") return ok({ name: "created" });
      if (url.includes("/queues") && method === "GET") return ok([]);
      if (url.includes("/queues") && method === "POST") return ok({ queue_id: "q-1" });
      if (url.includes("/vectorize")) return ok([]);
      if (url.includes("/dns_records")) return ok([]);
      if (url.includes("/email/routing/rules/catch_all") && method === "GET") {
        return ok({ enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "PUT") {
        catchAllSetAt = ++callSeq;
        return ok({ enabled: true });
      }
      if (url.includes("/email/routing/dns")) {
        return ok([{ type: "MX", name: "brand.example", content: "route1.mx.cloudflare.net", priority: 69 }]);
      }
      if (url.includes("/email/routing/enable") && method === "POST") return ok({ enabled: true });
      if (url.includes("/email/routing") && method === "GET") return ok({ enabled: false, status: "unconfigured" });
      if (url.includes("/email/sending") && method === "GET") return ok([]);
      if (url.includes("/email/sending") && method === "POST") {
        return ok({ name: "send.brand.example", enabled: true, tag: "t-send" });
      }
      if (url.includes("/workers/subdomain") && method === "GET") return ok({ subdomain: "brand-cf" });
      if (url.includes("/workers/scripts/") && url.endsWith("/subdomain") && method === "POST") {
        return ok({ enabled: true });
      }
      if (url.includes("/workers/scripts/") && method === "PUT") {
        workerUploadedAt = ++callSeq;
        return ok({ id: "mail-vault" });
      }
      if (url.includes("/workers/domains") && method === "PUT") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { zone_id?: string };
        workersDomainHadZoneId = payload.zone_id === custZoneId;
        return ok({ hostname: "mail.brand.example" });
      }
      return realFetch(input, init);
    });

    const expressRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/cloudflare/express-setup", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({
          apiToken: "cf_express_customer_token_1234567890",
          primaryLocal: "hello",
        }),
      }),
      env,
      CTX,
    );
    expect(expressRes.status).toBe(200);
    const body = (await expressRes.json()) as {
      status: string;
      domain: string;
      primaryAlias: string;
      d1DatabaseId: string;
      mailboxUrl: string;
      steps: Array<{ id: string; status: string }>;
    };
    expect(body.status).toBe("SUCCEEDED");
    expect(body.domain).toBe("brand.example");
    expect(body.primaryAlias).toBe("hello@brand.example");
    expect(body.d1DatabaseId).toBe("cust-d1-777");
    expect(body.mailboxUrl).toBe("https://mail.brand.example");
    expect((body as { oneTimeAccessKey?: string | null }).oneTimeAccessKey).toBeTruthy();
    expect(schemaExecuted).toBe(true);
    expect(workerUploadedAt).toBeGreaterThan(0);
    expect(catchAllSetAt).toBeGreaterThan(workerUploadedAt);
    expect(workersDomainHadZoneId).toBe(true);
    expect(sentEmails.some((e) => Array.isArray(e.to) && e.to.includes("hello@brand.example"))).toBe(false);

    // Host owner `domains` table must NOT be polluted by customer's external domain
    const hostDomainsCount = await DB.prepare(`SELECT COUNT(*) AS c FROM domains`).first<{ c: number }>();
    expect(Number(hostDomainsCount?.c ?? 0)).toBe(0);
  });

  it("succeeds on Cloudflare Free plans (no R2/Queues/Email Sending) and serves Live Sovereign BYOC Mailbox API", async () => {
    const sentEmails: Array<{ to: unknown; subject?: string }> = [];
    const env: Env = {
      ...BASE_ENV,
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      AUTH_EMAIL_FROM: "noreply@send.tung.codes",
      ENCRYPTION_MASTER_KEY: "test-free-byoc-master-key-32bytes!!!",
      EMAIL: {
        send: async (msg: Record<string, unknown>) => {
          sentEmails.push(msg as { to: unknown; subject?: string });
          return { messageId: `free-${sentEmails.length}` };
        },
      } as unknown as SendEmail,
    };

    const regRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "free@indie.example", password: "FreePassword!1" }),
      }),
      env,
      CTX,
    );
    const cookie = { Cookie: `mv_session=${encodeURIComponent(extractCookieValue(regRes.headers.get("set-cookie"), "mv_session"))}` };
    await DB.prepare(`UPDATE users SET email_verified_at = ?1 WHERE email = 'free@indie.example'`)
      .bind(new Date().toISOString())
      .run();

    const freeAccId = "33333333333333333333333333333333";
    const freeZoneId = "44444444444444444444444444444444";
    let uploadedMetadataBindings: Array<{ type?: string; name?: string }> = [];
    const customerMessages: Array<Record<string, unknown>> = [
      {
        id: "msg-byoc-1",
        sender: "security@github.com",
        sender_name: "GitHub",
        recipient: "hello@indie.example",
        subject: "Your verification code is 774219",
        preview: "Use 774219 to verify your login",
        text_body: "Use 774219 to verify your login.",
        html_body: '<p>Code: <b>774219</b></p><script>alert("xss")</script>',
        otp_code: "774219",
        raw_key: "",
        is_read: 0,
        starred: 0,
        archived: 0,
        trashed: 0,
        received_at: "2026-12-17T00:00:00.000Z",
      },
    ];
    const customerAliases: Array<Record<string, unknown>> = [
      { address: "hello@indie.example", label: "Primary", status: "ACTIVE", created_at: "2026-12-17T00:00:00.000Z" },
    ];

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const ok = (result: unknown, extra?: Record<string, unknown>) =>
        Response.json({ success: true, errors: [], messages: [], result, ...extra });
      const fail = (status: number, message: string) =>
        Response.json({ success: false, errors: [{ message }], messages: [], result: null }, { status });

      if (url.includes("/tokens/verify")) return ok({ status: "active" });
      if (url.includes("/accounts?per_page=")) return ok([{ id: freeAccId, name: "Indie Free CF" }]);
      if (url.includes("/zones?")) {
        return ok(
          [{ id: freeZoneId, name: "indie.example", status: "active", type: "full", account: { id: freeAccId, name: "Indie Free CF" } }],
          { result_info: { page: 1, per_page: 50, total_pages: 1, count: 1, total_count: 1 } },
        );
      }
      if (url.includes("/d1/database/") && url.endsWith("/query") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql?: string; params?: unknown[] };
        const sql = (body.sql ?? "").toUpperCase();
        if (sql.includes("RETURNING STATUS")) return ok([{success:true, results:[{status:"ACTIVE"}]}]);
        if (sql.includes("SUM(CASE WHEN")) {
          return ok([{ success: true, results: [{ inbox_count: customerMessages.length, unread_count: 1, starred_count: 0, archived_count: 0, trash_count: 0 }] }]);
        }
        if (sql.includes("FROM BYOC_MESSAGES") && sql.includes("WHERE ID = ?")) {
          const found = customerMessages.filter((m) => m.id === body.params?.[0]);
          return ok([{ success: true, results: found }]);
        }
        if (sql.includes("FROM BYOC_MESSAGES")) {
          return ok([{ success: true, results: customerMessages }]);
        }
        if (sql.includes("UPDATE BYOC_MESSAGES")) {
          return ok([{ success: true, results: [] }]);
        }
        if (sql.includes("DELETE FROM BYOC_MESSAGES")) {
          customerMessages.length = 0;
          return ok([{ success: true, results: [] }]);
        }
        if (sql.includes("FROM BYOC_ALIASES")) {
          return ok([{ success: true, results: customerAliases }]);
        }
        if (sql.includes("INTO BYOC_ALIASES")) {
          const addr = String(body.params?.[0] ?? "");
          if (addr) customerAliases.push({ address: addr, label: body.params?.[1] ?? null, status: "ACTIVE", created_at: "2026-12-17T00:01:00.000Z" });
          return ok([{ success: true, results: [] }]);
        }
        return ok([{ success: true, results: [] }]);
      }
      if (url.includes("/d1/database") && method === "GET") return ok([]);
      if (url.includes("/d1/database") && method === "POST") return ok({ uuid: "free-d1-999", name: "mail-vault-db" });
      if (url.includes("/workers/scripts") && method === "GET") return ok([]);
      // Simulate Cloudflare Free Plan where R2, Queues, Vectorize, and Email Sending are NOT enabled!
      if (url.includes("/r2/buckets")) return fail(403, "Please enable R2 through the Cloudflare Dashboard.");
      if (url.includes("/queues")) return fail(403, "Queues require Workers Paid plan");
      if (url.includes("/vectorize")) return fail(403, "Vectorize unavailable");
      if (url.includes("/email/sending")) return fail(403, "Email Sending Beta not enabled");
      if (url.includes("/dns_records")) return ok([]);
      if (url.includes("/email/routing/rules/catch_all") && method === "GET") {
        return ok({ enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "PUT") return ok({ enabled: true });
      if (url.includes("/email/routing/dns")) {
        return ok([{ type: "MX", name: "indie.example", content: "route1.mx.cloudflare.net", priority: 69 }]);
      }
      if (url.includes("/email/routing/enable") && method === "POST") return ok({ enabled: true });
      if (url.includes("/email/routing") && method === "GET") return ok({ enabled: false, status: "unconfigured" });
      if (url.includes("/workers/subdomain") && method === "GET") return ok({ subdomain: "indie-cf" });
      if (url.includes("/workers/scripts/") && url.endsWith("/subdomain") && method === "POST") {
        return ok({ enabled: true });
      }
      if (url.includes("/workers/scripts/") && method === "PUT") {
        const fd = init?.body as FormData;
        const metaPart = fd?.get("metadata") as Blob | null;
        if (metaPart) {
          const parsedMeta = JSON.parse(await metaPart.text()) as { bindings?: Array<{ type?: string; name?: string }> };
          uploadedMetadataBindings = parsedMeta.bindings ?? [];
        }
        return ok({ id: "mail-vault" });
      }
      if (url.includes("/workers/domains") && method === "PUT") return ok({ hostname: "mail.indie.example" });
      return realFetch(input, init);
    });

    const expressRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/cloudflare/express-setup", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({
          apiToken: "cf_free_customer_token_1234567890",
          primaryLocal: "hello",
        }),
      }),
      env,
      CTX,
    );
    expect(expressRes.status).toBe(200);
    const setupJson = (await expressRes.json()) as { status: string; d1DatabaseId: string; primaryAlias: string };
    expect(setupJson.status).toBe("SUCCEEDED");
    expect(setupJson.d1DatabaseId).toBe("free-d1-999");
    expect(setupJson.primaryAlias).toBe("hello@indie.example");
    expect(sentEmails.some((e) => Array.isArray(e.to) && e.to.includes("hello@indie.example"))).toBe(false);
    // Must NOT bind missing R2 bucket when R2 is disabled on Free account!
    expect(uploadedMetadataBindings.some((b) => b.name === "MAIL_BUCKET")).toBe(false);
    expect(uploadedMetadataBindings.some((b) => b.name === "DB")).toBe(true);

    // Session now advertises full BYOC runtime metadata
    const sessJson = (await (
      await worker.fetch(makeReq("https://mail.tung.codes", "/api/saas/session", { headers: cookie }), env, CTX)
    ).json()) as { byoc: { d1DatabaseId: string; primaryAlias: string; r2Ready: boolean } };
    expect(sessJson.byoc).toMatchObject({
      d1DatabaseId: "free-d1-999",
      primaryAlias: "hello@indie.example",
      r2Ready: false,
    });

    // Live Sovereign BYOC Mailbox API works directly for external controlPlaneOnly customers!
    const listRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/messages?folder=inbox", { headers: cookie }),
      env,
      CTX,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { items: Array<{ id: string; otpCode: string }>; counts: { inbox: number } };
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]!.otpCode).toBe("774219");
    expect(listJson.counts.inbox).toBe(1);

    // Reading a message strips <script> via HTMLRewriter sanitizer!
    const detailRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/messages/msg-byoc-1", { headers: cookie }),
      env,
      CTX,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { htmlBody: string; isRead: boolean };
    expect(detailJson.isRead).toBe(true);
    expect(detailJson.htmlBody).toContain("774219");
    expect(detailJson.htmlBody).not.toContain("<script");

    // Creating a new domain alias + sending a live test email works seamlessly
    const aliasCreateRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/aliases", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({ localPart: "support", label: "Support Desk" }),
      }),
      env,
      CTX,
    );
    expect(aliasCreateRes.status).toBe(201);
    expect(await aliasCreateRes.json()).toMatchObject({ address: "support@indie.example" });

    const testEmailRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/test-email", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({}),
      }),
      env,
      CTX,
    );
    expect(testEmailRes.status).toBe(200);
    expect(await testEmailRes.json()).toMatchObject({ sent: true, to: "hello@indie.example" });

    // Patching and deleting a message in customer D1 succeeds
    const patchRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/messages/msg-byoc-1", {
        method: "PATCH",
        headers: cookie,
        body: JSON.stringify({ starred: true }),
      }),
      env,
      CTX,
    );
    expect(patchRes.status).toBe(200);

    const delRes = await worker.fetch(
      makeReq("https://mail.tung.codes", "/api/saas/mailbox/messages/msg-byoc-1", {
        method: "DELETE",
        headers: cookie,
      }),
      env,
      CTX,
    );
    expect(delRes.status).toBe(200);
  });
});
