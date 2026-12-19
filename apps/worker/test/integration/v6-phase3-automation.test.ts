import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { nowIso } from "../../src/lib/util";
import {
  buildBillingNotificationEmail,
  buildByocWelcomeTestEmail,
  buildPasswordResetEmail,
  buildVerificationEmail,
  buildWorkspaceInviteEmail,
  resolveEmailLang,
} from "../../src/saas/auth-mail";
import {
  auditByocDomainDeliverability,
  buildCloudflareTokenGuide,
  checkByocProbe,
  connectCustomerCloudflare,
  expressSetupCustomerByoc,
  getByocConnectionSummary,
  healByocDomain,
  runByocDeploymentStep,
  sendByocProbe,
} from "../../src/saas/byoc";
import {
  byocNodeKeyAad,
  byocTokenAad,
  completeCloudflareOAuth,
  startCloudflareOAuth,
} from "../../src/saas/cf-oauth";
import { decryptSecret, encryptSecret } from "../../src/saas/crypto";
import {
  cacheWorkspaceByocAliasCount,
  getEffectiveWorkspaceEntitlements,
  getWorkspaceUsageSnapshot,
} from "../../src/saas/entitlements";
import {
  SOVEREIGN_WORKER_VERSION,
  checkFleetNodeHealth,
  rotateFleetNodeAccessKey,
} from "../../src/saas/fleet";
import { getTestBindings, type TestBindings } from "./_mf";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ORIGIN = "https://mail.tung.codes";
const OWNER_ORIGIN = "http://localhost";
const ACC_1 = "11111111222222223333333344444444";
const ACC_2 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ZONE_1 = "55555555666666667777777788888888";
const ZONE_2 = "99999999888888887777777766666666";
const D1_ID = "d1-phase3-test-0001";

