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
import { checkPendingDodo, billingProvidersReadiness, createBillingCheckout, getWorkspaceBillingSummary, handleBillingReturn, processBillingWebhook, retryBillingInbox, sweepExpiredBilling } from "../../src/saas/billing";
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
      "billing_inbox",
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

  it("rolls back user creation and invitation consumption when the workspace downgrades", async () => {
    const response = await worker.fetch(req("/api/saas/auth/register", {
      method:"POST",body:JSON.stringify({email:"seat@example.test",password:"StrongPassword!2026"}),
    }),BASE_ENV,CTX);
    const {workspace,user} = await response.json<{workspace:{id:string};user:{id:string}}>();
    await DB.prepare("INSERT INTO workspace_subscriptions(workspace_id,plan,provider,status,updated_at) VALUES (?,'PRO','manual','ACTIVE',?)")
      .bind(workspace.id,new Date().toISOString()).run();
    const invite = (email:string) => createWorkspaceInvitation(DB,workspace.id,user.id,{email,role:"member"});
    await invite("a@example.test");
    const final = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => invite(`member${i}@example.test`)));
    expect(final.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(final.filter(r => r.status === "rejected" && r.reason.status === 402)).toHaveLength(49);
    const {rawToken} = await invite("a@example.test");
    await DB.prepare("UPDATE workspace_subscriptions SET plan='FREE' WHERE workspace_id=?").bind(workspace.id).run();
    await expect(acceptWorkspaceInvitation(DB,rawToken,{password:"AnExamplePassword!1"})).rejects.toMatchObject({status:402});
    expect(await DB.prepare("SELECT id FROM users WHERE email='a@example.test'").first()).toBeNull();
    await DB.prepare("UPDATE workspace_subscriptions SET plan='PRO' WHERE workspace_id=?").bind(workspace.id).run();
    await acceptWorkspaceInvitation(DB,rawToken,{password:"AnExamplePassword!1"});
    await expect(acceptWorkspaceInvitation(DB,rawToken,{})).rejects.toMatchObject({status:400});
  });

  it("replays verified SePay receipts after an interrupted batch and grants one period", async () => {
    const reg = await worker.fetch(req("/api/saas/auth/register", {
      method:"POST",body:JSON.stringify({email:"retry@example.test",password:"StrongPassword!2026"}),
    }),BASE_ENV,CTX);
    const {workspace} = await reg.json<{workspace:{id:string}}>();
    const stamp = new Date().toISOString();
    await DB.prepare(`INSERT INTO billing_invoices(id,workspace_id,provider,plan,amount_cents,currency,status,payment_code,created_at)
      VALUES ('test-pay',?,'sepay','PRO',229000,'VND','PENDING','MV1234567890',?)`).bind(workspace.id,stamp).run();
    const post = (id:number,amount=229000) => processBillingWebhook(BASE_ENV,"sepay",
      new Headers({authorization:"Apikey sepay_v5_secret"}),JSON.stringify({
        id,accountNumber:"0901234567",content:"MV1234567890",transferType:"in",transferAmount:amount,
      }));
    expect((await post(1,228999)).handled).toBe(false);
    expect((await post(2,229001)).handled).toBe(false);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM billing_inbox WHERE state='REVIEW'").first("n")).toBe(2);
    await DB.prepare(`CREATE TRIGGER block_effect BEFORE INSERT ON billing_effects
      BEGIN SELECT RAISE(ABORT,'test interrupted payment'); END`).run();
    try {
      await expect(post(3)).rejects.toThrow("test interrupted payment");
    } finally {
      await DB.prepare("DROP TRIGGER block_effect").run();
    }
    const pending = await DB.prepare("SELECT state,envelope FROM billing_inbox WHERE event_id='3'").first<{state:string;envelope:string}>();
    expect(pending?.state).toBe("PENDING");
    expect(pending?.envelope).not.toContain("MV1234567890");
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id='test-pay'").first("status")).toBe("PENDING");
    await DB.prepare("UPDATE billing_inbox SET retry_at='2000-01-01' WHERE event_id='3'").run();
    await Promise.all([retryBillingInbox(BASE_ENV),retryBillingInbox(BASE_ENV)]);
    expect((await post(3)).handled).toBe(false);
    expect((await post(4)).handled).toBe(false);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM billing_effects WHERE workspace_id=?").bind(workspace.id).first("n")).toBe(1);
    expect(await DB.prepare("SELECT plan,last_invoice_id FROM workspace_subscriptions WHERE workspace_id=?").bind(workspace.id).first())
      .toEqual({plan:"PRO",last_invoice_id:"test-pay"});
    expect(await DB.prepare("SELECT state,envelope FROM billing_inbox WHERE event_id='3'").first()).toEqual({state:"DONE",envelope:null});
    expect((await worker.fetch(req("/api/billing/revisions?plan=PRO",{headers:{Cookie:`mv_session=${cookieFrom(reg)}`}}),BASE_ENV,CTX)).status).toBe(403);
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
    await DB.prepare(`INSERT INTO workspace_subscriptions(workspace_id, plan, provider, status, updated_at)
      VALUES (?1, 'PRO', 'manual', 'ACTIVE', ?2) ON CONFLICT(workspace_id) DO UPDATE SET plan='PRO'`)
      .bind(regBody.workspace.id, new Date().toISOString()).run();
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
    const { workspace, user } = await reg.json<{ workspace: { id:string }; user: { id:string } }>();
    await DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(new Date().toISOString(),user.id).run();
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

    await DB.prepare("UPDATE billing_invoices SET expires_at=NULL WHERE id=?").bind(inv.id).run();
    const reviewSummary = async () => {
      const res = await worker.fetch(req("/api/billing/review", { headers: cookie }),
        { ...BASE_ENV, ALLOWED_EMAILS: "buyer@shop.test" }, CTX);
      expect(res.status).toBe(200);
      const report = await res.json<{ pendingDodo: unknown }>();
      expect(JSON.stringify(report)).not.toMatch(/cks_1|buyer@shop|checkout_url/);
      return report.pendingDodo;
    };
    expect(await reviewSummary()).toEqual({ invoices: 1, workspaces: 1, missingExpiry: 1, multiple: 0 });
    const legacy = await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX);
    expect(await legacy.json()).toMatchObject({ checkoutReview: true, invoices: [{ checkoutUrl: null, qrUrl: null }] });
    const replay = await worker.fetch(req("/api/billing/checkout", {
      method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "dodo" }),
    }), BASE_ENV, CTX);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: "CHECKOUT_REVIEW" } });
    await DB.prepare("UPDATE billing_invoices SET expires_at='2099-01-01' WHERE id=?").bind(inv.id).run();
    await DB.prepare(`INSERT INTO billing_invoices(id,workspace_id,provider,plan,amount_cents,currency,status,created_at,expires_at)
      VALUES('second-legacy',?,'dodo','TEAM',2900,'USD','PENDING',?,'2099-01-01')`)
      .bind(workspace.id, new Date().toISOString()).run();
    const multiple = await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX);
    expect(await reviewSummary()).toEqual({ invoices: 2, workspaces: 1, missingExpiry: 0, multiple: 1 });
    expect(await multiple.json()).toMatchObject({ checkoutReview: true, invoices: [{ checkoutUrl: null }, { checkoutUrl: null }] });
    await DB.prepare("UPDATE billing_invoices SET status='EXPIRED' WHERE id='second-legacy'").run();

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

    const second = await worker.fetch(req("/api/billing/checkout", {
      method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "sepay" }),
    }), BASE_ENV, CTX);
    expect(second.status).toBe(409);
    await DB.prepare("UPDATE billing_invoices SET expires_at='2000-01-01' WHERE id=?").bind(inv.id).run();

    // SePay invoice with wrong destination accountNumber must also be rejected
    const sepayChk = await (
      await worker.fetch(
        req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "PRO", provider: "sepay" }) }),
        BASE_ENV,
        CTX,
      )
    ).json<{ id: string; paymentCode: string; amountCents: number }>();
    expect(sepayChk.paymentCode).toMatch(/^MV[A-Z0-9]{10}$/);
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

  it("recovers a missed webhook in Dodo test mode only with matching payment details",async()=>{
    const env:Env={...BASE_ENV,ENVIRONMENT:"staging"};
    expect(billingProvidersReadiness(env)).toEqual({dodo:true,sepay:false});
    const disabled = await worker.fetch(req("/api/billing/webhooks/sepay", {
      method:"POST", headers:{authorization:"Apikey sepay_v5_secret"}, body:"{}",
    }),env,CTX);
    expect(disabled.status).toBe(404);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM billing_inbox").first("n")).toBe(0);
    const reg=await worker.fetch(req("/api/saas/auth/register",{
      method:"POST",body:JSON.stringify({email:"stage@corp.test",password:"SubPassword!1"}),
    }),env,CTX);
    const {workspace}=await reg.json<{workspace:{id:string}}>();
    await DB.prepare(`INSERT INTO billing_invoices(id,workspace_id,provider,plan,currency,amount_cents,provider_ref,status,created_at,expires_at)
      VALUES('stage-inv',?,'dodo','PRO','USD',900,'checkout123','PENDING','2026-01-01','2099-01-01')`).bind(workspace.id).run();
    const calls:string[]=[];
    let matched=false;
    vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
      const url=String(input);
      calls.push(url);
      if(url.endsWith("/checkouts/checkout123")) return Response.json({payment_id:"pay_stage",payment_status:"succeeded"});
      if(url.endsWith("/subscriptions/sub_stage")) return Response.json({
        subscription_id:"sub_stage", product_id:"pdt_pro_v5", customer:{customer_id:"cus_stage"}, currency:"USD",
        next_billing_date:"2099-02-01T00:00:00Z", status:"active", quantity:1,
        metadata:{workspace_id:workspace.id,invoice_id:"stage-inv"},
      });
      return Response.json({status:"succeeded",payment_id:"pay_stage",total_amount:900,currency:"USD",
        product_cart:[], subscription_ids:["sub_stage"],subscription_id:"sub_stage",customer:{customer_id:"cus_stage"},
        metadata:{workspace_id:matched ? workspace.id : "wrong",invoice_id:"stage-inv"}});
    });
    await DB.prepare("UPDATE billing_invoices SET expires_at='not-a-date' WHERE id='stage-inv'").run();
    await checkPendingDodo(env);
    expect(calls).toHaveLength(0);
    await DB.prepare("UPDATE billing_invoices SET expires_at='2099-01-01' WHERE id='stage-inv'").run();
    await checkPendingDodo(env);
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id='stage-inv'").first("status")).toBe("PENDING");
    matched=true;
    await DB.prepare("UPDATE billing_invoices SET last_checked_at=NULL WHERE id='stage-inv'").run();
    await checkPendingDodo(env);
    await checkPendingDodo(env);
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)).toBe("https://test.dodopayments.com/subscriptions/sub_stage");
    expect(calls.every(url=>url.startsWith("https://test.dodopayments.com/"))).toBe(true);
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id='stage-inv'").first("status")).toBe("PAID");
    const ts = String(Math.floor(Date.now()/1000));
    const refund = JSON.stringify({ type:"refund.succeeded", data:{
      payment_id:"pay_stage", refund_id:"full_stage", amount:900, currency:"USD", is_partial:false,
    }});
    const headers = new Headers({"webhook-id":"full_stage","webhook-timestamp":ts,
      "webhook-signature":await standardWebhookSig(DODO_SECRET,"full_stage",ts,refund)});
    expect((await processBillingWebhook(env,"dodo",headers,refund)).handled).toBe(true);
    expect((await processBillingWebhook(env,"dodo",headers,refund)).handled).toBe(false);
    expect(await DB.prepare("SELECT plan FROM workspace_subscriptions WHERE workspace_id=?").bind(workspace.id).first("plan")).toBe("FREE");
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id='stage-inv'").first("status")).toBe("REFUNDED");
  });

  it("keeps an indeterminate Dodo checkout in review after transport failure", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "checkout-retry@corp.test", password: "SubPassword!1" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace } = await reg.json<{ workspace: { id: string } }>();
    await expect(
      createBillingCheckout(BASE_ENV, workspace.id, "checkout-retry@corp.test", {
        plan: "PRO",
        provider: "dodo",
      }, { fetchImpl: async () => { throw new Error("offline"); } }),
    ).rejects.toMatchObject({ status: 502, code: "DODO_UNAVAILABLE" });
    expect(
      await DB.prepare("SELECT status,provider_ref,checkout_url FROM billing_invoices WHERE workspace_id=?")
        .bind(workspace.id).first(),
    ).toEqual({ status: "PENDING", provider_ref: null, checkout_url: null });
    const fetchImpl = vi.fn(async () => Response.json({ checkout_url: "https://checkout.test/incomplete" }));
    const checkout = () => createBillingCheckout(BASE_ENV, workspace.id, "checkout-retry@corp.test", {
      plan: "PRO", provider: "dodo", idempotencyKey: "retry-test",
    }, { fetchImpl });
    const summary = await getWorkspaceBillingSummary(BASE_ENV, workspace.id);
    expect(summary).toMatchObject({ checkoutReview: true, invoices: [{ checkoutUrl: null }] });
    await Promise.all([checkout(), checkout()].map(req =>
      expect(req).rejects.toMatchObject({ status: 409, code: "CHECKOUT_REVIEW" })));
    expect(fetchImpl).not.toHaveBeenCalled();

    await DB.prepare("UPDATE billing_invoices SET expires_at='2000-01-01' WHERE workspace_id=?").bind(workspace.id).run();
    await expect(checkout()).rejects.toMatchObject({ status: 502, code: "DODO_CHECKOUT_FAILED" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await getWorkspaceBillingSummary(BASE_ENV, workspace.id)).toMatchObject({
      checkoutReview: true, invoices: [{ checkoutUrl: null, providerRef: null }, { checkoutUrl: null }],
    });
  });

  it("does not reconcile public returns without an authorized owner and preserves owner reconciliation", async () => {
    const reg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        body: JSON.stringify({ email: "return-owner@corp.test", password: "ReturnOwner!2026" }),
      }),
      BASE_ENV,
      CTX,
    );
    const { workspace, user } = await reg.json<{ workspace: { id: string }; user: { id: string } }>();
    const ownerCookie = { Cookie: `mv_session=${encodeURIComponent(cookieFrom(reg))}` };
    const invoiceId = "return-security-invoice";
    await DB.prepare(`INSERT INTO billing_invoices
      (id,workspace_id,provider,plan,amount_cents,currency,status,provider_ref,checkout_url,created_at,expires_at)
      VALUES (?1,?2,'dodo','PRO',900,'USD','PENDING','cks_return',?3,?4,'2099-01-01')`)
      .bind(invoiceId, workspace.id, "https://checkout.dodopayments.com/session/cks_return", new Date().toISOString())
      .run();
    await DB.prepare(`INSERT INTO workspace_subscriptions(workspace_id,plan,provider,status,updated_at)
      VALUES (?,'PRO','manual','ACTIVE',?)`).bind(workspace.id,new Date().toISOString()).run();

    const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ payment_status: "failed" }));
    const returnUrl = `https://mail.tung.codes/api/billing/return?invoice=${invoiceId}`;
    const anonymous = await worker.fetch(new Request(returnUrl), BASE_ENV, CTX);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toContain("result=pending");
    expect(provider).not.toHaveBeenCalled();

    const wrongWorkspace = await handleBillingReturn(BASE_ENV, returnUrl, "workspace-wrong");
    expect(wrongWorkspace).toContain("result=pending");
    expect(provider).not.toHaveBeenCalled();

    const invite = await createWorkspaceInvitation(DB, workspace.id, user.id, {
      email: "return-member@corp.test",
      role: "member",
    });
    const accepted = await acceptWorkspaceInvitation(DB, invite.rawToken, { password: "ReturnMember!2026" });
    const memberSession = await createSaasSession(DB, {
      userId: accepted.user.id,
      workspaceId: workspace.id,
    });
    const member = await worker.fetch(
      req(`/api/billing/return?invoice=${invoiceId}`, {
        headers: { Cookie: `mv_session=${encodeURIComponent(memberSession.token)}` },
      }),
      BASE_ENV,
      CTX,
    );
    expect(member.status).toBe(302);
    expect(member.headers.get("location")).toContain("result=pending");
    expect(provider).not.toHaveBeenCalled();

    const unverified = await worker.fetch(
      req(`/api/billing/return?invoice=${invoiceId}`, { headers: ownerCookie }),
      BASE_ENV,
      CTX,
    );
    expect(unverified.status).toBe(302);
    expect(unverified.headers.get("location")).toContain("result=pending");
    expect(provider).not.toHaveBeenCalled();
    const hidden = await worker.fetch(req("/api/billing/status", { headers: ownerCookie }), BASE_ENV, CTX);
    expect(await hidden.json()).toMatchObject({ invoices: [], pendingChangeUrl: null, canCancel: false, hasCustomerPortal: false });
    for (const path of [`invoices/${invoiceId}/sync`, "cancel", "portal"]) {
      const response = await worker.fetch(
        req(`/api/billing/${path}`, { method: "POST", headers: ownerCookie }), BASE_ENV, CTX,
      );
      expect(response.status).toBe(403);
    }
    expect(provider).not.toHaveBeenCalled();
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id=?").bind(invoiceId).first("status"))
      .toBe("PENDING");

    await DB.prepare("UPDATE users SET email_verified_at=?1 WHERE id=?2")
      .bind(new Date().toISOString(), user.id)
      .run();
    provider.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/checkouts/cks_return")) {
        return Response.json({ payment_status: "succeeded", payment_id: "pay_return" });
      }
      if (url.endsWith("/payments/pay_return")) {
        return Response.json({
          status: "succeeded",
          payment_id: "pay_return",
          total_amount: 900,
          currency: "USD",
          product_id: "pdt_pro_v5",
          metadata: { invoice_id: invoiceId, workspace_id: workspace.id },
          customer: { customer_id: "cus_return" },
          subscription_id: "sub_return",
          next_billing_date: "2099-02-01T00:00:00Z",
        });
      }
      return Response.json({});
    });
    const owner = await worker.fetch(
      req(`/api/billing/return?invoice=${invoiceId}`, { headers: ownerCookie }),
      BASE_ENV,
      CTX,
    );
    expect(owner.status).toBe(302);
    expect(owner.headers.get("location")).toContain("result=succeeded");
    expect(provider).toHaveBeenCalledTimes(2);
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id=?").bind(invoiceId).first("status"))
      .toBe("PAID");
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
    const { workspace, user } = await reg.json<{ workspace: { id:string }; user: { id:string } }>();
    await DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(new Date().toISOString(),user.id).run();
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

    async function webhook(id: string, type: string, data: object, timestamp = new Date().toISOString()) {
      const body = JSON.stringify({ type, data, timestamp });
      return processBillingWebhook(BASE_ENV, "dodo", new Headers({
        "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": await standardWebhookSig(DODO_SECRET, id, ts, body),
      }), body);
    }
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id=?").bind(proInv.id).first("status")).toBe("PENDING");
    const paid = { total_amount: 891, currency: "USD", tax: 81,
      discounts: [{type:"percentage",amount:1000,discount_id:"d1"}], subscription_id: "sub_new", payment_id: "pay_old", product_id: "pdt_pro_v5",
      metadata: { invoice_id: proInv.id, workspace_id: workspace.id } };
    expect((await webhook("evt_short","payment.succeeded",{...paid,total_amount:890})).handled).toBe(false);
    expect(await DB.prepare("SELECT review_reason FROM billing_inbox WHERE event_id='evt_short'").first("review_reason")).toBe("UNDERPAID");
    expect((await webhook("evt_paid", "payment.succeeded", paid)).handled).toBe(true);
    await DB.prepare("UPDATE billing_inbox SET retry_at='2000-01-01' WHERE event_id='evt_sub_1'").run();
    await retryBillingInbox(BASE_ENV);
    expect(await DB.prepare("SELECT charged_amount,tax_amount,discount_amount FROM billing_invoices WHERE id=?").bind(proInv.id).first())
      .toEqual({charged_amount:891,tax_amount:81,discount_amount:90});
    const reviewUrl = "/api/billing/review";
    const operator:Env = {...BASE_ENV, ALLOWED_EMAILS:"sub@corp.test"};
    const list = (env: Env) => worker.fetch(req(reviewUrl,{headers:cookie}),env,CTX);
    expect((await list(BASE_ENV)).status).toBe(403);
    const response = await list(operator);
    expect(response.status).toBe(200);
    const review = await response.json<{items:unknown[]}>();
    expect(review.items).toMatchObject([{eventId:"evt_short",amount:890,expected:900,reason:"UNDERPAID"}]);
    expect(JSON.stringify(review)).not.toMatch(/envelope|customer_id|pay_old/);
    const resolve = (action:string,revision:number,env=operator) => worker.fetch(req(reviewUrl,{
      method:"POST",headers:cookie,body:JSON.stringify({action,revision,ticket:"OPS-100",provider:"dodo",eventId:"evt_short"}),
    }),env,CTX);
    expect((await resolve("close",0,BASE_ENV)).status).toBe(403);
    expect((await resolve("paid",0)).status).toBe(400);
    expect((await resolve("retry",0)).status).toBe(200);
    await retryBillingInbox(operator);
    expect((await resolve("close",0)).status).toBe(409);
    const closing = await Promise.all([resolve("close",1), resolve("close",1)]);
    expect(closing.map(r=>r.status).sort()).toEqual([200,409]);
    expect(await DB.prepare("SELECT state,envelope FROM billing_inbox WHERE event_id='evt_short'").first()).toEqual({state:"DONE",envelope:null});
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM billing_review_log WHERE event_id='evt_short'").first("n")).toBe(2);
    const partial = {payment_id:"pay_old",refund_id:"rf1",amount:200,is_partial:true,currency:"USD"};
    expect((await webhook("evt_part","refund.succeeded",partial)).handled).toBe(true);
    expect((await webhook("evt_dup","refund.succeeded",partial)).handled).toBe(false);
    expect((await webhook("evt_bad","refund.succeeded",{...partial,refund_id:"rf2",amount:692})).handled).toBe(false);
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id=?").bind(proInv.id).first("status")).toBe("PAID");
    expect((await webhook("evt_paid", "payment.succeeded", paid)).handled).toBe(false);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM billing_effects WHERE workspace_id=?").bind(workspace.id).first("n")).toBe(1);

    // Replacing an expired intent must not revive its old payment link.
    await DB.prepare(`INSERT INTO billing_checkout_intents
      (workspace_id,id,plan,provider,created_at,expires_at,checkout_url)
      VALUES (?,'stale','AGENCY','dodo','2000-01-01','2000-01-02','https://checkout.test/stale')`)
      .bind(workspace.id).run();
    // Upgrading PRO -> TEAM uses change-plan instead of opening a second /checkouts
    const chgRes = await worker.fetch(
      req("/api/billing/checkout", { method: "POST", headers: cookie, body: JSON.stringify({ plan: "TEAM", provider: "dodo" }) }),
      BASE_ENV,
      CTX,
    );
    expect(chgRes.status).toBe(202);
    expect(await chgRes.json()).toEqual({ mode: "pending_change", plan: "TEAM" });
    const pending = await (await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX))
      .json<{ effectivePlan: string; invoices: unknown[] }>();
    expect(pending.effectivePlan).toBe("PRO");
    expect(pending).toMatchObject({pendingChange:"TEAM", pendingChangeUrl:null, invoices:[{ checkoutUrl:null }]});
    expect(pending.invoices).toHaveLength(1);

    const confirmed = JSON.stringify({
      type: "subscription.plan_changed",
      data: { subscription_id: "sub_new", product_id: "pdt_team_v5", next_billing_date: "2027-02-01T00:00:00.000Z" },
    });
    const sig = await standardWebhookSig(DODO_SECRET, "evt_changed", ts, confirmed);
    const changed = await worker.fetch(new Request("https://mail.tung.codes/api/billing/webhooks/dodo", {
      method: "POST",
      headers: { "content-type": "application/json", "webhook-id": "evt_changed", "webhook-timestamp": ts, "webhook-signature": sig },
      body: confirmed,
    }), BASE_ENV, CTX);
    expect(changed.status).toBe(200);
    expect(calls.filter((u) => u.endsWith("/checkouts"))).toHaveLength(1);
    expect(calls).toContain("https://live.dodopayments.com/subscriptions/sub_new/change-plan");

    expect((await webhook("evt_changed", "subscription.plan_changed", JSON.parse(confirmed).data)).handled).toBe(false);
    expect((await webhook("evt_before", "subscription.cancelled", { subscription_id: "sub_new" }, "2025-01-01T00:00:00Z")).handled).toBe(false);
    expect((await webhook("evt_renew", "subscription.renewed", {
      subscription_id: "sub_new", product_id: "pdt_team_v5", next_billing_date: "2027-03-01T00:00:00Z",
    })).handled).toBe(true);
    expect((await webhook("evt_refund", "refund.succeeded", { ...partial,refund_id:"rf3",amount:691 })).handled).toBe(true);
    expect(await DB.prepare("SELECT status FROM billing_invoices WHERE id=?").bind(proInv.id).first("status")).toBe("REFUNDED");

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

    await DB.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?")
      .bind(workspace.id, user.id).run();
    const limited = await worker.fetch(req("/api/billing/status", { headers: cookie }), BASE_ENV, CTX);
    expect(await limited.json()).toMatchObject({ effectivePlan: "TEAM", invoices: [], sepayBank: null,
      pendingChangeUrl: null, hasCustomerPortal: false, canCancel: false });
    // Legacy rows without grace_until still receive the same 72 hours as the runtime resolver.
    const end = Date.now() - 86_400_000;
    await DB.prepare(
      `UPDATE workspace_subscriptions SET status = 'PAST_DUE', current_period_end = ?2, grace_until = NULL WHERE workspace_id = ?1`,
    ).bind(workspace.id, new Date(end).toISOString()).run();
    expect((await sweepExpiredBilling(DB, end + 3 * 86_400_000 - 1)).downgradedWorkspaces).toBe(0);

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
    expect(swept.downgradedWorkspaces).toBe(1);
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
    const { workspace, user } = await reg.json<{ workspace: { id:string }; user: { id:string } }>();
    await DB.prepare("UPDATE users SET email_verified_at=? WHERE id=?").bind(new Date().toISOString(),user.id).run();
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
