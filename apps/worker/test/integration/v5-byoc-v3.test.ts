import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import { ByocExpressSetupInputSchema } from "@mailvault/shared";
import worker from "../../src/index";
import {
  buildCloudflareTokenGuide,
  checkByocProbe,
  connectCustomerCloudflare,
  createCustomerZone,
  disconnectByoc,
  expressSetupCustomerByoc,
  getByocConnectionSummary,
  inspectCustomerCloudflare,
  preflightCustomerZone,
  runByocDeploymentStep,
  sendByocProbe,
} from "../../src/saas/byoc";
import {
  completeCloudflareOAuth,
  getValidByocToken,
  startCloudflareOAuth,
} from "../../src/saas/cf-oauth";
import { completeGoogleOAuth, startGoogleOAuth } from "../../src/saas/google-oauth";
import { nowIso } from "../../src/lib/util";
import { getTestBindings, type TestBindings } from "./_mf";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ORIGIN = "https://mail.tung.codes";
const ACC_ID = "11111111222222223333333344444444";
const ZONE_ID = "55555555666666667777777788888888";

function makeReq(path: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    ...init,
    headers: {
      origin: ORIGIN,
      "x-mailvault": "1",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function cookieVal(res: Response, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${escaped}=([^;]+)`).exec(res.headers.get("set-cookie") ?? "");
  return m?.[1] ? decodeURIComponent(m[1]) : "";
}

function cfOk(result: unknown, extra?: Record<string, unknown>): Response {
  return Response.json({ success: true, errors: [], messages: [], result, ...extra });
}

function cfErr(status: number, message: string): Response {
  return Response.json({ success: false, errors: [{ message }], messages: [], result: null }, { status });
}

async function createWorkspaceUser(env: Env, db: D1Database, email: string) {
  const reg = await worker.fetch(
    makeReq("/api/saas/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password: "StrongPassword!2026" }),
    }),
    env,
    CTX,
  );
  expect(reg.status).toBe(201);
  const body = (await reg.json()) as { user: { id: string }; workspace: { id: string } };
  await db
    .prepare(`UPDATE users SET email_verified_at = ?1 WHERE id = ?2`)
    .bind(nowIso(), body.user.id)
    .run();
  const sess = cookieVal(reg, "mv_session");
  return {
    userId: body.user.id,
    workspaceId: body.workspace.id,
    cookieHeader: { Cookie: `mv_session=${encodeURIComponent(sess)}` },
  };
}

describe("v5 Phase 4 — BYOC Engine v3, Token Guide, Cloudflare OAuth PKCE & Resumable Setup", () => {
  it("requires explicit opt-in for the welcome email, including omitted setup input", () => {
    expect(ByocExpressSetupInputSchema.parse({}).sendTestEmail).toBe(false);
    expect(ByocExpressSetupInputSchema.parse({ sendTestEmail: true }).sendTestEmail).toBe(true);
    expect(ByocExpressSetupInputSchema.parse({ sendTestEmail: false }).sendTestEmail).toBe(false);
  });

  let bindings: TestBindings;
  let DB: D1Database;
  let ENV: Env;

  beforeAll(async () => {
    bindings = await getTestBindings();
    DB = bindings.db;
    ENV = {
      ...bindings.env,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      APP_ORIGIN: "https://mail.tung.codes",
      AUTH_EMAIL_FROM: "noreply@send.tung.codes",
      ENCRYPTION_MASTER_KEY: "v5-byoc-v3-master-encryption-key-32b!",
      CLOUDFLARE_OAUTH_CLIENT_ID: "cf-oauth-client-test",
      CLOUDFLARE_OAUTH_CLIENT_SECRET: "cf-oauth-secret-test",
      GOOGLE_CLIENT_ID: "google-client-v3",
      GOOGLE_CLIENT_SECRET: "google-secret-v3",
    };
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await bindings.dispose();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const tbl of [
      "byoc_provisioning_events",
      "byoc_deployments",
      "byoc_domains",
      "byoc_connections",
      "fleet_nodes",
      "workspace_usage_daily",
      "workspace_subscriptions",
      "workspace_members",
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

  it("does not persist a welcome recipient for an inactive Cloudflare zone", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "inactive-zone@example.com");
    const pendingFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/user/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Pending CF" }]);
      if (url.includes("/zones?")) {
        return cfOk(
          [{ id: ZONE_ID, name: "pending.example", status: "pending", type: "full", account: { id: ACC_ID } }],
          { result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 } },
        );
      }
      return cfOk([]);
    };

    const started = await expressSetupCustomerByoc(
      ENV,
      workspaceId,
      {
        ...ByocExpressSetupInputSchema.parse({}),
        apiToken: "cf_pending_zone_token_1234567890",
        sendTestEmail: true,
        actorEmailVerified: true,
        resumable: true,
      },
      pendingFetch,
    );

    const row = await DB
      .prepare(`SELECT config_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ config_json: string }>();
    expect(JSON.parse(row!.config_json).welcomeRecipient).toBeNull();
  });

  it("keeps initial takeover approvals through setup and consumes each at its own step", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "takeover-flags@example.com");
    let deleted = 0;
    let catchAllWrites = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Flags CF" }]);
      if (url.includes("/zones?")) {
        return cfOk([{ id: ZONE_ID, name: "flags.example", status: "active", type: "full", account: { id: ACC_ID } }]);
      }
      if (url.includes("/d1/database") && url.endsWith("/query")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql?: string };
        return cfOk([{ success: true, results: body.sql?.includes("RETURNING status") ? [{ status: "ACTIVE" }] : [] }]);
      }
      if (url.includes("/d1/database") && method === "POST") return cfOk({ uuid: "d1-flags" });
      if (url.includes("/r2/buckets")) return cfOk({ buckets: [] });
      if (url.includes("/workers/subdomain")) return cfOk({ subdomain: "flags-cf" });
      if (url.includes("/workers/scripts/")) return cfOk({ id: "mail-vault" });
      if (url.includes("/workers/domains")) return cfOk({});
      if (url.includes("/dns_records/old") && method === "DELETE") {
        deleted++;
        return cfOk({ id: "old" });
      }
      if (url.includes("/dns_records")) return cfOk([
        { id: "old", type: "CNAME", name: "mail.flags.example", content: "old.example" },
      ]);
      if (url.includes("/email/routing/rules/catch_all")) {
        if (method === "PUT") catchAllWrites++;
        return cfOk({ enabled: true, actions: [{ type: "worker", value: ["other-worker"] }] });
      }
      if (url.includes("/email/routing")) return cfOk({ enabled: true });
      return cfOk([]);
    };

    const started = await expressSetupCustomerByoc(
      ENV,
      workspaceId,
      {
        ...ByocExpressSetupInputSchema.parse({}),
        apiToken: "cf_takeover_flags_token_1234567890",
        allowTakeover: true,
        allowCustomDomainTakeover: true,
        enableSending: false,
        resumable: true,
      },
      mockFetch,
    );

    const next = () => runByocDeploymentStep(ENV, workspaceId, started.deploymentId, {
      allowTakeover: false, allowCustomDomainTakeover: false,
    }, mockFetch);
    const config = async () => JSON.parse((await DB
      .prepare(`SELECT config_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<string>("config_json"))!);
    for (let i = 0; i < 4; i++) await next();
    expect(await config()).toMatchObject({ allowTakeover: true, allowCustomDomainTakeover: true });
    await next();
    expect(deleted).toBe(1);
    expect(catchAllWrites).toBe(0);
    expect(await config()).toMatchObject({ allowTakeover: true, allowCustomDomainTakeover: false });
    await next();
    expect(catchAllWrites).toBe(1);
    expect(await config()).toMatchObject({ allowTakeover: false, allowCustomDomainTakeover: false });
  });

  it("builds localized EN/VI token guides with template URLs, zone_settings & email_sending, and no Vectorize", () => {
    const viGuide = buildCloudflareTokenGuide({ oauthAvailable: false });
    const enGuide = buildCloudflareTokenGuide({ lang: "en", oauthAvailable: true });

    expect(enGuide.oauthAvailable).toBe(true);
    expect(viGuide.oauthAvailable).toBe(false);
    expect(enGuide.dashboardUrl).toBe(enGuide.templates.user.full);
    expect(enGuide.templates.user.free).toContain("https://dash.cloudflare.com/profile/api-tokens?");
    expect(enGuide.templates.account.free).toContain("https://dash.cloudflare.com/?to=/:account/api-tokens&");

    const freePerms = JSON.parse(
      new URL(enGuide.templates.user.free).searchParams.get("permissionGroupKeys") ?? "[]",
    ) as Array<{ key: string; type: string }>;
    const fullPerms = JSON.parse(
      new URL(enGuide.templates.user.full).searchParams.get("permissionGroupKeys") ?? "[]",
    ) as Array<{ key: string; type: string }>;

    expect(freePerms.map((p) => `${p.key}:${p.type}`)).toEqual([
      "account_settings:read",
      "d1:edit",
      "workers_scripts:edit",
      "zone:edit",
      "zone_settings:edit",
      "dns:edit",
      "email_routing:edit",
      "email_routing_addresses:edit",
    ]);
    expect(fullPerms.map((p) => `${p.key}:${p.type}`)).toEqual(
      expect.arrayContaining([
        "workers_r2:edit",
        "email_sending:edit",
        "queues:edit",
        "notifications:edit",
        "event_subscriptions:edit",
      ]),
    );

    expect(enGuide.zonePermissions.some((p) => p.includes("Zone -> Zone Settings -> Edit"))).toBe(true);
    expect(enGuide.accountPermissions.some((p) => p.includes("Account -> Email Sending -> Edit"))).toBe(true);
    expect(enGuide.zonePermissions.some((p) => p.includes("Email Sending"))).toBe(false);
    expect(JSON.stringify(enGuide).toLowerCase()).not.toContain("vectorize");
    expect(JSON.stringify(viGuide).toLowerCase()).not.toContain("vectorize");
    expect(viGuide.notes[0]).not.toBe(enGuide.notes[0]);
  });

  it("refuses to save a broken token missing zone_settings as CONNECTED and paginates accounts", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "broken@example.com");

    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: `${String(i + 1).padStart(32, "a")}`,
      name: `Account ${i + 1}`,
    }));
    const page2 = [{ id: ACC_ID, name: "Target Org" }];

    const brokenFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/user/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=50&page=1")) {
        return cfOk(page1, { result_info: { page: 1, per_page: 50, count: 50, total_count: 51, total_pages: 2 } });
      }
      if (url.includes("/accounts?per_page=50&page=2")) {
        return cfOk(page2, { result_info: { page: 2, per_page: 50, count: 1, total_count: 51, total_pages: 2 } });
      }
      if (url.includes("/zones?")) {
        return cfOk(
          [{ id: ZONE_ID, name: "broken.example", status: "active", type: "full", account: { id: ACC_ID } }],
          { result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 } },
        );
      }
      if (url.includes("/email/routing/rules/catch_all")) return cfOk({ enabled: false, actions: [{ type: "drop" }] });
      if (url.endsWith(`/zones/${ZONE_ID}/email/routing`)) return cfErr(403, "Zone Settings missing");
      return cfOk([]);
    };

    const summary = await connectCustomerCloudflare(
      ENV,
      workspaceId,
      { apiToken: "cf_broken_token_missing_zone_settings_9999", accountId: ACC_ID, storageMode: "MANAGED" },
      brokenFetch,
    );
    expect(summary.connected).toBe(false);
    expect(summary.saved).toBe(false);
    expect(summary.status).toBe("MISSING_PERMISSIONS");
    expect(summary.hasStoredToken).toBe(false);
    expect(summary.tokenHint).toBe("••••9999");
    expect(summary.missingRequired).toContain("zone_settings");
    expect(summary.accounts).toHaveLength(51);
    expect(summary.tokenType).toBe("user");
    expect(summary.tokenVerified).toBe(true);

    const row = await DB.prepare(`SELECT status FROM byoc_connections WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first();
    expect(row).toBeNull();

    // Inactive / revoked token is rejected cleanly; account token fallback works on 403
    await expect(
      inspectCustomerCloudflare("cf_inactive_token_1234567890", undefined, async () =>
        cfOk({ status: "expired" }),
      ),
    ).rejects.toMatchObject({ status: 400 });

    const accTok = await inspectCustomerCloudflare(
      "cf_account_token_1234567890",
      ACC_ID,
      async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/user/tokens/verify")) return cfErr(403, "not a user token");
        if (url.includes(`/accounts/${ACC_ID}/tokens/verify`)) return cfOk({ status: "active" });
        if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Acc" }]);
        return cfOk([]);
      },
    );
    expect(accTok.tokenVerified).toBe(true);
    expect(accTok.tokenType).toBe("account");
  });

  it("completes Cloudflare OAuth 2.0 PKCE start/callback and refreshes expired access tokens", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "oauth@example.com");

    const { authorizeUrl, stateCookie } = await startCloudflareOAuth(
      ENV,
      `${ORIGIN}/api/saas/cloudflare/oauth/start`,
      workspaceId,
      { returnTo: "/onboarding" },
    );
    const parsedAuth = new URL(authorizeUrl);
    expect(parsedAuth.origin + parsedAuth.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(parsedAuth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsedAuth.searchParams.get("client_id")).toBe("cf-oauth-client-test");
    expect(stateCookie).toContain("mv_cf_oauth_state=");
    expect(stateCookie).toContain("Path=/api/saas/cloudflare/oauth");
    expect(stateCookie).toContain("HttpOnly");
    expect(stateCookie).toContain("Secure");

    const state = parsedAuth.searchParams.get("state")!;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://dash.cloudflare.com/oauth2/token") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        if (body.get("grant_type") === "authorization_code") {
          expect(body.get("code")).toBe("cf_code_123");
          expect(body.get("code_verifier")).toBeTruthy();
          expect(body.get("client_secret")).toBe("cf-oauth-secret-test");
          return Response.json({
            access_token: "cf_oat_initial_access_token",
            refresh_token: "cf_ort_initial_refresh_token",
            expires_in: 3600,
            scope: "account:read zone:read offline_access",
          });
        }
        if (body.get("grant_type") === "refresh_token") {
          expect(body.get("refresh_token")).toBe("cf_ort_initial_refresh_token");
          return Response.json({
            access_token: "cf_oat_refreshed_access_token",
            refresh_token: "cf_ort_rotated_refresh_token",
            expires_in: 7200,
          });
        }
      }
      if (url.includes("/user/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "OAuth CF" }]);
      if (url.includes("/zones?")) {
        return cfOk([{ id: ZONE_ID, name: "oauth.example", status: "active", type: "full", account: { id: ACC_ID } }], {
          result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
        });
      }
      if (url.includes("/email/routing/rules/catch_all")) return cfOk({ enabled: false, actions: [{ type: "drop" }] });
      if (url.endsWith(`/zones/${ZONE_ID}/email/routing`)) return cfOk({ enabled: false });
      return cfOk([]);
    };

    const cbReq = new Request(
      `${ORIGIN}/api/saas/cloudflare/oauth/callback?code=cf_code_123&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: stateCookie.split(";")[0]! } },
    );
    const done = await completeCloudflareOAuth(ENV, cbReq, { fetchImpl: mockFetch });
    expect(done.workspaceId).toBe(workspaceId);
    expect(done.accountId).toBe(ACC_ID);
    expect(done.zonesCount).toBe(1);
    expect(done.redirectUrl).toBe(`${ORIGIN}/#/onboarding?cfConnected=1`);
    expect(done.clearStateCookie).toContain("Max-Age=0");

    // Replaying the consumed state fails
    await expect(completeCloudflareOAuth(ENV, cbReq, { fetchImpl: mockFetch })).rejects.toMatchObject({ status: 400 });

    const summary = await getByocConnectionSummary(DB, workspaceId);
    expect(summary.authType).toBe("oauth");
    expect(summary.hasStoredToken).toBe(true);

    // Valid token returned without refresh
    expect(await getValidByocToken(ENV, workspaceId, mockFetch)).toBe("cf_oat_initial_access_token");

    // Force token_expires_at within 60s skew -> triggers refresh
    await DB.prepare(`UPDATE byoc_connections SET token_expires_at = ?1 WHERE workspace_id = ?2`)
      .bind(new Date(Date.now() + 15_000).toISOString(), workspaceId)
      .run();
    expect(await getValidByocToken(ENV, workspaceId, mockFetch)).toBe("cf_oat_refreshed_access_token");
    expect((await getByocConnectionSummary(DB, workspaceId)).tokenHint).toBe("••••oken");
  });

  it("preflights zone conflicts + sending limits and creates zones with nameservers", async () => {
    const { workspaceId, cookieHeader } = await createWorkspaceUser(ENV, DB, "preflight@example.com");

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "PF CF" }]);
      if (url.endsWith(`/zones/${ZONE_ID}`) && method === "GET") {
        return cfOk({ id: ZONE_ID, name: "pf.example", status: "active", type: "full", account: { id: ACC_ID } });
      }
      if (url.includes("/dns_records")) {
        return cfOk([
          { id: "mx-g", type: "MX", name: "pf.example", content: "aspmx.l.google.com", priority: 1 },
          { id: "mx-cf", type: "MX", name: "pf.example", content: "route1.mx.cloudflare.net", priority: 69 },
          { id: "mx-sub", type: "MX", name: "sub.pf.example", content: "other.example", priority: 10 },
          { id: "cname-mail", type: "CNAME", name: "mail.pf.example", content: "ghs.googlehosted.com" },
          { id: "txt-spf", type: "TXT", name: "pf.example", content: "v=spf1 include:_spf.google.com ~all" },
          { id: "txt-dmarc", type: "TXT", name: "_dmarc.pf.example", content: "v=DMARC1; p=none;" },
        ]);
      }
      if (url.includes("/email/routing/rules/catch_all")) return cfOk({ enabled: false, actions: [{ type: "drop" }] });
      if (url.endsWith(`/zones/${ZONE_ID}/email/routing`)) return cfOk({ enabled: false });
      if (url.includes("/email/sending/subdomains/preview")) {
        return cfOk({ records: [], errors: [{ code: "dmarc.incompatible" }] });
      }
      if (url.includes("/email/sending/limits")) {
        return cfOk({ recipient_mode: "verified_only", daily_limit: 200 });
      }
      if (url.endsWith("/zones") && method === "POST") {
        return cfOk({
          id: "99999999000000001111111122222222",
          name: "newbrand.example",
          status: "pending",
          type: "full",
          name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
        });
      }
      if (url.includes("/zones?")) return cfOk([], { result_info: { page: 1, per_page: 50, count: 0, total_count: 0, total_pages: 1 } });
      return cfOk([]);
    };

    await connectCustomerCloudflare(
      ENV,
      workspaceId,
      { apiToken: "cf_preflight_tok_1234567890abcd", storageMode: "MANAGED" },
      mockFetch,
    );

    await expect(preflightCustomerZone(
      ENV, workspaceId, { zoneId: ZONE_ID, workerName: "mail-vault" },
      async (input, init) => String(input).includes("dns_records") && String(input).includes("type=MX")
        ? cfErr(403, "DNS read unavailable") : mockFetch(input, init),
    )).rejects.toThrow();

    const pf = await preflightCustomerZone(
      ENV,
      workspaceId,
      { zoneId: ZONE_ID, workerName: "mail-vault" },
      mockFetch,
    );
    expect(pf.eligible).toBe(true);
    expect(pf.foreignMx).toHaveLength(1);
    expect(pf.foreignMx[0]!.content).toBe("aspmx.l.google.com");
    expect(pf.cloudflareMxCount).toBe(1);
    expect(pf.hasDmarc).toBe(true);
    expect(pf.spfRecords).toHaveLength(1);
    expect(pf.customDomainConflicts).toEqual([
      { id: "cname-mail", type: "CNAME", name: "mail.pf.example", content: "ghs.googlehosted.com" },
    ]);
    expect(pf.recipientMode).toBe("verified_only");
    expect(pf.sendingQuotaDaily).toBe(200);
    expect(pf.sendingDmarcIssues).toEqual(["dmarc.incompatible"]);

    const persisted = await getByocConnectionSummary(DB, workspaceId);
    expect(persisted.recipientMode).toBe("verified_only");
    expect(persisted.sendingQuotaDaily).toBe(200);

    const created = await createCustomerZone(ENV, workspaceId, { name: "newbrand.example" }, mockFetch);
    expect(created.nameServers).toEqual(["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
    expect(created.status).toBe("pending");

    // HTTP guide endpoint & invalid zone ID param validation
    const guideRes = await worker.fetch(makeReq("/api/saas/cloudflare/guide?lang=en", { headers: cookieHeader }), ENV, CTX);
    expect(guideRes.status).toBe(200);
    expect(await guideRes.json()).toMatchObject({ oauthAvailable: true });

    const badZone = await worker.fetch(
      makeReq("/api/saas/cloudflare/zones/not-hex/check", { method: "POST", headers: cookieHeader, body: "{}" }),
      ENV,
      CTX,
    );
    expect(badZone.status).toBe(400);
  });

  it("runs 7-step resumable express-setup in 1 row, skips conflicting custom domain, handles takeover, preserves key on retry, and returns PARTIAL on routing failure", async () => {
    const { workspaceId, cookieHeader } = await createWorkspaceUser(ENV, DB, "resumable@example.com");
    const send = vi.fn(async () => ({ messageId: "welcome" }));
    const envWithMail = { ...ENV, EMAIL: { send } } as unknown as Env;

    let hasMailConflict = true;
    let routingShouldFail = false;
    let workersPutCount = 0;
    const deletedConflictIds: string[] = [];
    let d1AlterCount = 0;
    let queuesOrVecCalls = 0;
    let backupBucketCreated = false;
    const uploadedKeys: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/queues") && method === "POST") queuesOrVecCalls += 1;
      if (url.includes("/vectorize")) queuesOrVecCalls += 1;
      if (url.includes("/r2/buckets") && method === "POST") {
        const b = JSON.parse(String(init?.body ?? "{}")) as { name?: string };
        if (b.name === "mail-vault-backups") backupBucketCreated = true;
        return cfOk({ name: b.name });
      }
      if (url.includes("/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Res CF" }]);
      if (url.includes("/zones?")) {
        return cfOk([{ id: ZONE_ID, name: "res.example", status: "active", type: "full", account: { id: ACC_ID } }], {
          result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
        });
      }
      if (url.includes("/d1/database/") && url.endsWith("/query") && method === "POST") {
        const b = JSON.parse(String(init?.body ?? "{}")) as { sql?: string };
        if ((b.sql ?? "").toUpperCase().includes("ALTER TABLE")) d1AlterCount += 1;
        return cfOk([{ success: true, results: b.sql?.includes("RETURNING status") ? [{ status: "ACTIVE" }] : [] }]);
      }
      if (url.includes("/d1/database") && method === "GET") return cfOk([]);
      if (url.includes("/d1/database") && method === "POST") return cfOk({ uuid: "d1-res-1", name: "mail-vault-db" });
      if (url.includes("/r2/buckets") && method === "GET") return cfOk({ buckets: [] });
      if (url.includes("/workers/scripts/") && url.endsWith("/subdomain") && method === "POST") {
        return cfOk({ enabled: true });
      }
      if (url.includes("/workers/subdomain") && method === "GET") {
        return cfOk({ subdomain: "res-cf" });
      }
      if (url.includes("/workers/scripts/") && method === "PUT") {
        const fd = init?.body as FormData;
        const meta = JSON.parse(await (fd.get("metadata") as Blob).text()) as {
          bindings?: Array<{ name?: string; text?: string }>;
        };
        const keyBinding = meta.bindings?.find((b) => b.name === "OWNER_ACCESS_KEY");
        if (keyBinding?.text) uploadedKeys.push(keyBinding.text);
        return cfOk({ id: "mail-vault" });
      }
      if (url.includes("/workers/domains") && method === "GET") return cfOk([]);
      if (url.includes("/workers/domains") && method === "PUT") {
        workersPutCount += 1;
        return cfOk({ hostname: "mail.res.example" });
      }
      if (url.includes("/dns_records/cname-conflict") && method === "DELETE") {
        deletedConflictIds.push("cname-conflict");
        hasMailConflict = false;
        return cfOk({ id: "cname-conflict" });
      }
      if (url.includes("/dns_records") && method === "GET") {
        return cfOk(
          hasMailConflict
            ? [{ id: "cname-conflict", type: "CNAME", name: "mail.res.example", content: "old.host.example" }]
            : [],
        );
      }
      if (url.includes("/dns_records") && method === "POST") return cfOk({ id: "dns-new" });
      if (url.includes("/email/routing/enable") && method === "POST") {
        if (routingShouldFail) return cfErr(403, "routing enable denied");
        return cfOk({ enabled: true });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "GET") {
        return cfOk({ enabled: false, actions: [{ type: "drop" }] });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "PUT") return cfOk({ enabled: true });
      if (url.endsWith(`/zones/${ZONE_ID}/email/routing`) && method === "GET") return cfOk({ enabled: false });
      if (url.includes("/email/sending/subdomains/preview")) return cfOk({ records: [], errors: [] });
      if (url.includes("/email/sending/subdomains") && method === "GET") return cfOk([]);
      if (url.includes("/email/sending/subdomains") && method === "POST") {
        return cfOk({ name: "send.res.example", enabled: true, tag: "s1" });
      }
      if (url.includes("/email/sending/limits")) return cfOk({ recipient_mode: "arbitrary", daily_limit: 500 });
      return cfOk([]);
    };

    const rawToken = "cf_resumable_secret_token_1234567890";
    const started = await expressSetupCustomerByoc(
      ENV,
      workspaceId,
      {
        apiToken: rawToken,
        primaryLocal: "hello",
        storageMode: "MANAGED",
        workerName: "mail-vault",
        attachCustomDomain: true,
        allowTakeover: false,
        allowCustomDomainTakeover: false,
        sendTestEmail: true,
        actorEmailVerified: true,
        enableSending: true,
        resumable: true,
        rotateAccessKey: false,
      },
      mockFetch,
    );
    expect(started.status).toBe("RUNNING");
    expect(started.steps).toHaveLength(7);
    expect(started.steps.every((s) => s.status === "pending")).toBe(true);

    // Concurrent non-resumable express-setup is rejected while RUNNING
    await expect(
      expressSetupCustomerByoc(
        ENV,
        workspaceId,
        {
          primaryLocal: "hello",
          storageMode: "MANAGED",
          workerName: "mail-vault",
          attachCustomDomain: true,
          allowTakeover: false,
          allowCustomDomainTakeover: false,
          sendTestEmail: false,
          enableSending: true,
          resumable: false,
          rotateAccessKey: false,
        },
        mockFetch,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // config_json must NEVER store the raw API token
    const rawRow = await DB.prepare(`SELECT config_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ config_json: string }>();
    expect(rawRow?.config_json ?? "").not.toContain(rawToken);
    expect(JSON.parse(rawRow!.config_json).welcomeRecipient).toBe("hello@res.example");

    // Execute all 7 steps sequentially via runByocDeploymentStep
    let firstOneTimeKey: string | null | undefined;
    let lastStep;
    for (let i = 0; i < 7; i += 1) {
      // A normal step cannot elevate a config that was created without takeover consent.
      lastStep = await runByocDeploymentStep(
        envWithMail,
        workspaceId,
        started.deploymentId,
        i === 4 ? { allowCustomDomainTakeover: true } : {},
        mockFetch,
      );
      if (i === 3) {
        firstOneTimeKey = lastStep.oneTimeAccessKey;
        expect(firstOneTimeKey).toBeTruthy();
      } else {
        expect(lastStep.oneTimeAccessKey).toBeUndefined();
      }
    }
    expect(lastStep?.done).toBe(true);
    expect(lastStep?.resources.primaryAlias).toBe("hello@res.example");
    expect(lastStep?.resources.welcomeEmailAttempted).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    // Conflicting CNAME on mail.res.example was skipped -> PARTIAL, falls back to workers.dev
    expect(lastStep?.status).toBe("PARTIAL");
    expect(lastStep?.steps.find((s) => s.id === "domain")?.status).toBe("blocked");
    expect(workersPutCount).toBe(0);
    expect(lastStep?.result?.workersDevUrl).toBe("https://mail-vault.res-cf.workers.dev");
    expect(lastStep?.result?.mailboxUrl).toBe("https://mail-vault.res-cf.workers.dev");
    expect(d1AlterCount).toBe(0);
    expect(queuesOrVecCalls).toBe(0);
    expect(backupBucketCreated).toBe(false);

    // Exactly 1 deployment row created
    const depCount = await DB.prepare(`SELECT COUNT(*) AS c FROM byoc_deployments WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first<{ c: number }>();
    expect(Number(depCount?.c ?? 0)).toBe(1);

    // A retry with the wrong remediation field remains blocked and cannot take over DNS.
    const wrongRetry = await runByocDeploymentStep(
      envWithMail,
      workspaceId,
      started.deploymentId,
      { retryStepId: "domain", allowTakeover: true },
      mockFetch,
    );
    expect(wrongRetry.status).toBe("PARTIAL");
    expect(wrongRetry.steps.find((s) => s.id === "domain")?.status).toBe("blocked");
    expect(deletedConflictIds).toEqual([]);
    expect(workersPutCount).toBe(0);

    // Retry blocked `domain` step with the matching remediation -> backs up, deletes, attaches!
    const retried = await runByocDeploymentStep(
      envWithMail,
      workspaceId,
      started.deploymentId,
      { retryStepId: "domain", allowCustomDomainTakeover: true },
      mockFetch,
    );
    expect(retried.status).toBe("SUCCEEDED");
    expect(retried.resources.welcomeEmailSent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: ["hello@res.example"] }));
    expect(deletedConflictIds).toEqual(["cname-conflict"]);
    expect(workersPutCount).toBe(1);
    expect(retried.result?.mailboxUrl).toBe("https://mail.res.example");
    const consumedConfig = await DB
      .prepare(`SELECT config_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ config_json: string }>();
    expect(JSON.parse(consumedConfig!.config_json)).toMatchObject({
      allowTakeover: false,
      allowCustomDomainTakeover: false,
    });

    // Backup event & byoc_domains populated
    const eventsRes = await worker.fetch(makeReq("/api/saas/cloudflare/events", { headers: cookieHeader }), ENV, CTX);
    const eventsJson = (await eventsRes.json()) as { items: Array<{ eventType: string; detail: Record<string, unknown> }> };
    expect(eventsJson.items.some((e) => e.eventType === "custom_domain_takeover_backup")).toBe(true);

    const domainsRes = await worker.fetch(makeReq("/api/saas/cloudflare/domains", { headers: cookieHeader }), ENV, CTX);
    const domainsJson = (await domainsRes.json()) as { items: Array<{ name: string; mailStatus: string; customDomain: string }> };
    expect(domainsJson.items).toHaveLength(1);
    expect(domainsJson.items[0]).toMatchObject({
      name: "res.example",
      mailStatus: "READY",
      customDomain: "mail.res.example",
    });

    // Second express-setup (with routing failing) preserves OWNER_ACCESS_KEY and returns PARTIAL
    routingShouldFail = true;
    const second = await expressSetupCustomerByoc(
      ENV,
      workspaceId,
      {
        primaryLocal: "hello",
        storageMode: "MANAGED",
        workerName: "mail-vault",
        attachCustomDomain: true,
        allowTakeover: false,
        allowCustomDomainTakeover: false,
        sendTestEmail: false,
        enableSending: true,
        resumable: false,
        rotateAccessKey: false,
      },
      mockFetch,
    );
    expect(second.status).toBe("PARTIAL");
    expect(second.steps.find((s) => s.id === "routing")?.status).toBe("failed");
    expect(second.oneTimeAccessKey).toBeNull();
    expect(uploadedKeys).toHaveLength(2);
    expect(uploadedKeys[1]).toBe(uploadedKeys[0]);

    // Legacy deployments persisted true even when the client omitted consent.
    await DB.prepare(`UPDATE byoc_deployments SET config_json =
      json_set(json_remove(config_json, '$.welcomeRecipient'), '$.sendTestEmail', json('true'), '$.actorEmailVerified', json('true'))
      WHERE id=?`).bind(second.deploymentId).run();
    routingShouldFail = false;
    const legacy = await runByocDeploymentStep(
      envWithMail, workspaceId, second.deploymentId, { retryStepId: "routing" }, mockFetch,
    );
    expect(legacy.status).toBe("SUCCEEDED");
    expect(legacy.resources.welcomeEmailAttempted).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);

    // Disconnect cleans up byoc_domains & fleet_nodes as well
    expect(await disconnectByoc(DB, workspaceId)).toBe(true);
    const leftDom = await DB.prepare(`SELECT COUNT(*) AS c FROM byoc_domains WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first<{ c: number }>();
    const leftNode = await DB.prepare(`SELECT COUNT(*) AS c FROM fleet_nodes WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first<{ c: number }>();
    expect(Number(leftDom?.c ?? 0)).toBe(0);
    expect(Number(leftNode?.c ?? 0)).toBe(0);
  });

  it("returns oneTimeAccessKey once in EPHEMERAL worker step without persisting encrypted_node_key or token", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "ephemeral@example.com");

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Eph CF" }]);
      if (url.includes("/zones?")) return cfOk([], { result_info: { page: 1, per_page: 50, count: 0, total_count: 0, total_pages: 1 } });
      if (url.includes("/d1/database/") && url.endsWith("/query")) return cfOk([{ success: true, results: [] }]);
      if (url.includes("/d1/database") && method === "POST") return cfOk({ uuid: "d1-eph-1", name: "mail-vault-db" });
      if (url.includes("/r2/buckets")) return cfErr(403, "no r2");
      if (url.includes("/workers/subdomain")) return cfOk({ subdomain: "eph-cf" });
      if (url.includes("/workers/scripts/") && url.endsWith("/subdomain")) return cfOk({ enabled: true });
      if (url.includes("/workers/scripts/") && method === "PUT") return cfOk({ id: "mail-vault" });
      return cfOk([]);
    };

    const ephTok = "cf_ephemeral_only_token_1234567890";
    const dep = await expressSetupCustomerByoc(
      ENV,
      workspaceId,
      {
        apiToken: ephTok,
        primaryLocal: "hello",
        storageMode: "EPHEMERAL",
        workerName: "mail-vault",
        attachCustomDomain: false,
        allowTakeover: false,
        allowCustomDomainTakeover: false,
        sendTestEmail: false,
        enableSending: false,
        resumable: true,
        rotateAccessKey: false,
      },
      mockFetch,
    );

    const keysSeen: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const out = await runByocDeploymentStep(ENV, workspaceId, dep.deploymentId, { apiToken: ephTok }, mockFetch);
      if (out.oneTimeAccessKey) keysSeen.push(out.oneTimeAccessKey);
    }
    expect(keysSeen).toHaveLength(1);
    const secretKey = keysSeen[0]!;

    const connRow = await DB.prepare(
      `SELECT encrypted_token, encrypted_node_key, storage_mode FROM byoc_connections WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .first<{ encrypted_token: string | null; encrypted_node_key: string | null; storage_mode: string }>();
    expect(connRow?.storage_mode).toBe("EPHEMERAL");
    expect(connRow?.encrypted_token).toBeNull();
    expect(connRow?.encrypted_node_key).toBeNull();

    const depRow = await DB.prepare(
      `SELECT config_json, resources_json, steps_json FROM byoc_deployments WHERE id = ?1`,
    )
      .bind(dep.deploymentId)
      .first<{ config_json: string; resources_json: string; steps_json: string }>();
    const serialized = `${depRow?.config_json}${depRow?.resources_json}${depRow?.steps_json}`;
    expect(serialized).not.toContain(ephTok);
    expect(serialized).not.toContain(secretKey);

    // Google OAuth routes EPHEMERAL workspace to /#/onboarding, and MANAGED provisioned workspace to /#/inbox
    const googleMock = (email: string): typeof fetch => async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "ya29.tok" });
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({ sub: `sub-${email}`, email, email_verified: true });
      }
      throw new Error(`unexpected ${url}`);
    };
    const gStart = await startGoogleOAuth(ENV, `${ORIGIN}/api/saas/auth/google/start`);
    const gState = new URL(gStart.authorizeUrl).searchParams.get("state")!;
    const gEph = await completeGoogleOAuth(
      ENV,
      new Request(`${ORIGIN}/api/saas/auth/google/callback?code=c1&state=${encodeURIComponent(gState)}`, {
        headers: { Cookie: gStart.stateCookie.split(";")[0]! },
      }),
      { allowNewRegistration: true, fetchImpl: googleMock("ephemeral@example.com") },
    );
    expect(gEph.redirectUrl).toBe(`${ORIGIN}/#/onboarding`);

    await DB.prepare(
      `UPDATE byoc_connections SET storage_mode = 'MANAGED', status = 'CONNECTED', worker_name = 'mail-vault', d1_database_id = 'd1-1' WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .run();
    const gStart2 = await startGoogleOAuth(ENV, `${ORIGIN}/api/saas/auth/google/start`);
    const gState2 = new URL(gStart2.authorizeUrl).searchParams.get("state")!;
    const gManaged = await completeGoogleOAuth(
      ENV,
      new Request(`${ORIGIN}/api/saas/auth/google/callback?code=c2&state=${encodeURIComponent(gState2)}`, {
        headers: { Cookie: gStart2.stateCookie.split(";")[0]! },
      }),
      { allowNewRegistration: true, fetchImpl: googleMock("ephemeral@example.com") },
    );
    expect(gManaged.redirectUrl).toBe(`${ORIGIN}/#/inbox`);
  });

  it("dispatches a live BYOC probe email and polls customer D1 for arrival", async () => {
    const sent: Array<{ to: string[]; subject: string; from: { email: string } }> = [];
    const probeEnv: Env = {
      ...ENV,
      EMAIL: {
        send: async (msg: Record<string, unknown>) => {
          sent.push(msg as (typeof sent)[number]);
          return { messageId: "probe-msg-1" };
        },
      } as unknown as SendEmail,
    };
    const { workspaceId, cookieHeader } = await createWorkspaceUser(probeEnv, DB, "probe@example.com");
    sent.length = 0; // discard registration verification email

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_ID, name: "Probe CF" }]);
      if (url.includes("/zones?")) return cfOk([], { result_info: { page: 1, per_page: 50, count: 0, total_count: 0, total_pages: 1 } });
      return cfOk([]);
    };
    await connectCustomerCloudflare(
      probeEnv,
      workspaceId,
      { apiToken: "cf_probe_token_1234567890abcdef", storageMode: "MANAGED" },
      mockFetch,
    );
    await DB.prepare(
      `UPDATE byoc_connections SET d1_database_id = 'd1-probe-1', primary_domain = 'probe.example', primary_alias = 'hello@probe.example' WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .run();

    // HTTP OAuth start 302 + error callback redirect to /#/onboarding?cfError=...
    const oauthStartRes = await worker.fetch(
      makeReq("/api/saas/cloudflare/oauth/start?next=/onboarding", { method: "GET", headers: cookieHeader }),
      probeEnv,
      CTX,
    );
    expect(oauthStartRes.status).toBe(302);
    expect(oauthStartRes.headers.get("location")).toContain("https://dash.cloudflare.com/oauth2/auth");
    const oauthErrCb = await worker.fetch(
      new Request(`${ORIGIN}/api/saas/cloudflare/oauth/callback?error=access_denied`),
      probeEnv,
      CTX,
    );
    expect(oauthErrCb.status).toBe(302);
    expect(oauthErrCb.headers.get("location")).toContain("/#/onboarding?cfError=");

    // FREE plan domainsLimit=1 enforced on POST /api/saas/cloudflare/zones
    const overZone = await worker.fetch(
      makeReq("/api/saas/cloudflare/zones", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ name: "second.example" }),
      }),
      probeEnv,
      CTX,
    );
    expect(overZone.status).toBe(402);

    // Rejects arbitrary external recipients
    await expect(sendByocProbe(probeEnv, workspaceId, "victim@other.example")).rejects.toMatchObject({ status: 400 });

    const dispatched = await sendByocProbe(probeEnv, workspaceId);
    expect(dispatched.sent).toBe(true);
    expect(dispatched.arrived).toBe(false);
    expect(dispatched.to).toBe("hello@probe.example");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(`[MailVault Probe ${dispatched.probeId}]`);
    expect(sent[0]!.from.email).toBe("noreply@send.tung.codes");

    let arrived = false;
    const d1PollFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toContain(`/accounts/${ACC_ID}/d1/database/d1-probe-1/query`);
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params: string[] };
      expect(body.sql).toContain("subject LIKE ?1");
      expect(body.params[0]).toContain(dispatched.probeId.replace(/[\\%_]/g, "\\$&"));
      return cfOk([
        {
          success: true,
          results: arrived
            ? [{ id: "m-probe-99", recipient: "hello@probe.example", received_at: "2026-12-17T15:00:00.000Z" }]
            : [],
        },
      ]);
    };

    const before = await checkByocProbe(probeEnv, workspaceId, dispatched.probeId, d1PollFetch);
    expect(before.arrived).toBe(false);
    expect(before.messageId).toBeNull();

    arrived = true;
    const after = await checkByocProbe(probeEnv, workspaceId, dispatched.probeId, d1PollFetch);
    expect(after.arrived).toBe(true);
    expect(after.messageId).toBe("m-probe-99");
    expect(after.receivedAt).toBe("2026-12-17T15:00:00.000Z");
  });
});