function saasReq(path: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    ...init,
    headers: {
      origin: ORIGIN,
      "x-mailvault": "1",
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
}

function ownerReq(path: string, init: RequestInit = {}): Request {
  return new Request(`${OWNER_ORIGIN}${path}`, {
    ...init,
    headers: {
      origin: OWNER_ORIGIN,
      "x-mailvault": "1",
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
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

function reqUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

async function createWorkspaceUser(env: Env, db: D1Database, email: string) {
  const reg = await worker.fetch(
    saasReq("/api/saas/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password: "StrongPassword!2026", workspaceName: "Acme Corp" }),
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

describe("v6 Phase 3 — Cloudflare Automation v4, Self-Healing Deliverability, Bidirectional Probe & SaaS Backend", () => {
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
      ENCRYPTION_MASTER_KEY: "v6-phase3-master-encryption-key-32b!",
      CLOUDFLARE_OAUTH_CLIENT_ID: "cf-oauth-client-p3",
      CLOUDFLARE_OAUTH_CLIENT_SECRET: "cf-oauth-secret-p3",
      MAIL_WORKER_NAME: "mail-vault",
      CF_ACCOUNT_ID: "00000000111111112222222233333333",
      CLOUDFLARE_API_TOKEN: "host-cf-api-token-for-phase3-tests",
    } as unknown as Env;
  });

  afterAll(async () => {
    await bindings.dispose();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const table of [
      "byoc_provisioning_events",
      "byoc_domains",
      "byoc_deployments",
      "byoc_connections",
      "fleet_nodes",
      "fleet_releases",
      "oauth_states",
      "auth_tokens",
      "workspace_invitations",
      "workspace_usage_daily",
      "workspace_members",
      "saas_sessions",
      "workspaces",
      "users",
      "rate_limits",
      "provisioning_events",
      "domain_security_policies",
      "messages",
      "aliases",
      "domains",
      "app_settings",
    ]) {
      await DB.prepare(`DELETE FROM ${table}`).run().catch(() => null);
    }
  });

  it("1. auto-discovers Account API Tokens via /accounts fallback, switches accounts, and gates OAuth status", async () => {
    const { workspaceId, cookieHeader } = await createWorkspaceUser(ENV, DB, "acctok@example.com");

    const buildAccountFetch = (): typeof fetch =>
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = reqUrl(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/user/tokens/verify")) {
          return cfErr(403, "Invalid user token — Account API Token");
        }
        if (url.includes("/accounts?per_page=20") || url.includes("/accounts?per_page=50")) {
          return cfOk([
            { id: ACC_1, name: "Primary Account" },
            { id: ACC_2, name: "Secondary Account" },
          ]);
        }
        if (url.endsWith(`/accounts/${ACC_1}/tokens/verify`) || url.endsWith(`/accounts/${ACC_2}/tokens/verify`)) {
          return cfOk({ id: "tok-acc-1", status: "active" });
        }
        if (url.includes("/zones?") && url.includes(`account.id=${ACC_2}`)) {
          return cfOk([{ id: ZONE_2, name: "beta.example", status: "active", type: "full", account: { id: ACC_2, name: "Secondary Account" } }]);
        }
        if (url.includes("/zones?") && url.includes(`account.id=${ACC_1}`)) {
          return cfOk([{ id: ZONE_1, name: "alpha.example", status: "active", type: "full", account: { id: ACC_1, name: "Primary Account" } }]);
        }
        if (url.includes("/zones?")) {
          return cfOk([
            { id: ZONE_1, name: "alpha.example", status: "active", type: "full", account: { id: ACC_1, name: "Primary Account" } },
            { id: ZONE_2, name: "beta.example", status: "active", type: "full", account: { id: ACC_2, name: "Secondary Account" } },
          ]);
        }
        if (url.includes("/d1/database") || url.includes("/workers/scripts") || url.includes("/r2/buckets") || url.includes("/email/sending/limits")) {
          return cfOk([]);
        }
        if (url.includes("/dns_records") || url.includes("/email/routing") || url.includes("/settings/ssl")) {
          return cfOk(method === "GET" ? [] : {});
        }
        return cfOk({});
      }) as unknown as typeof fetch;

    const mockFetch = buildAccountFetch();

    // First paste of an Account API Token WITHOUT manual accountId MUST succeed!
    const connected = await connectCustomerCloudflare(
      ENV,
      workspaceId,
      { apiToken: "cf_account_api_token_1234567890abcdef", storageMode: "MANAGED" },
      mockFetch,
    );
    expect(connected.connected).toBe(true);
    expect(connected.saved).toBe(true);
    expect(connected.tokenType).toBe("account");
    expect(connected.cfAccountId).toBe(ACC_1);
    expect(connected.accounts?.map((a) => a.id)).toEqual([ACC_1, ACC_2]);
    expect(connected.zones[0]?.name).toBe("alpha.example");

    // Multi-account switch via POST /api/saas/cloudflare/select-account
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const switchRes = await worker.fetch(
        saasReq("/api/saas/cloudflare/select-account", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({ accountId: ACC_2 }),
        }),
        ENV,
        CTX,
      );
      expect(switchRes.status).toBe(200);
      const switched = (await switchRes.json()) as {
        cfAccountId: string;
        cfAccountName: string;
        zones: Array<{ id: string; name: string }>;
      };
      expect(switched.cfAccountId).toBe(ACC_2);
      expect(switched.cfAccountName).toBe("Secondary Account");
      expect(switched.zones[0]?.name).toBe("beta.example");

      const row = await DB.prepare(`SELECT cf_account_id, cf_account_name FROM byoc_connections WHERE workspace_id = ?1`)
        .bind(workspaceId)
        .first<{ cf_account_id: string; cf_account_name: string }>();
      expect(row?.cf_account_id).toBe(ACC_2);
      expect(row?.cf_account_name).toBe("Secondary Account");
    } finally {
      globalThis.fetch = origFetch;
    }

    // OAuth scopes include queues:write & zone:edit, and completeCloudflareOAuth gates status on missingRequired
    const started = await startCloudflareOAuth(ENV, `${ORIGIN}/api/saas/cloudflare/oauth/start`, workspaceId);
    const scopeParam = new URL(started.authorizeUrl).searchParams.get("scope") ?? "";
    expect(scopeParam.split(/\s+/)).toEqual(expect.arrayContaining(["queues:write", "zone:edit"]));

    const stateParam = new URL(started.authorizeUrl).searchParams.get("state")!;
    const oauthFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = reqUrl(input);
      if (url.includes("dash.cloudflare.com/oauth2/token")) {
        return Response.json({
          access_token: "cf_oauth_access_token_limited_123456",
          refresh_token: "cf_oauth_refresh_token_limited_123456",
          expires_in: 3600,
          scope: "account:read",
        });
      }
      if (url.endsWith("/user/tokens/verify")) return cfOk({ status: "active" });
      // Fail D1 & Workers scripts permissions -> missingRequired non-empty (check BEFORE generic /accounts match!)
      if (url.includes("/d1/database") || url.includes("/workers/scripts")) {
        return cfErr(403, "Forbidden");
      }
      if (url.includes("/accounts?per_page=")) return cfOk([{ id: ACC_1, name: "Limited OAuth Acc" }]);
      if (url.includes("/zones?")) {
        return cfOk([{ id: ZONE_1, name: "limited.example", status: "active", type: "full", account: { id: ACC_1, name: "Limited OAuth Acc" } }]);
      }
      return cfOk([]);
    }) as unknown as typeof fetch;

    const cbReq = new Request(
      `${ORIGIN}/api/saas/cloudflare/oauth/callback?code=cfcode123&state=${encodeURIComponent(stateParam)}`,
      { headers: { Cookie: started.stateCookie.split(";")[0]! } },
    );
    const completed = await completeCloudflareOAuth(ENV, cbReq, { fetchImpl: oauthFetch });
    expect(completed.status).toBe("NEEDS_PERMISSIONS");
    expect(completed.missingRequired.length).toBeGreaterThan(0);
    expect(completed.redirectUrl).toContain("cfStatus=needs_permissions");

    const summaryAfterOAuth = await getByocConnectionSummary(DB, workspaceId);
    expect(summaryAfterOAuth.status).toBe("NEEDS_PERMISSIONS");
    expect(summaryAfterOAuth.missingRequired?.length).toBeGreaterThan(0);
  });

  it("2. includes zone:edit, email_routing_addresses:edit, notifications:edit, and event_subscriptions:edit in token templates", () => {
    const guide = buildCloudflareTokenGuide({ lang: "en", oauthAvailable: true });
    for (const urlStr of [guide.templates.user.free, guide.templates.account.free]) {
      const keys = (
        JSON.parse(new URL(urlStr).searchParams.get("permissionGroupKeys") ?? "[]") as Array<{
          key: string;
          type: string;
        }>
      ).map((p) => `${p.key}:${p.type}`);
      expect(keys).toEqual(expect.arrayContaining(["zone:edit", "email_routing_addresses:edit"]));
    }
    for (const urlStr of [guide.templates.user.full, guide.templates.account.full]) {
      const keys = (
        JSON.parse(new URL(urlStr).searchParams.get("permissionGroupKeys") ?? "[]") as Array<{
          key: string;
          type: string;
        }>
      ).map((p) => `${p.key}:${p.type}`);
      expect(keys).toEqual(
        expect.arrayContaining([
          "zone:edit",
          "email_routing_addresses:edit",
          "notifications:edit",
          "event_subscriptions:edit",
        ]),
      );
    }
  });

  it("3. resumable setup skips duplicate inspect, unblocks downstream steps on retry, honors customHostname + TLS probe, and sends welcome email", async () => {
    const sentEmails: Array<{ to: string[]; subject: string }> = [];
    const envWithMail = {
      ...ENV,
      EMAIL: {
        send: async (msg: { to: string[]; subject: string }) => {
          sentEmails.push(msg);
          return { messageId: "welcome-msg-1" };
        },
      },
    } as unknown as Env;

    const { workspaceId } = await createWorkspaceUser(envWithMail, DB, "resumable-v4@example.com");
    sentEmails.length = 0; // clear registration verification email

    let accountsFetchCount = 0;
    let failWorkerOnce = true;
    let tlsHealthy = true;
    let attachedHostname = "";

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "https://inbox.retry.example/api/health") {
        return tlsHealthy
          ? Response.json({ ok: true, version: SOVEREIGN_WORKER_VERSION })
          : new Response("TLS handshake pending", { status: 503 });
      }
      if (url.endsWith("/user/tokens/verify")) return cfOk({ status: "active" });
      if (url.includes("/accounts?per_page=")) {
        accountsFetchCount += 1;
        return cfOk([{ id: ACC_1, name: "Retry Corp" }]);
      }
      if (url.includes("/zones?")) {
        return cfOk([{ id: ZONE_1, name: "retry.example", status: "active", type: "full", account: { id: ACC_1, name: "Retry Corp" } }]);
      }
      if (url.includes("/d1/database") && url.endsWith("/query")) {
        return cfOk([{ success: true, results: String(init?.body).includes("RETURNING status") ? [{status:"ACTIVE"}] : [] }]);
      }
      if (url.includes("/d1/database")) {
        return cfOk(method === "POST" ? { uuid: D1_ID, name: "mail-vault-db" } : [{ uuid: D1_ID, name: "mail-vault-db" }]);
      }
      if (url.includes("/r2/buckets")) {
        return cfOk({ buckets: [{ name: "mail-vault-storage" }] });
      }
      if (url.includes("/workers/scripts/") && method === "PUT") {
        if (failWorkerOnce) {
          failWorkerOnce = false;
          return cfErr(403, "Forbidden: missing workers_scripts permission");
        }
        return cfOk({ id: "mail-vault" });
      }
      if (url.includes("/workers/scripts")) return cfOk([]);
      if (url.includes("/workers/subdomain")) return cfOk({ subdomain: "retrycorp" });
      if (url.includes("/workers/domains") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { hostname?: string };
        attachedHostname = body.hostname ?? "";
        return cfOk({ hostname: attachedHostname });
      }
      if (url.includes("/dns_records")) return cfOk(method === "POST" ? { id: "rec-1" } : []);
      if (url.includes("/email/routing/enable")) return cfOk({ enabled: true });
      if (url.includes("/email/routing/rules/catch_all")) {
        return cfOk({ enabled: true, actions: [{ type: "worker", value: ["mail-vault"] }] });
      }
      if (url.includes("/email/routing")) return cfOk({ enabled: true });
      if (url.includes("/email/sending/domains")) return cfOk([]);
      if (url.includes("/email/sending/limits")) return cfOk({ recipient_mode: "arbitrary", daily_limit: 500 });
      if (url.includes("/email/sending")) return cfOk({ name: "send.retry.example", enabled: true });
      return cfOk({});
    }) as unknown as typeof fetch;

    // Launch resumable deployment with fresh token & customHostname
    const launch = () => expressSetupCustomerByoc(
      envWithMail,
      workspaceId,
      {
        apiToken: "cf_resumable_v4_token_1234567890abcd",
        customHostname: "inbox.retry.example",
        storageMode: "MANAGED",
        workerName: "mail-vault",
        primaryLocal: "hello",
        attachCustomDomain: true,
        allowTakeover: false,
        allowCustomDomainTakeover: false,
        sendTestEmail: true,
        enableSending: true,
        rotateAccessKey: false,
        resumable: true,
        lang: "en",
        actorEmailVerified: true,
      },
      mockFetch,
    );
    const launches = await Promise.allSettled([launch(), launch()]);
    expect(launches.filter(result => result.status === "rejected")).toMatchObject([
      { reason: { status: 400, message: expect.stringContaining("already running") } },
    ]);
    const started = launches.find(result => result.status === "fulfilled")!.value;
    expect(await DB.prepare("SELECT COUNT(*) FROM byoc_deployments WHERE workspace_id=?")
      .bind(workspaceId).first("COUNT(*)")).toBe(1);
    expect(accountsFetchCount).toBe(1);

    // Step 1 (inspect) MUST reuse upfront preInspected snapshot without calling /accounts again!
    const s1 = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    expect(s1.steps[0]?.status).toBe("ok");
    expect(accountsFetchCount).toBe(1);

    // Steps 2 & 3 (database, storage)
    await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);

    // Step 4 (worker) fails with structured errorCode + remediation
    const s4 = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    const workerStepFailed = s4.steps.find((s) => s.id === "worker");
    expect(workerStepFailed?.status).toBe("failed");
    expect(workerStepFailed?.errorCode).toBe("MISSING_PERMISSION");
    expect(workerStepFailed?.remediation?.permissionKey).toBe("workers_scripts");

    // Step 5 (domain) & Step 6 (routing) become blocked because worker failed
    const s5 = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    expect(s5.steps.find((s) => s.id === "domain")?.status).toBe("blocked");
    const s6 = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    expect(s6.steps.find((s) => s.id === "routing")?.status).toBe("blocked");

    // Retry worker step -> MUST succeed AND reset downstream blocked steps (domain, routing) back to pending!
    const retryWorker = await runByocDeploymentStep(
      envWithMail,
      workspaceId,
      started.deploymentId,
      { retryStepId: "worker" },
      mockFetch,
    );
    expect(retryWorker.steps.find((s) => s.id === "worker")?.status).toBe("created");
    expect(retryWorker.steps.find((s) => s.id === "domain")?.status).toBe("pending");
    expect(retryWorker.steps.find((s) => s.id === "routing")?.status).toBe("pending");
    expect(retryWorker.done).toBe(false);

    // Complete remaining steps (domain -> routing -> sending)
    let last = retryWorker;
    for (let i = 0; i < 4 && !last.done; i += 1) {
      last = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    }
    expect(last.done).toBe(true);
    expect(last.status).toBe("SUCCEEDED");
    expect(attachedHostname).toBe("inbox.retry.example");
    expect(last.resources.customDomain).toBe("inbox.retry.example");
    expect(last.resources.tlsStatus).toBe("ACTIVE");
    expect(last.resources.welcomeEmailSent).toBe(true);
    expect(sentEmails.some((m) => m.to.includes("hello@retry.example"))).toBe(true);

    // A successful domain retry must clear a stale conflict list. The final deployment
    // write uses json_patch to preserve concurrent claims, so verify the explicit delete
    // survives persistence too.
    const staleSteps = last.steps.map((step) =>
      step.id === "domain" ? { ...step, status: "pending" as const, detail: "" } : step,
    );
    await DB
      .prepare(`UPDATE byoc_deployments
        SET status='RUNNING', current_step='domain', finished_at=NULL,
            steps_json=?2, resources_json=?3
        WHERE id=?1`)
      .bind(
        started.deploymentId,
        JSON.stringify(staleSteps),
        JSON.stringify({ ...last.resources, customDomainConflicts: [{ type: "CNAME", content: "old" }] }),
      )
      .run();
    const repairedDomain = await runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch);
    expect(repairedDomain.steps.find((step) => step.id === "domain")?.status).toBe("created");
    const repairedRow = await DB
      .prepare(`SELECT resources_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ resources_json: string }>();
    expect(JSON.parse(repairedRow!.resources_json)).not.toHaveProperty("customDomainConflicts");

    // A lost final-step response must not dispatch the consented welcome twice. Re-open
    // only the final step, then race two resumable callers against the durable CAS marker.
    const deploymentRow = await DB
      .prepare(`SELECT steps_json, resources_json, config_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ steps_json: string; resources_json: string; config_json: string }>();
    const retrySteps = JSON.parse(deploymentRow!.steps_json) as Array<Record<string, unknown>>;
    retrySteps.at(-1)!.status = "pending";
    retrySteps.at(-1)!.detail = "";
    const retryResources = JSON.parse(deploymentRow!.resources_json) as Record<string, unknown>;
    delete retryResources.welcomeEmailAttempted;
    delete retryResources.welcomeEmailSent;
    await DB
      .prepare(`UPDATE byoc_deployments
        SET status='RUNNING', current_step='sending', finished_at=NULL,
            steps_json=?2, resources_json=?3
        WHERE id=?1`)
      .bind(started.deploymentId, JSON.stringify(retrySteps), JSON.stringify(retryResources))
      .run();
    sentEmails.length = 0;
    const racing = await Promise.allSettled([
      runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch),
      runByocDeploymentStep(envWithMail, workspaceId, started.deploymentId, {}, mockFetch),
    ]);
    expect(racing.some(result => result.status === "fulfilled" && result.value.status === "SUCCEEDED")).toBe(true);
    for (const result of racing) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 409 });
    }
    expect(sentEmails.filter((m) => m.subject.includes("Cloudflare is ready")).length).toBe(1);
    const retryState = await DB
      .prepare(`SELECT resources_json FROM byoc_deployments WHERE id = ?1`)
      .bind(started.deploymentId)
      .first<{ resources_json: string }>();
    expect(JSON.parse(retryState!.resources_json)).toMatchObject({
      welcomeEmailAttempted: true,
      welcomeEmailSent: true,
    });

    // Also verify TLS probe returns PROVISIONING when health endpoint returns 503
    tlsHealthy = false;
    const provStart = await expressSetupCustomerByoc(
      envWithMail,
      workspaceId,
      {
        zoneId: ZONE_1,
        customHostname: "inbox.retry.example",
        storageMode: "MANAGED",
        workerName: "mail-vault",
        primaryLocal: "hello",
        attachCustomDomain: true,
        allowTakeover: false,
        allowCustomDomainTakeover: false,
        sendTestEmail: false,
        enableSending: false,
        rotateAccessKey: false,
        resumable: false,
        actorEmailVerified: true,
      },
      mockFetch,
    );
    expect(provStart.resources.tlsStatus).toBe("PROVISIONING");
  });

  it("4. audits BYOC deliverability drift and performs idempotent 1-click Auto-Heal including mta-sts custom domain", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "heal-byoc@example.com");
    const encTok = await encryptSecret(ENV, "cf_byoc_heal_token_1234567890", byocTokenAad(workspaceId));
    const now = nowIso();
    await DB.prepare(
      `INSERT INTO byoc_connections
         (id, workspace_id, cf_account_id, cf_account_name, storage_mode, encrypted_token, token_hint, status,
          worker_name, zone_id, primary_domain, primary_alias, last_verified_at, created_at, updated_at)
       VALUES ('conn-heal-1', ?1, ?2, 'Heal Acc', 'MANAGED', ?3, 'cf_b...7890', 'CONNECTED',
               'mail-vault', ?4, 'heal.example', 'hello@heal.example', ?5, ?5, ?5)`,
    )
      .bind(workspaceId, ACC_1, encTok, ZONE_1, now)
      .run();
    await DB.prepare(
      `INSERT INTO byoc_domains
         (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, worker_name, mail_status, sending_status, tls_status, primary_alias, created_at, updated_at)
       VALUES ('bdom-1', ?1, 'conn-heal-1', ?2, 'heal.example', 'active', 'mail-vault', 'NEEDS_ATTENTION', 'UNCONFIGURED', 'UNCONFIGURED', 'hello@heal.example', ?3, ?3)`,
    )
      .bind(workspaceId, ZONE_1, now)
      .run();

    // Mutable simulated Cloudflare zone state
    let routingEnabled = false;
    let catchAllWorker: string | null = null;
    let nextRecId = 100;
    const dnsRecords: Array<{ id: string; type: string; name: string; content: string; priority?: number }> = [
      { id: "spf-1", type: "TXT", name: "heal.example", content: "v=spf1 include:spf.other.example ~all" },
      { id: "spf-2", type: "TXT", name: "heal.example", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
    ];
    const workerDomains: Array<{ hostname: string; service: string; zone_id: string }> = [];
    let sendingEnabled = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "https://mail.heal.example/api/health") {
        return workerDomains.some((d) => d.hostname === "mail.heal.example")
          ? Response.json({ ok: true })
          : new Response("Not Found", { status: 404 });
      }
      if (url.endsWith(`/zones/${ZONE_1}/email/routing/enable`) && method === "POST") {
        routingEnabled = true;
        return cfOk({ enabled: true });
      }
      if (url.endsWith(`/zones/${ZONE_1}/email/routing/rules/catch_all`)) {
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { actions?: Array<{ value?: string[] }> };
          catchAllWorker = body.actions?.[0]?.value?.[0] ?? "mail-vault";
        }
        return cfOk({
          enabled: Boolean(catchAllWorker),
          actions: catchAllWorker ? [{ type: "worker", value: [catchAllWorker] }] : [],
        });
      }
      if (url.endsWith(`/zones/${ZONE_1}/email/routing`)) {
        return cfOk({ enabled: routingEnabled });
      }
      if (url.includes(`/zones/${ZONE_1}/dns_records`)) {
        if (method === "GET") {
          const u = new URL(url);
          const typeFilter = u.searchParams.get("type")?.toUpperCase();
          const nameFilter = u.searchParams.get("name")?.toLowerCase();
          const filtered = dnsRecords.filter(
            (r) =>
              (!typeFilter || r.type.toUpperCase() === typeFilter) &&
              (!nameFilter || r.name.toLowerCase() === nameFilter),
          );
          return cfOk(filtered);
        }
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            type: string;
            name: string;
            content: string;
            priority?: number;
          };
          const rec = { id: `rec-${nextRecId++}`, ...body };
          dnsRecords.push(rec);
          return cfOk(rec);
        }
        if (method === "DELETE") {
          const id = url.split("/").pop()!;
          const idx = dnsRecords.findIndex((r) => r.id === id);
          if (idx >= 0) dnsRecords.splice(idx, 1);
          return cfOk({ id });
        }
      }
      if (url.includes(`/accounts/${ACC_1}/workers/domains`)) {
        if (method === "GET") return cfOk(workerDomains);
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            hostname: string;
            service: string;
            zone_id: string;
          };
          if (!workerDomains.some((d) => d.hostname === body.hostname)) {
            workerDomains.push(body);
          }
          return cfOk(body);
        }
      }
      if (url.includes("/email/sending/subdomains/preview") && method === "POST") {
        return cfOk({ records: [], errors: [] });
      }
      if (url.includes("/email/sending/subdomains") && method === "GET") {
        return cfOk(sendingEnabled ? [{ name: "send.heal.example", enabled: true }] : []);
      }
      if (url.includes("/email/sending/subdomains") && method === "POST") {
        sendingEnabled = true;
        dnsRecords.push({
          id: `dkim-${nextRecId++}`,
          type: "CNAME",
          name: "cf2026._domainkey.send.heal.example",
          content: "dkim.cloudflare.net",
        });
        return cfOk({ name: "send.heal.example", enabled: true });
      }
      if (url.includes("/email/sending/limits")) return cfOk({ recipient_mode: "arbitrary", daily_limit: 500 });
      return cfOk({});
    }) as unknown as typeof fetch;

    // Audit BEFORE heal: low score & multiple drift items
    const before = await auditByocDomainDeliverability(ENV, workspaceId, ZONE_1, mockFetch);
    expect(before.score).toBeLessThan(30);
    expect(before.routingEnabled).toBe(false);
    expect(before.catchAllActive).toBe(false);
    expect(before.mtaStsActive).toBe(false);
    expect(before.driftItems.map((d) => d.id)).toEqual(
      expect.arrayContaining(["mx", "spf", "dmarc", "email_routing", "catch_all", "mta_sts"]),
    );

    // A different catch-all or MX requires consent. A failed backup must stop all writes.
    catchAllWorker = "previous-worker";
    const heal = (allowTakeover = false) =>
      healByocDomain(ENV, workspaceId, ZONE_1, { allowTakeover }, mockFetch);
    await expect(heal()).rejects.toMatchObject({ status: 409 });
    expect(catchAllWorker).toBe("previous-worker");
    catchAllWorker = null;
    dnsRecords.push({ id: "legacy", type: "MX", name: "heal.example", content: "mx.other.example" });
    await expect(heal()).rejects.toMatchObject({ status: 409 });
    await DB.prepare(`CREATE TRIGGER fail_backup BEFORE INSERT ON byoc_provisioning_events
      BEGIN SELECT RAISE(ABORT,'backup unavailable'); END`).run();
    try {
      await expect(heal(true)).rejects.toThrow("backup unavailable");
    } finally {
      await DB.prepare("DROP TRIGGER fail_backup").run();
    }
    expect(routingEnabled).toBe(false);
    expect(catchAllWorker).toBeNull();
    expect(dnsRecords.pop()?.id).toBe("legacy");

    // 1-Click Auto-Heal
    const healed = await healByocDomain(ENV, workspaceId, ZONE_1, {}, mockFetch);
    expect(healed.ok).toBe(true);
    expect(healed.repaired).toEqual(
      expect.arrayContaining([
        "email_routing_catch_all",
        "mx_records",
        "spf_merged",
        "dmarc_txt",
        "mta_sts_txt",
        "mta_sts_domain",
        "tls_rpt_txt",
        "custom_domain",
        "email_sending",
      ]),
    );
    expect(healed.deliverability.score).toBeGreaterThanOrEqual(90);
    expect(healed.deliverability.grade).toBe("A");
    expect(healed.deliverability.routingEnabled).toBe(true);
    expect(healed.deliverability.catchAllActive).toBe(true);
    expect(healed.deliverability.mtaStsActive).toBe(true);
    expect(healed.deliverability.tlsStatus).toBe("ACTIVE");
    expect(workerDomains.some((d) => d.hostname === "mta-sts.heal.example")).toBe(true);
    // Single merged SPF record remains
    const spfLeft = dnsRecords.filter((r) => r.type === "TXT" && r.name === "heal.example" && r.content.startsWith("v=spf1"));
    expect(spfLeft).toHaveLength(1);
    expect(spfLeft[0]?.content).toContain("spf.other.example");
    expect(spfLeft[0]?.content).toContain("_spf.mx.cloudflare.net");

    // Second Auto-Heal is completely idempotent
    const healedAgain = await healByocDomain(ENV, workspaceId, ZONE_1, {}, mockFetch);
    expect(healedAgain.ok).toBe(true);
    expect(healedAgain.repaired).toHaveLength(0);
  });

  it("5. repairs owner domain via POST /api/domains/:id/heal and runs self-sending owner probe with authResults", async () => {
    const ownerEnv = {
      ...ENV,
      ENVIRONMENT: "development",
      DEV_AUTH_BYPASS: "true",
      DEV_USER_EMAIL: "owner@localhost",
      EMAIL: {
        send: vi.fn(async () => ({ messageId: "owner-probe-out-1" })),
      },
    } as unknown as Env;

    const now = nowIso();
    // Seed 2 owner domains: other.example (older) and target.example (newer, sending ENABLED)
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, cloudflare_account_id, name, zone_status, zone_type, mail_status, sending_status, created_at, updated_at)
       VALUES ('dom-other', ?1, ?2, 'other.example', 'active', 'full', 'READY', 'ENABLED', '2026-01-01T00:00:00.000Z', ?3),
              ('dom-target', ?4, ?2, 'target.example', 'active', 'full', 'READY', 'ENABLED', ?3, ?3)`,
    )
      .bind(ZONE_2, ownerEnv.CF_ACCOUNT_ID, now, ZONE_1)
      .run();
    await DB.prepare(
      `INSERT INTO aliases (id, domain_id, local_part, address, label, status, created_at, updated_at)
       VALUES ('al-other', 'dom-other', 'info', 'info@other.example', 'Other', 'ACTIVE', '2026-01-01T00:00:00.000Z', ?1),
              ('al-target', 'dom-target', 'hello', 'hello@target.example', 'Target', 'ACTIVE', ?1, ?1)`,
    )
      .bind(now)
      .run();

    let nextRec = 1;
    const ownerRecords: Array<{ id: string; type: string; name: string; content: string; priority?: number }> = [
      { id: "mx1", type: "MX", name: "target.example", content: "route1.mx.cloudflare.net", priority: 86 },
      { id: "mx2", type: "MX", name: "target.example", content: "route2.mx.cloudflare.net", priority: 62 },
      { id: "mx3", type: "MX", name: "target.example", content: "route3.mx.cloudflare.net", priority: 17 },
      { id: "s1", type: "TXT", name: "target.example", content: "v=spf1 include:mailgun.org ~all" },
      { id: "s2", type: "TXT", name: "target.example", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { id: "dk1", type: "CNAME", name: "cf._domainkey.target.example", content: "dkim.cloudflare.net" },
    ];
    let createdEventSub = false;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/zones/${ZONE_1}/email/routing/rules/catch_all`)) {
        return cfOk({ enabled: true, actions: [{ type: "worker", value: ["mail-vault"] }] });
      }
      if (url.endsWith(`/zones/${ZONE_1}/email/routing`)) return cfOk({ enabled: true });
      if (url.includes(`/zones/${ZONE_1}/dns_records`)) {
        if (method === "GET") return cfOk(ownerRecords);
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            type: string;
            name: string;
            content: string;
          };
          const rec = { id: `orec-${nextRec++}`, ...body };
          ownerRecords.push(rec);
          return cfOk(rec);
        }
        if (method === "DELETE") {
          const id = url.split("/").pop()!;
          const idx = ownerRecords.findIndex((r) => r.id === id);
          if (idx >= 0) ownerRecords.splice(idx, 1);
          return cfOk({ id });
        }
      }
      if (url.includes("/queues")) {
        return cfOk([{ queue_id: "q-delivery-1", queue_name: "mail-delivery-events" }]);
      }
      if (url.includes("/event_subscriptions/subscriptions")) {
        if (method === "GET") return cfOk([]);
        if (method === "POST") {
          createdEventSub = true;
          return cfOk({ id: "esub-1" });
        }
      }
      return cfOk({});
    }) as unknown as typeof fetch;

    try {
      // Owner 1-Click Auto-Heal
      const healRes = await worker.fetch(
        ownerReq(`/api/domains/${ZONE_1}/heal`, { method: "POST" }),
        ownerEnv,
        CTX,
      );
      expect(healRes.status).toBe(200);
      const healBody = (await healRes.json()) as {
        ok: boolean;
        repaired: string[];
        deliverability: { score: number; grade: string };
      };
      expect(healBody.ok).toBe(true);
      expect(healBody.repaired).toEqual(
        expect.arrayContaining(["spf_merged", "dmarc_txt", "mta_sts_txt", "tls_rpt_txt", "event_subscription"]),
      );
      expect(createdEventSub).toBe(true);
      expect(healBody.deliverability.score).toBe(100);
      expect(healBody.deliverability.grade).toBe("A");

      // Owner Probe prefers sending from target.example itself!
      const probeRes = await worker.fetch(
        ownerReq(`/api/domains/${ZONE_1}/probe`, { method: "POST" }),
        ownerEnv,
        CTX,
      );
      expect(probeRes.status).toBe(201);
      const probeBody = (await probeRes.json()) as {
        probeAddress: string;
        aliasId: string;
        sentFrom: string;
        selfTest: boolean;
      };
      expect(probeBody.sentFrom).toBe("hello@target.example");
      expect(probeBody.selfTest).toBe(true);

      // Simulate arrival of the inbound probe message with auth_verdict & auth_json
      await DB.prepare(
        `INSERT INTO messages
           (id, alias_id, domain_id, direction, dedupe_key, raw_r2_key, envelope_from, header_from, subject, received_at,
            auth_verdict, auth_json, created_at)
         VALUES ('msg-probe-in', ?1, 'dom-target', 'IN', 'dedupe-probe-in-1', 'raw/probe-in-1.eml', 'hello@target.example', 'hello@target.example',
                 'MailVault setup probe — target.example', ?2, 'TRUSTED', ?3, ?2)`,
      )
        .bind(
          probeBody.aliasId,
          nowIso(),
          JSON.stringify({
            verdict: "TRUSTED",
            spf: "pass",
            dkim: "pass",
            dmarc: "pass",
            alignedPass: { spf: true, dkim: true, dmarc: true },
          }),
        )
        .run();

      const pollRes = await worker.fetch(
        ownerReq(`/api/domains/${ZONE_1}/probe?aliasId=${encodeURIComponent(probeBody.aliasId)}`),
        ownerEnv,
        CTX,
      );
      expect(pollRes.status).toBe(200);
      const pollBody = (await pollRes.json()) as {
        arrived: boolean;
        authVerdict: string;
        authResults: { spf: string; dkim: string; dmarc: string };
      };
      expect(pollBody.arrived).toBe(true);
      expect(pollBody.authVerdict).toBe("TRUSTED");
      expect(pollBody.authResults).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("6. runs bidirectional/loopback BYOC probe without host env.EMAIL, returns SPF/DKIM/DMARC authResults, and cleans up D1", async () => {
    const envNoHostEmail = { ...ENV, EMAIL: undefined } as unknown as Env;
    const { workspaceId } = await createWorkspaceUser(envNoHostEmail, DB, "probe-bi@example.com");

    const encTok = await encryptSecret(envNoHostEmail, "cf_probe_token_1234567890abcdef", byocTokenAad(workspaceId));
    const encKey = await encryptSecret(envNoHostEmail, "sovereign_node_secret_key_1234", byocNodeKeyAad(workspaceId));
    const now = nowIso();
    await DB.prepare(
      `INSERT INTO byoc_connections
         (workspace_id, cf_account_id, storage_mode, encrypted_token, encrypted_node_key, status,
          d1_database_id, worker_name, custom_domain, zone_id, primary_domain, primary_alias,
          sending_domain, sending_status, last_verified_at, created_at, updated_at)
       VALUES (?1, ?2, 'MANAGED', ?3, ?4, 'CONNECTED', ?5, 'mail-vault', 'mail.probe.example',
               ?6, 'probe.example', 'hello@probe.example', 'send.probe.example', 'ENABLED', ?7, ?7, ?7)`,
    )
      .bind(workspaceId, ACC_1, encTok, encKey, D1_ID, ZONE_1, now)
      .run();

    let nodeSendAuth = "";
    let deletedMsgId = "";
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      if (url === "https://mail.probe.example/api/send") {
        nodeSendAuth = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json({ ok: true, id: "out-1" });
      }
      if (url.includes(`/d1/database/${D1_ID}/query`)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql?: string; params?: string[] };
        if (body.sql?.includes("DELETE FROM byoc_messages")) {
          deletedMsgId = body.params?.[0] ?? "";
          return cfOk([{ success: true, results: [] }]);
        }
        return cfOk([
          {
            success: true,
            results: [
              {
                id: "byoc-msg-probe-1",
                recipient: "hello@probe.example",
                received_at: new Date(Date.now() + 1200).toISOString(),
                auth_verdict: "pass",
                auth_results_json: JSON.stringify({ spf: "pass", dkim: "pass", dmarc: "pass" }),
              },
            ],
          },
        ]);
      }
      return cfOk({});
    }) as unknown as typeof fetch;

    // Even with env.EMAIL unbound, customer sending enabled falls back cleanly to outbound_loopback!
    const dispatched = await sendByocProbe(envNoHostEmail, workspaceId, {}, mockFetch);
    expect(dispatched.sent).toBe(true);
    expect(dispatched.mode).toBe("outbound_loopback");
    expect(nodeSendAuth).toBe("Bearer sovereign_node_secret_key_1234");

    // Check probe with cleanup=true -> returns authResults + latencyMs + deletes synthetic message
    const checked = await checkByocProbe(envNoHostEmail, workspaceId, dispatched.probeId, { cleanup: true }, mockFetch);
    expect(checked.arrived).toBe(true);
    expect(checked.mode).toBe("outbound_loopback");
    expect(checked.authVerdict).toBe("pass");
    expect(checked.authResults).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass", raw: null });
    expect(typeof checked.latencyMs).toBe("number");
    expect(checked.cleanedUp).toBe(true);
    expect(deletedMsgId).toBe("byoc-msg-probe-1");

    // Verify safe fallback on legacy v2 D1 schema lacking auth_results_json column
    let v2FallbackHit = false;
    const legacyD1Fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql?: string };
      if (body.sql?.includes("auth_results_json")) {
        return cfErr(400, "no such column: auth_results_json");
      }
      v2FallbackHit = true;
      return cfOk([{ success: true, results: [{ id: "legacy-msg-1", recipient: "hello@probe.example", received_at: nowIso() }] }]);
    }) as unknown as typeof fetch;

    const legacyCheck = await checkByocProbe(envNoHostEmail, workspaceId, dispatched.probeId, legacyD1Fetch);
    expect(v2FallbackHit).toBe(true);
    expect(legacyCheck.arrived).toBe(true);
    expect(legacyCheck.messageId).toBe("legacy-msg-1");
  });

  it("7. closes domain auto-discovery & fleet upgrade entitlement bypasses and meters AI requests", async () => {
    const { workspaceId, cookieHeader } = await createWorkspaceUser(ENV, DB, "limits@example.com");
    const encTok = await encryptSecret(ENV, "cf_limits_token_1234567890abcdef", byocTokenAad(workspaceId));
    const now = nowIso();

    // Workspace is on FREE plan (domainsLimit = 1) with ZONE_1 already tracked, while ZONE_2 is first active zone
    await DB.prepare(
      `INSERT INTO byoc_connections
         (id, workspace_id, cf_account_id, storage_mode, encrypted_token, status, d1_database_id,
          zone_id, primary_domain, zones_json, last_verified_at, created_at, updated_at)
       VALUES ('conn-lim-1', ?1, ?2, 'MANAGED', ?3, 'CONNECTED', ?4, ?5, 'one.example', ?6, ?7, ?7, ?7)`,
    )
      .bind(
        workspaceId,
        ACC_1,
        encTok,
        D1_ID,
        ZONE_1,
        JSON.stringify([{ id: ZONE_2, name: "two.example", status: "active", type: "full" }]),
        now,
      )
      .run();
    await DB.prepare(
      `INSERT INTO byoc_domains (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, worker_name, mail_status, sending_status, tls_status, created_at, updated_at)
       VALUES ('d-one', ?1, 'conn-lim-1', ?2, 'one.example', 'active', 'mail-vault', 'READY', 'UNCONFIGURED', 'ACTIVE', ?3, ?3)`,
    )
      .bind(workspaceId, ZONE_1, now)
      .run();

    // Bypass attempt 1: POST /api/saas/cloudflare/express-setup WITHOUT zoneId -> MUST return 402!
    const expressRes = await worker.fetch(
      saasReq("/api/saas/cloudflare/express-setup", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ workerName: "mail-vault" }),
      }),
      ENV,
      CTX,
    );
    expect(expressRes.status).toBe(402);

    // Bypass attempt 2: FREE workspace with existing deployed fleet node calls /api/saas/fleet/deploy WITHOUT version -> MUST return 402!
    await DB.prepare(
      `INSERT INTO fleet_nodes
         (id, workspace_id, cf_account_id, worker_name, current_version, target_version, rollout_status, created_at, updated_at)
       VALUES ('fn-lim-1', ?1, ?2, 'mail-vault', '2.9.0', '2.9.0', 'HEALTHY', ?3, ?3)`,
    )
      .bind(workspaceId, ACC_1, now)
      .run();
    const fleetRes = await worker.fetch(
      saasReq("/api/saas/fleet/deploy", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ workerName: "mail-vault" }),
      }),
      ENV,
      CTX,
    );
    expect(fleetRes.status).toBe(402);

    // AI metering on routes/ai.ts (/api/messages/:id/analyze) for a metered BYOC workspace
    const devEnv = {
      ...ENV,
      ENVIRONMENT: "development",
      DEV_AUTH_BYPASS: "true",
      DEV_USER_EMAIL: "limits@example.com",
      ALLOWED_EMAILS: "limits@example.com",
    } as unknown as Env;
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status, created_at, updated_at)
       VALUES ('ai-dom', ?1, 'ai.example', 'active', 'full', 'READY', 'UNCONFIGURED', ?2, ?2)`,
    )
      .bind(ZONE_1, now)
      .run();
    await DB.prepare(
      `INSERT INTO aliases (id, domain_id, local_part, address, status, created_at, updated_at)
       VALUES ('ai-al', 'ai-dom', 'hi', 'hi@ai.example', 'ACTIVE', ?1, ?1)`,
    )
      .bind(now)
      .run();
    await DB.prepare(
      `INSERT INTO messages (id, alias_id, domain_id, direction, dedupe_key, raw_r2_key, envelope_from, header_from, subject, preview, received_at, created_at)
       VALUES ('ai-msg-1', 'ai-al', 'ai-dom', 'IN', 'dedupe-ai-msg-1', 'raw/ai-msg-1.eml', 'sender@bank.test', 'sender@bank.test', 'Account notice', 'Please review your receipt', ?1, ?1)`,
    )
      .bind(now)
      .run();

    const aiRes = await worker.fetch(
      ownerReq("/api/messages/ai-msg-1/analyze", { method: "POST", headers: cookieHeader, body: "{}" }),
      devEnv,
      CTX,
    );
    expect(aiRes.status).toBe(200);
    const snapAfterAi = await getWorkspaceUsageSnapshot(DB, await getEffectiveWorkspaceEntitlements(ENV, workspaceId));
    expect(snapAfterAi.aiRequestsToday).toBe(1);
  });

  it("8. returns complete 5-metric usage snapshot including aliases for both BYOC and SELF_HOSTED workspaces", async () => {
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "metrics@example.com");

    // Disconnected BYOC workspace -> safe 0 fallback
    const snap0 = await getWorkspaceUsageSnapshot(DB, await getEffectiveWorkspaceEntitlements(ENV, workspaceId));
    expect(snap0.aliases).toEqual({ used: 0, limit: 5 });
    expect(snap0).toHaveProperty("seats");
    expect(snap0).toHaveProperty("domains");
    expect(snap0).toHaveProperty("sendsToday");
    expect(snap0).toHaveProperty("aiRequestsToday");

    // Cached BYOC alias count
    await cacheWorkspaceByocAliasCount(DB, workspaceId, 4);
    const snap4 = await getWorkspaceUsageSnapshot(DB, await getEffectiveWorkspaceEntitlements(ENV, workspaceId));
    expect(snap4.aliases).toEqual({ used: 4, limit: 5 });

    // SELF_HOSTED workspace reads active non-archived aliases from host D1
    await DB.prepare(`UPDATE workspaces SET mode = 'SELF_HOSTED' WHERE id = ?1`).bind(workspaceId).run();
    const now = nowIso();
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status, created_at, updated_at)
       VALUES ('sh-dom', ?1, 'sh.example', 'active', 'full', 'READY', 'UNCONFIGURED', ?2, ?2)`,
    )
      .bind(ZONE_1, now)
      .run();
    await DB.prepare(
      `INSERT INTO aliases (id, domain_id, local_part, address, status, created_at, updated_at)
       VALUES ('sh-a1', 'sh-dom', 'a1', 'a1@sh.example', 'ACTIVE', ?1, ?1),
              ('sh-a2', 'sh-dom', 'a2', 'a2@sh.example', 'ACTIVE', ?1, ?1),
              ('sh-a3', 'sh-dom', 'a3', 'a3@sh.example', 'DISABLED', ?1, ?1)`,
    )
      .bind(now)
      .run();
    const snapSh = await getWorkspaceUsageSnapshot(DB, await getEffectiveWorkspaceEntitlements(ENV, workspaceId));
    expect(snapSh.aliases).toEqual({ used: 2, limit: 5 });
    expect(snapSh.testEmailsLimit).toBe(15);
    const operator = await getEffectiveWorkspaceEntitlements(ENV, workspaceId, {
      authMode: "dev-bypass", sub: "dev", email: "dev@localhost",
    });
    const snapOperator = await getWorkspaceUsageSnapshot(DB, operator);
    expect(snapOperator.aliases.limit).toBe(10000);
    expect(snapOperator.testEmailsLimit).toBe(200);
  });

  it("9. always returns inviteUrl on invite creation, supports public unauthenticated invitation preview, and rotates token on resend", async () => {
    const envNoEmail = { ...ENV, EMAIL: undefined } as unknown as Env;
    const { workspaceId, cookieHeader } = await createWorkspaceUser(envNoEmail, DB, "admin-inv@example.com");
    // Upgrade to TEAM in workspace_subscriptions + workspaces so seatsLimit allows inviting a member
    const nowSub = nowIso();
    await DB.prepare(`UPDATE workspaces SET plan = 'TEAM' WHERE id = ?1`).bind(workspaceId).run();
    await DB.prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan, provider, status, seats_limit, domains_limit, sends_per_day_limit, aliases_limit, ai_requests_per_day, updated_at)
       VALUES (?1, 'TEAM', 'manual', 'ACTIVE', 10, 10, 1000, 200, 200, ?2)
       ON CONFLICT(workspace_id) DO UPDATE SET plan = 'TEAM', status = 'ACTIVE', seats_limit = 10, updated_at = ?2`,
    )
      .bind(workspaceId, nowSub)
      .run();

    // Create invite in production mode with no EMAIL binding -> inviteUrl MUST still be returned
    const inviteRes = await worker.fetch(
      saasReq("/api/saas/workspace/members", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ email: "teammate@example.com", role: "member", lang: "en" }),
      }),
      envNoEmail,
      CTX,
    );
    expect(inviteRes.status).toBe(201);
    const created = (await inviteRes.json()) as {
      id: string;
      emailSent: boolean;
      inviteUrl: string;
    };
    expect(created.emailSent).toBe(false);
    expect(created.inviteUrl).toContain("/#/accept-invite?token=");
    const firstToken = new URL(created.inviteUrl.replace("/#/", "/")).searchParams.get("token")!;
    expect(firstToken.length).toBeGreaterThan(20);

    // Public unauthenticated GET /api/saas/workspace/invitations/preview (ZERO cookies!)
    const prevRes = await worker.fetch(
      new Request(`${ORIGIN}/api/saas/workspace/invitations/preview?token=${encodeURIComponent(firstToken)}`),
      envNoEmail,
      CTX,
    );
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json()) as Record<string, unknown>;
    expect(preview).toEqual({
      valid: true,
      expired: false,
      workspaceName: "Acme Corp",
      invitedEmail: "teammate@example.com",
      role: "member",
      existingAccount: false,
    });
    expect(preview).not.toHaveProperty("tokenHash");
    expect(preview).not.toHaveProperty("workspaceId");

    // Resend rotates token & extends expiry
    const resendRes = await worker.fetch(
      saasReq(`/api/saas/workspace/invitations/${created.id}/resend`, {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ lang: "vi" }),
      }),
      envNoEmail,
      CTX,
    );
    expect(resendRes.status).toBe(200);
    const resent = (await resendRes.json()) as { inviteUrl: string; emailSent: boolean };
    const secondToken = new URL(resent.inviteUrl.replace("/#/", "/")).searchParams.get("token")!;
    expect(secondToken).not.toBe(firstToken);

    // Old token is now invalid, new token is valid
    const oldPrev = (await (
      await worker.fetch(
        new Request(`${ORIGIN}/api/saas/workspace/invitations/preview?token=${encodeURIComponent(firstToken)}`),
        envNoEmail,
        CTX,
      )
    ).json()) as { valid: boolean };
    expect(oldPrev.valid).toBe(false);

    const newPrev = (await (
      await worker.fetch(
        new Request(`${ORIGIN}/api/saas/workspace/invitations/preview?token=${encodeURIComponent(secondToken)}`),
        envNoEmail,
        CTX,
      )
    ).json()) as { valid: boolean; invitedEmail: string };
    expect(newPrev.valid).toBe(true);
    expect(newPrev.invitedEmail).toBe("teammate@example.com");
  });

  it("10. renders bilingual EN/VI transactional emails, checks fleet health, rotates node key, and keeps scheduled tasks from upgrading the fleet", async () => {
    // Bilingual email templates & language resolution
    expect(resolveEmailLang({ acceptLanguage: "en-US,en;q=0.9,vi;q=0.5" })).toBe("en");
    expect(resolveEmailLang({ acceptLanguage: "vi-VN,vi;q=0.9" })).toBe("vi");
    expect(resolveEmailLang({ amountLabel: "$9.00 USD" })).toBe("en");
    expect(resolveEmailLang({ amountLabel: "199.000đ" })).toBe("vi");

    const verEn = buildVerificationEmail({ to: "u@example.com", displayName: "Alex", verifyUrl: "https://mail.tung.codes/v", lang: "en" });
    const verVi = buildVerificationEmail({ to: "u@example.com", displayName: "Minh", verifyUrl: "https://mail.tung.codes/v", lang: "vi" });
    expect(verEn.subject).toContain("Verify your MailVault email");
    expect(verVi.subject).toContain("Xác minh địa chỉ email MailVault");

    const resetEn = buildPasswordResetEmail({ to: "u@example.com", displayName: "Alex", resetUrl: "https://mail.tung.codes/r", lang: "en" });
    const resetVi = buildPasswordResetEmail({ to: "u@example.com", displayName: null, resetUrl: "https://mail.tung.codes/r", lang: "vi" });
    expect(resetEn.subject).toContain("Reset your MailVault password");
    expect(resetVi.subject).toContain("Đặt lại mật khẩu MailVault");

    const welEn = buildByocWelcomeTestEmail({ to: "hi@d.example", domainName: "d.example", mailboxUrl: "https://mail.d.example", lang: "en" });
    const welVi = buildByocWelcomeTestEmail({ to: "hi@d.example", domainName: "d.example", mailboxUrl: "https://mail.d.example", lang: "vi" });
    expect(welEn.subject).toContain("on Cloudflare is ready");
    expect(welVi.subject).toContain("trên Cloudflare đã sẵn sàng");

    const invEn = buildWorkspaceInviteEmail({ to: "m@d.example", workspaceName: "Acme", inviterEmail: "a@d.example", role: "admin", inviteUrl: "https://mail.tung.codes/i", lang: "en" });
    const invVi = buildWorkspaceInviteEmail({ to: "m@d.example", workspaceName: "Acme", inviterEmail: "a@d.example", role: "admin", inviteUrl: "https://mail.tung.codes/i", lang: "vi" });
    expect(invEn.subject).toContain("You're invited to join");
    expect(invVi.subject).toContain("Bạn được mời tham gia workspace");

    const billUsd = buildBillingNotificationEmail({ to: "c@d.example", event: "receipt", plan: "PRO", amountLabel: "$9.00 USD", billingUrl: "https://mail.tung.codes/#/billing" });
    const billVnd = buildBillingNotificationEmail({ to: "c@d.example", event: "payment_failed", plan: "PRO", amountLabel: "199.000đ", billingUrl: "https://mail.tung.codes/#/billing" });
    expect(billUsd.subject).toContain("Payment receipt");
    expect(billVnd.subject).toContain("Thanh toán gia hạn");

    // Fleet node health, key rotation and manual rollout policy
    const { workspaceId } = await createWorkspaceUser(ENV, DB, "fleet-pro@example.com");
    const now = nowIso();
    await DB.prepare(`UPDATE workspaces SET plan = 'PRO' WHERE id = ?1`).bind(workspaceId).run();
    await DB.prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan, provider, status, seats_limit, domains_limit, sends_per_day_limit, aliases_limit, ai_requests_per_day, updated_at)
       VALUES (?1, 'PRO', 'manual', 'ACTIVE', 1, 5, 500, 100, 100, ?2)
       ON CONFLICT(workspace_id) DO UPDATE SET plan = 'PRO', status = 'ACTIVE', updated_at = ?2`,
    )
      .bind(workspaceId, now)
      .run();
    const encTok = await encryptSecret(ENV, "cf_fleet_cron_token_1234567890ab", byocTokenAad(workspaceId));
    const oldKey = "old_owner_access_key_00000001";
    const encOldKey = await encryptSecret(ENV, oldKey, byocNodeKeyAad(workspaceId));

    await DB.prepare(
      `INSERT INTO byoc_connections
         (id, workspace_id, cf_account_id, storage_mode, encrypted_token, encrypted_node_key, status,
          d1_database_id, worker_name, custom_domain, workers_dev_url, r2_ready, last_verified_at, created_at, updated_at)
       VALUES ('conn-fleet-1', ?1, ?2, 'MANAGED', ?3, ?4, 'CONNECTED', ?5, 'mail-vault', 'mail.fleet.example',
               'https://mail-vault.fleet.workers.dev', 1, ?6, ?6, ?6)`,
    )
      .bind(workspaceId, ACC_1, encTok, encOldKey, D1_ID, now)
      .run();
    await DB.prepare(
      `INSERT INTO fleet_nodes
         (id, workspace_id, cf_account_id, worker_name, current_version, target_version, rollout_status, custom_domain, created_at, updated_at)
       VALUES ('fn-fleet-1', ?1, ?2, 'mail-vault', '2.8.0', '2.8.0', 'HEALTHY', 'mail.fleet.example', ?3, ?3)`,
    )
      .bind(workspaceId, ACC_1, now)
      .run();

    // Live health check
    const healthFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (reqUrl(input) === "https://mail.fleet.example/api/health") {
        return Response.json({
          ok: true,
          version: "2.8.0",
          bindings: { d1: true, r2: true, ai: false, email: true },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const health = await checkFleetNodeHealth(ENV, workspaceId, healthFetch);
    expect(health.reachable).toBe(true);
    expect(health.tlsOk).toBe(true);
    expect(health.version).toBe("2.8.0");
    expect(health.latestVersion).toBe(SOVEREIGN_WORKER_VERSION);
    expect(health.updateAvailable).toBe(true);
    expect(health.bindings).toEqual({ d1: true, r2: true, ai: false, email: true });

    const sovereignHealth = await checkFleetNodeHealth(
      ENV,
      workspaceId,
      vi.fn(async () => Response.json({
        ok: true,
        version: SOVEREIGN_WORKER_VERSION,
        d1: true,
        r2: false,
        ai: false,
        email: true,
      })) as unknown as typeof fetch,
    );
    expect(sovereignHealth.reachable).toBe(true);
    expect(sovereignHealth.tlsOk).toBe(true);
    expect(sovereignHealth.bindings).toEqual({ d1: true, r2: false, ai: false, email: true });

    const fallbackHealth = await checkFleetNodeHealth(
      ENV,
      workspaceId,
      vi.fn(async (input: RequestInfo | URL) => {
        const url = reqUrl(input);
        if (url === "https://mail.fleet.example/api/health") return new Response("TLS pending", { status: 503 });
        if (url === "https://mail-vault.fleet.workers.dev/api/health") {
          return Response.json({
            ok: true,
            version: "2.8.1",
            bindings: { d1: true, r2: false, ai: false, email: true },
          });
        }
        return new Response("Not found", { status: 404 });
      }) as unknown as typeof fetch,
    );
    expect(fallbackHealth.reachable).toBe(true);
    expect(fallbackHealth.tlsOk).toBe(false);
    expect(fallbackHealth.url).toBe("https://mail-vault.fleet.workers.dev");
    expect(fallbackHealth.version).toBe("2.8.1");
    expect(fallbackHealth.bindings).toEqual({ d1: true, r2: false, ai: false, email: true });
    expect(fallbackHealth.error).toBe("HTTP 503");

    const malformedHealth = await checkFleetNodeHealth(ENV, workspaceId, vi.fn(async () => Response.json({})) as unknown as typeof fetch);
    expect(malformedHealth.reachable).toBe(false);
    expect(malformedHealth.tlsOk).toBe(false);
    expect(malformedHealth.error).toBe("Invalid health payload");

    const missingD1Health = await checkFleetNodeHealth(
      ENV,
      workspaceId,
      vi.fn(async () => Response.json({
        ok: true,
        version: "2.8.0",
        bindings: { d1: false, r2: true, ai: false, email: true },
      })) as unknown as typeof fetch,
    );
    expect(missingD1Health.reachable).toBe(false);
    expect(missingD1Health.tlsOk).toBe(true);
    expect(missingD1Health.bindings).toEqual({ d1: false, r2: true, ai: false, email: true });
    expect(missingD1Health.error).toBe("D1 binding unavailable");

    const htmlHealth = await checkFleetNodeHealth(
      ENV,
      workspaceId,
      vi.fn(async () => new Response("<html>login</html>", { status: 200 })) as unknown as typeof fetch,
    );
    expect(htmlHealth.reachable).toBe(false);
    expect(htmlHealth.tlsOk).toBe(false);

    // Key rotation updates encrypted_node_key and returns new oneTimeAccessKey
    let workerPutCount = 0;
    const cfDeployFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/workers/scripts/") && method === "PUT") {
        workerPutCount += 1;
        return cfOk({ id: "mail-vault" });
      }
      return cfOk({});
    }) as unknown as typeof fetch;

    const rotated = await rotateFleetNodeAccessKey(ENV, workspaceId, {}, cfDeployFetch);
    expect(rotated.rotated).toBe(true);
    expect(rotated.oneTimeAccessKey).toBeTruthy();
    expect(rotated.oneTimeAccessKey).not.toBe(oldKey);
    const updatedConn = await DB.prepare(`SELECT encrypted_node_key FROM byoc_connections WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first<{ encrypted_node_key: string }>();
    const decryptedNewKey = await decryptSecret(ENV, updatedConn!.encrypted_node_key, byocNodeKeyAad(workspaceId));
    expect(decryptedNewKey).toBe(rotated.oneTimeAccessKey);

    // Scheduled jobs must not bypass the operator-controlled canary gate.

    await DB.prepare(`UPDATE fleet_nodes SET current_version = '2.8.0' WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .run();
    const cronEnv = { ...ENV, CLOUDFLARE_API_TOKEN: undefined } as unknown as Env;
    const origFetch = globalThis.fetch;
    globalThis.fetch = cfDeployFetch;
    workerPutCount = 0;
    try {
      const tick1 = {
        cron: "*/5 * * * *",
        scheduledTime: Date.UTC(2026, 6, 15, 3, 2, 0),
        noRetry: () => {},
      } as unknown as ScheduledController;
      await worker.scheduled(tick1, cronEnv, CTX);
      expect(workerPutCount).toBe(0);

      const upgradedNode = await DB.prepare(`SELECT current_version FROM fleet_nodes WHERE workspace_id = ?1`)
        .bind(workspaceId)
        .first<{ current_version: string }>();
      expect(upgradedNode?.current_version).toBe("2.8.0");

      // A second tick on the same UTC day MUST NOT re-trigger rolling rollout
      await DB.prepare(`UPDATE fleet_nodes SET current_version = '2.8.0' WHERE workspace_id = ?1`)
        .bind(workspaceId)
        .run();
      const tick2 = {
        cron: "*/5 * * * *",
        scheduledTime: Date.UTC(2026, 6, 15, 4, 2, 0),
        noRetry: () => {},
      } as unknown as ScheduledController;
      await worker.scheduled(tick2, cronEnv, CTX);
      expect(workerPutCount).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
