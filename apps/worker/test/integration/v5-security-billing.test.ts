import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { DraftInputSchema } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import {
  createSaasSession,
  createWorkspaceInvitation,
  acceptWorkspaceInvitation,
  upsertGoogleSaasUser,
} from "../../src/db/saas";
import { sweepExpiredBilling } from "../../src/saas/billing";
import { connectCustomerCloudflare, provisionCustomerByocStack } from "../../src/saas/byoc";
import { deployWorkerBundleToCustomer } from "../../src/saas/fleet";
import { getTestBindings, type TestBindings } from "./_mf";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}, origin = "https://mail.tung.codes"): Request {
  return new Request(`${origin}${path}`, {
    ...init,
    headers: { origin, "x-mailvault": "1", "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function cookieFrom(res: Response, name = "mv_session"): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const m = new RegExp(`${name}=([^;]+)`).exec(raw);
  return m ? decodeURIComponent(m[1]!) : "";
}

async function standardWebhookSig(secret: string, id: string, ts: string, body: string): Promise<string> {
  const b64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const bin = atob(b64);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  let str = "";
  for (const b of new Uint8Array(sig)) str += String.fromCharCode(b);
  return `v1,${btoa(str)}`;
}

describe("v5 Phase 0-1 security, BYOC isolation, billing lifecycle & entitlements", () => {
  let bindings: TestBindings;
  let DB: D1Database;
  let BASE_ENV: Env;
  const HOST_ACC = "ef250a88911fd24073cb73d1c07e0218";
  const DODO_SECRET = `whsec_${btoa("v5_test_dodo_webhook_secret_32by")}`;

  beforeAll(async () => {
    bindings = await getTestBindings();
    DB = bindings.db;
    BASE_ENV = {
      ...(bindings.env as unknown as Env),
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      APP_ORIGIN: "https://mail.tungjp.store,https://mail.tung.codes",
      CF_ACCOUNT_ID: HOST_ACC,
      MAIL_WORKER_NAME: "mail-vault",
      ENCRYPTION_MASTER_KEY: "v5-test-master-encryption-key-32bytes!",
      DODO_PAYMENTS_API_KEY: "dodo_test_key",
      DODO_PAYMENTS_WEBHOOK_SECRET: DODO_SECRET,
      DODO_PAYMENTS_ENV: "live",
      DODO_PRODUCT_PRO: "pdt_pro_v5",
      DODO_PRODUCT_TEAM: "pdt_team_v5",
      DODO_PRODUCT_AGENCY: "pdt_agency_v5",
      SEPAY_BANK_CODE: "MBBank",
      SEPAY_BANK_ACCOUNT: "0901234567",
      SEPAY_WEBHOOK_SECRET: "sepay_v5_secret",
    };
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const tbl of [
      "billing_webhook_events",
      "billing_invoices",
      "workspace_subscriptions",
      "workspace_usage_daily",
      "workspace_invitations",
      "workspace_members",
      "byoc_provisioning_events",
      "byoc_deployments",
      "byoc_domains",
      "byoc_connections",
      "fleet_nodes",
      "user_sessions",
      "auth_tokens",
      "oauth_states",
      "rate_limit_buckets",
    ]) {
      await DB.prepare(`DELETE FROM ${tbl}`).run();
    }
    await DB.prepare(`DELETE FROM workspaces`).run();
    await DB.prepare(`DELETE FROM users`).run();
  });

  it("blocks Google OAuth pre-account hijack by wiping unverified password and revoking prior sessions", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "victim@example.com", password: "AttackerPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(reg.status).toBe(201);
    const attackerToken = cookieFrom(reg);

    // Confirm attacker session currently works
    const beforeSess = await (
      await worker.fetch(req("/api/saas/session", { headers: { Cookie: `mv_session=${attackerToken}` } }), BASE_ENV, CTX)
    ).json<{ authenticated: boolean }>();
    expect(beforeSess.authenticated).toBe(true);

    // Victim signs in via Google OAuth with verified email
    await upsertGoogleSaasUser(DB, {
      email: "victim@example.com",
      googleSub: "gsub-victim-1",
      emailVerified: true,
      displayName: "Real Victim",
      avatarUrl: null,
      allowCreate: true,
    });

    // Attacker's prior session must be revoked
    const afterSess = await (
      await worker.fetch(req("/api/saas/session", { headers: { Cookie: `mv_session=${attackerToken}` } }), BASE_ENV, CTX)
    ).json<{ authenticated: boolean }>();
    expect(afterSess.authenticated).toBe(false);

    // Attacker's prior password must no longer work
    const badLogin = await worker.fetch(
      req("/api/saas/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: "victim@example.com", password: "AttackerPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(badLogin.status).toBe(401);

    // Unverified Google claim and mismatched google_sub are rejected
    await expect(
      upsertGoogleSaasUser(DB, { email: "victim@example.com", googleSub: "gsub-victim-1", emailVerified: false, displayName: null, avatarUrl: null, allowCreate: true }),
    ).rejects.toThrow();
    await expect(
      upsertGoogleSaasUser(DB, { email: "victim@example.com", googleSub: "gsub-other-999", emailVerified: true, displayName: null, avatarUrl: null, allowCreate: true }),
    ).rejects.toThrow();
  });

  it("prevents admin from demoting or removing workspace owner", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "owner@team.test", password: "OwnerPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const regBody = (await reg.json()) as { user: { id: string }; workspace: { id: string } };
    const { rawToken } = await createWorkspaceInvitation(DB, regBody.workspace.id, regBody.user.id, {
      email: "admin@team.test",
      role: "admin",
    });
    const accepted = await acceptWorkspaceInvitation(DB, rawToken, { password: "AdminPassword!1" });
    const adminSess = await createSaasSession(DB, { userId: accepted.user.id, workspaceId: regBody.workspace.id });
    const adminCookie = { Cookie: `mv_session=${encodeURIComponent(adminSess.token)}` };

    const demote = await worker.fetch(
      req(`/api/saas/workspace/members/${regBody.user.id}`, {
        method: "PATCH",
        headers: adminCookie,
        body: JSON.stringify({ role: "member" }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(demote.status).toBe(403);

    const remove = await worker.fetch(
      req(`/api/saas/workspace/members/${regBody.user.id}`, {
        method: "DELETE",
        headers: adminCookie,
      }),
      BASE_ENV,
      CTX,
    );
    expect(remove.status).toBe(403);
  });

  it("blocks SePay 252x cross-provider bypass and wrong accountNumber", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "buyer@shop.test", password: "BuyerPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = (await reg.json()) as { workspace: { id: string } };
    const cookie = { Cookie: `mv_session=${encodeURIComponent(cookieFrom(reg))}` };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://live.dodopayments.com/checkouts") {
        return Response.json({ session_id: "cks_1", checkout_url: "https://checkout.dodopayments.com/session/cks_1" });
      }
      return Response.json({ ok: true });
    });

    const chk = await worker.fetch(
      req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "dodo" }) }),
      BASE_ENV,
      CTX,
    );
    expect(chk.status).toBe(201);
    const inv = (await chk.json()) as { id: string; paymentCode: string | null };
    expect(inv.paymentCode).toBeNull();

    // Even if a legacy Dodo invoice somehow carried a payment_code, SePay 900 VND must NOT settle it
    await DB.prepare(`UPDATE billing_invoices SET payment_code = 'MVLEGACY9001' WHERE id = ?1`).bind(inv.id).run();
    const attack = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/sepay", {
        method: "POST",
        headers: { Authorization: "Apikey sepay_v5_secret", "content-type": "application/json" },
        body: JSON.stringify({
          id: 5001,
          accountNumber: "0901234567",
          content: "MVLEGACY9001",
          transferAmount: 900,
          transferType: "in",
        }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(attack.status).toBe(200);
    expect(await attack.json()).toMatchObject({ handled: false });
    const row = await DB.prepare(`SELECT status FROM billing_invoices WHERE id = ?1`).bind(inv.id).first<{ status: string }>();
    expect(row?.status).toBe("PENDING");

    // SePay invoice with wrong destination accountNumber must also be rejected
    const sepayChk = await (
      await worker.fetch(
        req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "sepay" }) }),
        BASE_ENV,
        CTX,
      )
    ).json<{ id: string; paymentCode: string; amountCents: number }>();
    const wrongAcc = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/sepay", {
        method: "POST",
        headers: { Authorization: "Apikey sepay_v5_secret", "content-type": "application/json" },
        body: JSON.stringify({
          id: 5002,
          accountNumber: "9999999999",
          content: sepayChk.paymentCode,
          transferAmount: sepayChk.amountCents,
          transferType: "in",
        }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(await wrongAcc.json()).toMatchObject({ handled: false });
    expect(workspace.id).toBeTruthy();
  });

  it("blocks billing webhooks missing auth headers before writing rate_limit_buckets", async () => {
    const res = await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "payment.succeeded" }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(res.status).toBe(401);
    const cnt = await DB.prepare(`SELECT COUNT(*) AS c FROM rate_limit_buckets`).first<{ c: number }>();
    expect(Number(cnt?.c ?? 0)).toBe(0);
  });

  it("uses Dodo change-plan for active subs, checks return_url, scopes cancel, and sweeps expired records", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "sub@corp.test", password: "SubPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = (await reg.json()) as { workspace: { id: string } };
    const cookie = { Cookie: `mv_session=${encodeURIComponent(cookieFrom(reg))}` };

    const calls: string[] = [];
    let capturedReturnUrl = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === "https://live.dodopayments.com/checkouts") {
        const b = JSON.parse(String(init?.body ?? "{}")) as { return_url?: string };
        capturedReturnUrl = b.return_url ?? "";
        return Response.json({ session_id: "cks_pro", checkout_url: "https://checkout.dodopayments.com/session/cks_pro" });
      }
      if (url === "https://live.dodopayments.com/subscriptions/sub_new/change-plan") {
        return Response.json({ next_billing_date: "2027-02-01T00:00:00.000Z" });
      }
      return Response.json({});
    });

    const proInv = await (
      await worker.fetch(
        req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "dodo" }) }),
        BASE_ENV,
        CTX,
      )
    ).json<{ id: string }>();
    expect(capturedReturnUrl.startsWith("https://mail.tung.codes/api/billing/return?invoice=")).toBe(true);

    // Out-of-order subscription.active arrives and activates sub_new
    const ts = String(Math.floor(Date.now() / 1000));
    const subActivePayload = JSON.stringify({
      type: "subscription.active",
      data: {
        subscription_id: "sub_new",
        product_id: "pdt_pro_v5",
        customer: { customer_id: "cus_new" },
        next_billing_date: "2027-01-15T00:00:00.000Z",
        metadata: { invoice_id: proInv.id, workspace_id: workspace.id, plan: "PRO" },
      },
    });
    const subSig = await standardWebhookSig(DODO_SECRET, "evt_sub_1", ts, subActivePayload);
    expect(
      (
        await worker.fetch(
          new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
            method: "POST",
            headers: { "content-type": "application/json", "webhook-id": "evt_sub_1", "webhook-timestamp": ts, "webhook-signature": subSig },
            body: subActivePayload,
          }),
          BASE_ENV,
          CTX,
        )
      ).status,
    ).toBe(200);

    // Upgrading PRO -> TEAM uses change-plan instead of opening a second /checkouts
    const chgRes = await worker.fetch(
      req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "TEAM", provider: "dodo" }) }),
      BASE_ENV,
      CTX,
    );
    expect(chgRes.status).toBe(201);
    expect(calls.filter((u) => u.endsWith("/checkouts"))).toHaveLength(1);
    expect(calls).toContain("https://live.dodopayments.com/subscriptions/sub_new/change-plan");

    // Stale cancellation webhook for an OLD subscription ID must NOT downgrade sub_new
    const oldCancel = JSON.stringify({
      type: "subscription.cancelled",
      data: { subscription_id: "sub_old_unrelated", metadata: { workspace_id: workspace.id } },
    });
    const oldSig = await standardWebhookSig(DODO_SECRET, "evt_cancel_old", ts, oldCancel);
    await worker.fetch(
      new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
        method: "POST",
        headers: { "content-type": "application/json", "webhook-id": "evt_cancel_old", "webhook-timestamp": ts, "webhook-signature": oldSig },
        body: oldCancel,
      }),
      BASE_ENV,
      CTX,
    );
    const stillTeam = await (await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX)).json<{ effectivePlan: string }>();
    expect(stillTeam.effectivePlan).toBe("TEAM");

    // Expire pending invoice and past-due ended subscription via sweepExpiredBilling
    const pastIso = new Date(Date.now() - 86_400_000 * 5).toISOString();
    await DB.prepare(
      `INSERT INTO billing_invoices (id, workspace_id, provider, plan, amount_cents, currency, status, expires_at, created_at)
       VALUES ('inv-exp-1', ?1, 'sepay', 'PRO', 229000, 'VND', 'PENDING', ?2, ?2)`,
    )
      .bind(workspace.id, pastIso)
      .run();
    await DB.prepare(
      `UPDATE workspace_subscriptions SET status = 'ACTIVE', current_period_end = ?2, cancel_at_period_end = 1 WHERE workspace_id = ?1`,
    )
      .bind(workspace.id, pastIso)
      .run();
    const swept = await sweepExpiredBilling(DB);
    expect(swept.expiredInvoices).toBeGreaterThanOrEqual(1);
    const expInv = await DB.prepare(`SELECT status FROM billing_invoices WHERE id = 'inv-exp-1'`).first<{ status: string }>();
    expect(expInv?.status).toBe("EXPIRED");
    const afterSweep = await (await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX)).json<{ effectivePlan: string }>();
    expect(afterSweep.effectivePlan).toBe("FREE");
  });

  it("blocks BYOC host-account escape, self-overwrite, and sends keep_bindings when omitting ownerAccessKey", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "tenant@byoc.test", password: "TenantPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = (await reg.json()) as { workspace: { id: string } };
    const hostMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/accounts?per_page")) return Response.json({ success: true, result: [{ id: HOST_ACC, name: "Host" }] });
      return Response.json({ success: true, result: [] });
    };

    // Non-owner SaaS user cannot connect to host CF_ACCOUNT_ID
    await expect(
      connectCustomerCloudflare(
        BASE_ENV,
        workspace.id,
        { apiToken: "cf_attacker_token_1234567890", storageMode: "MANAGED", accountId: HOST_ACC, isDataPlaneOwner: false },
        hostMock,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner deploying onto host account cannot overwrite control-plane `mail-vault`
    await expect(
      deployWorkerBundleToCustomer(
        BASE_ENV,
        workspace.id,
        { workerName: "mail-vault", r2BucketName: "mail-vault-storage", accountId: HOST_ACC, apiToken: "cf_owner_tok_1234567890" },
        hostMock,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Normal customer deploy without ownerAccessKey preserves secret_text via keep_bindings
    const custAcc = "dddddddddddddddddddddddddddddddd";
    let capturedMeta: Record<string, unknown> = {};
    const custMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/accounts?per_page")) return Response.json({ success: true, result: [{ id: custAcc, name: "Cust" }] });
      if (url.includes("/workers/scripts/") && init?.method === "PUT") {
        const fd = init.body as FormData;
        const meta = fd.get("metadata") as Blob;
        capturedMeta = JSON.parse(await meta.text()) as Record<string, unknown>;
        return Response.json({ success: true, result: { id: "mail-vault" } });
      }
      return Response.json({ success: true, result: [] });
    };
    await connectCustomerCloudflare(
      BASE_ENV,
      workspace.id,
      { apiToken: "cf_cust_tok_1234567890abcdef", storageMode: "MANAGED" },
      custMock,
    );
    await deployWorkerBundleToCustomer(
      BASE_ENV,
      workspace.id,
      { workerName: "mail-vault", r2BucketName: "mail-vault-storage" },
      custMock,
    );
    expect(capturedMeta.keep_bindings).toEqual(["secret_text"]);
  });

  it("enables Email Routing before deleting legacy MX and backs up deleted MX rows", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "mx@byoc.test", password: "MxPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = (await reg.json()) as { workspace: { id: string } };
    const accId = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const zoneId = "ffffffffffffffffffffffffffffffff";
    const order: string[] = [];
    const mock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const ok = (result: unknown, extra?: Record<string, unknown>) =>
        Response.json({ success: true, errors: [], messages: [], result, ...extra });
      if (url.includes("/accounts?per_page")) return ok([{ id: accId, name: "Cust" }]);
      if (url.includes("/zones?")) {
        return ok([{ id: zoneId, name: "mx.test", status: "active", type: "full", account: { id: accId } }], {
          result_info: { page: 1, per_page: 50, total_pages: 1, count: 1, total_count: 1 },
        });
      }
      if (url.endsWith(`/zones/${zoneId}`)) return ok({ id: zoneId, name: "mx.test", status: "active", type: "full", account: { id: accId } });
      if (url.includes("/dns_records") && method === "GET") {
        return ok([
          { id: "old-mx-1", type: "MX", name: "mx.test", content: "aspmx.l.google.com", priority: 1 },
          { id: "cf-mx-1", type: "MX", name: "mx.test", content: "route1.mx.cloudflare.net", priority: 69 },
        ]);
      }
      if (url.includes("/email/routing/enable") && method === "POST") {
        order.push("enable");
        return ok({ enabled: true });
      }
      if (url.includes("/dns_records/old-mx-1") && method === "DELETE") {
        order.push("delete-mx");
        return ok({ id: "old-mx-1" });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "GET") {
        return ok({ enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "PUT") return ok({ enabled: true });
      if (url.includes("/email/routing") && method === "GET") return ok({ enabled: false });
      if (url.includes("/email/sending")) return ok([]);
      return ok([]);
    };

    await connectCustomerCloudflare(BASE_ENV, workspace.id, { apiToken: "cf_mx_tok_1234567890abcdef", storageMode: "MANAGED" }, mock);
    await provisionCustomerByocStack(
      BASE_ENV,
      workspace.id,
      { zoneId, primaryLocal: "hi", provisionInfra: false, provisionDomain: true, allowTakeover: true },
      mock,
    );
    expect(order.indexOf("enable")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("delete-mx")).toBeGreaterThan(order.indexOf("enable"));
    const backup = await DB.prepare(`SELECT detail_json FROM byoc_provisioning_events WHERE workspace_id = ?1 LIMIT 1`)
      .bind(workspace.id)
      .first<{ detail_json: string }>();
    expect(backup?.detail_json ?? "").toContain("aspmx.l.google.com");
  });

  it("enforces DraftInputSchema nullables, domainsLimit on /provision, and fails closed on missing portal ticket secret", async () => {
    const parsed = DraftInputSchema.safeParse({
      id: "compose",
      fromAddress: null,
      to: null,
      cc: null,
      bcc: null,
      subject: "Hello",
      text: "Body",
      replyToMessageId: null,
    });
    expect(parsed.success).toBe(true);

    // Portal fails closed (503) in prod when no secret exists even if CF_ACCESS_AUD is set
    const domainId = crypto.randomUUID();
    const aliasId = crypto.randomUUID();
    await DB.prepare(`DELETE FROM portal_grants`).run();
    await DB.prepare(`DELETE FROM aliases`).run();
    await DB.prepare(`DELETE FROM domains`).run();
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
       VALUES (?1, '12345678901234567890123456789012', 'p.test', 'active', 'full', 'READY', 'ENABLED')`,
    )
      .bind(domainId)
      .run();
    await DB.prepare(`INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'otp', 'otp@p.test', 'ACTIVE')`)
      .bind(aliasId, domainId)
      .run();
    const token = "a".repeat(32);
    const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hashHex = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await DB.prepare(
      `INSERT INTO portal_grants (id, alias_id, token_hash, expires_at, max_views, views, created_at)
       VALUES ('g-1', ?1, ?2, '2099-01-01T00:00:00.000Z', 5, 0, ?3)`,
    )
      .bind(aliasId, hashHex, new Date().toISOString())
      .run();
    const noSecretEnv: Env = {
      ...BASE_ENV,
      PORTAL_TICKET_SECRET: undefined,
      ENCRYPTION_MASTER_KEY: undefined,
      VAPID_PRIVATE_KEY: undefined,
      CF_ACCESS_AUD: "public-aud-value-should-not-be-used",
    };
    const portalRes = await worker.fetch(new Request(`https://code.tungjp.store/c/${token}`), noSecretEnv, CTX);
    expect(portalRes.status).toBe(503);

    // domainsLimit enforced on POST /api/saas/cloudflare/provision
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "lim@byoc.test", password: "LimPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = (await reg.json()) as { workspace: { id: string } };
    const cookie = { Cookie: `mv_session=${encodeURIComponent(cookieFrom(reg))}` };
    await DB.prepare(
      `INSERT INTO byoc_connections (workspace_id, cf_account_id, storage_mode, token_hint, status, zone_id, primary_domain, last_verified_at, created_at, updated_at)
       VALUES (?1, '99999999999999999999999999999999', 'MANAGED', '••••1234', 'CONNECTED', '88888888888888888888888888888888', 'first.test', ?2, ?2, ?2)`,
    )
      .bind(workspace.id, new Date().toISOString())
      .run();
    const overLimit = await worker.fetch(
      req("/api/saas/cloudflare/provision", {
        method: "POST",
        headers: cookie,
        body: JSON.stringify({
          zoneId: "77777777777777777777777777777777",
          provisionInfra: false,
          provisionDomain: true,
        }),
      }),
      BASE_ENV,
      CTX,
    );
    expect(overLimit.status).toBe(402);
    expect(await overLimit.json()).toMatchObject({ error: { code: "PLAN_LIMIT_EXCEEDED" } });
    expect(H["x-mailvault"]).toBe("1");
  });
});
