import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { AuthVerdict } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { insertMessage } from "../../src/db/messages";
import { putParsed } from "../../src/storage/r2";
import { decryptSecret, encryptSecret } from "../../src/saas/crypto";
import {
  connectCustomerCloudflare,
  provisionCustomerByocStack,
} from "../../src/saas/byoc";
import { evaluateEmailDecisions } from "../../src/ai/typesafe-jev";
import { newId, nowIso } from "../../src/lib/util";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let BASE_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });
}

function extractCookieToken(setCookieHeader: string | null): string {
  const match = /mv_session=([^;]+)/.exec(setCookieHeader ?? "");
  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

beforeAll(async () => {
  bindings = await getTestBindings();
  BASE_ENV = bindings.env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await bindings.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare(`DELETE FROM workspace_ai_configs`).run();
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

describe("Phase 1 — Commercial BYOC SaaS & Dual-Brain AI (Workers AI + FPT AI Factory + TypeSafe Jev)", () => {
  it("enforces AES-256-GCM envelope AAD isolation and fails closed in production without master key", async () => {
    const prodEnv: Env = {
      ...BASE_ENV,
      ENVIRONMENT: "production",
      ENCRYPTION_MASTER_KEY: "super-secret-master-key-for-unit-test-only",
    };

    const cipher = await encryptSecret(prodEnv, "cf_tok_live_1234567890abcdef", "workspace:ws-1:byoc");
    expect(cipher.startsWith("v1.")).toBe(true);
    expect(cipher).not.toContain("cf_tok_live");

    const plain = await decryptSecret(prodEnv, cipher, "workspace:ws-1:byoc");
    expect(plain).toBe("cf_tok_live_1234567890abcdef");

    // Cross-workspace AAD substitution must fail closed with 403
    await expect(decryptSecret(prodEnv, cipher, "workspace:ws-2:byoc")).rejects.toMatchObject({
      status: 403,
      code: "VAULT_DECRYPT_FAILED",
    });

    // Missing master key in production must fail closed with 503
    const missingKeyProd: Env = {
      ...BASE_ENV,
      ENVIRONMENT: "production",
      ENCRYPTION_MASTER_KEY: "",
    };
    await expect(
      encryptSecret(missingKeyProd, "secret", "workspace:ws-1:byoc"),
    ).rejects.toMatchObject({
      status: 503,
      code: "ENCRYPTION_KEY_UNSET",
    });
  });

  it("supports self-service SaaS registration, login, session cookies, workspace RBAC, and logout revocation", async () => {
    const saasEnv: Env = {
      ...BASE_ENV,
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_SIGNUP: "true",
      ENCRYPTION_MASTER_KEY: "test-saas-envelope-key-32bytes-minimum!!",
    };

    // Unauthenticated call to protected API returns 401
    const unauthDash = await worker.fetch(req("/api/dashboard"), saasEnv, CTX);
    expect(unauthDash.status).toBe(401);

    // Public session endpoint advertises open SaaS registration
    const anonSessRes = await worker.fetch(req("/api/saas/session"), saasEnv, CTX);
    expect(anonSessRes.status).toBe(200);
    expect(await anonSessRes.json()).toMatchObject({
      authenticated: false,
      authMode: "unauthenticated",
      saasRegistrationOpen: true,
    });

    // 1. Self-service customer registration
    const regRes = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          email: "Founder@AcmeCloud.vn",
          password: "StrongPassword!2026",
          displayName: "Minh Nguyen",
          workspaceName: "Acme Vietnam",
        }),
      }),
      saasEnv,
      CTX,
    );
    expect(regRes.status).toBe(201);
    const ownerToken = extractCookieToken(regRes.headers.get("set-cookie"));
    expect(ownerToken.startsWith("mv_sess_")).toBe(true);

    const ownerCookie = { Cookie: `mv_session=${encodeURIComponent(ownerToken)}` };
    const authSessRes = await worker.fetch(
      req("/api/saas/session", { headers: ownerCookie }),
      saasEnv,
      CTX,
    );
    expect(authSessRes.status).toBe(200);
    const authSess = (await authSessRes.json()) as {
      authenticated: boolean;
      authMode: string;
      user: { email: string };
      workspace: { name: string; role: string; mode: string };
    };
    expect(authSess).toMatchObject({
      authenticated: true,
      authMode: "saas-session",
      user: { email: "founder@acmecloud.vn" },
      workspace: { name: "Acme Vietnam", role: "owner", mode: "BYOC" },
    });

    // On FREE plan (seatsLimit = 1), inviting a 2nd seat returns 402 PLAN_LIMIT_EXCEEDED
    const blockedInvite = await worker.fetch(
      req("/api/saas/workspace/members", {
        method: "POST",
        headers: { ...H, ...ownerCookie },
        body: JSON.stringify({
          email: "staff@acmecloud.vn",
          displayName: "Staff User",
          role: "member",
        }),
      }),
      saasEnv,
      CTX,
    );
    expect(blockedInvite.status).toBe(402);

    // Upgrade workspace to PRO (seatsLimit = 3) so invitation succeeds
    await DB.prepare(`UPDATE workspaces SET plan = 'PRO' WHERE slug LIKE 'acme%'`).run();
    const wsRow = await DB.prepare(`SELECT id FROM workspaces WHERE name = 'Acme Vietnam' LIMIT 1`).first<{ id: string }>();
    await DB.prepare(
      `INSERT INTO workspace_subscriptions (workspace_id, plan, provider, status, seats_limit, domains_limit, sends_per_day_limit, updated_at)
       VALUES (?1, 'PRO', 'manual', 'ACTIVE', 3, 5, 300, ?2)
       ON CONFLICT(workspace_id) DO UPDATE SET plan = 'PRO', status = 'ACTIVE', seats_limit = 3`,
    )
      .bind(wsRow!.id, new Date().toISOString())
      .run();

    // Owner creates an expiring workspace invitation (no plaintext password sent by inviter)
    const inviteRes = await worker.fetch(
      req("/api/saas/workspace/members", {
        method: "POST",
        headers: { ...H, ...ownerCookie },
        body: JSON.stringify({
          email: "staff@acmecloud.vn",
          displayName: "Staff User",
          role: "member",
        }),
      }),
      { ...saasEnv, ENVIRONMENT: "development" },
      CTX,
    );
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { inviteUrl?: string };
    const inviteToken = new URLSearchParams(inviteBody.inviteUrl!.split("?")[1] ?? "").get("token")!;
    expect(inviteToken.length).toBeGreaterThan(10);

    // Staff accepts invitation and sets their own password
    const acceptRes = await worker.fetch(
      req("/api/saas/workspace/invitations/accept", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          token: inviteToken,
          password: "StaffPassword!2026",
          displayName: "Staff User",
        }),
      }),
      saasEnv,
      CTX,
    );
    expect(acceptRes.status).toBe(200);

    // Member logs in with their newly chosen password
    const memberLogin = await worker.fetch(
      req("/api/saas/auth/login", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          email: "staff@acmecloud.vn",
          password: "StaffPassword!2026",
        }),
      }),
      saasEnv,
      CTX,
    );
    expect(memberLogin.status).toBe(200);
    const memberToken = extractCookieToken(memberLogin.headers.get("set-cookie"));
    const memberCookie = { Cookie: `mv_session=${encodeURIComponent(memberToken)}` };

    // Member can view AI status (200) but is blocked from mutating workspace AI config (403)
    const memberAiRead = await worker.fetch(
      req("/api/ai/status", { headers: memberCookie }),
      saasEnv,
      CTX,
    );
    expect(memberAiRead.status).toBe(200);

    const memberAiMutate = await worker.fetch(
      req("/api/ai/config", {
        method: "PUT",
        headers: { ...H, ...memberCookie },
        body: JSON.stringify({ generationMode: "workers-only" }),
      }),
      saasEnv,
      CTX,
    );
    expect(memberAiMutate.status).toBe(403);

    // Logout revokes session token immediately
    const logoutRes = await worker.fetch(
      req("/api/saas/auth/logout", {
        method: "POST",
        headers: { ...H, ...ownerCookie },
      }),
      saasEnv,
      CTX,
    );
    expect(logoutRes.status).toBe(200);

    const afterLogout = await worker.fetch(
      req("/api/dashboard", { headers: ownerCookie }),
      saasEnv,
      CTX,
    );
    expect(afterLogout.status).toBe(401);
  });

  it("verifies BYOC Cloudflare tokens (MANAGED & EPHEMERAL) and auto-provisions customer stack & mailbox", async () => {
    // Regression guard (P0-2): an Access-protected instance must reject public signup even when `users` is empty.
    const blockedReg = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          email: "intruder@attacker.example",
          password: "CloudPassword!2026",
          workspaceName: "Takeover",
        }),
      }),
      {
        ...BASE_ENV,
        CF_ACCESS_AUD: "aud-test",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        SAAS_PUBLIC_SIGNUP: "false",
      },
      CTX,
    );
    expect(blockedReg.status).toBe(403);

    const env: Env = {
      ...BASE_ENV,
      SAAS_PUBLIC_SIGNUP: "true",
      MAIL_WORKER_NAME: "mail-vault-worker",
      ENCRYPTION_MASTER_KEY: "byoc-provisioning-master-key-test-2026",
    };

    // Create a workspace via register endpoint
    const regRes = await worker.fetch(
      req("/api/saas/auth/register", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          email: "cloud@customer.example",
          password: "CloudPassword!2026",
          workspaceName: "Customer BYOC",
        }),
      }),
      env,
      CTX,
    );
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as { workspace: { id: string } };
    const wsId = regBody.workspace.id;

    // Stateful mock of customer's Cloudflare REST API v4
    let dnsRecords: Array<Record<string, unknown>> = [];
    let catchAllRule: Record<string, unknown> = {
      enabled: false,
      matchers: [{ type: "all" }],
      actions: [{ type: "drop" }],
    };

    const cfAccId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const cfZoneId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const cfMockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const ok = (result: unknown, extra?: Record<string, unknown>) =>
        new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      if (url.includes("/accounts?per_page=")) {
        return ok([{ id: cfAccId, name: "Customer Cloudflare Org" }]);
      }
      if (url.includes("/zones?")) {
        return ok(
          [
            {
              id: cfZoneId,
              name: "customer.example",
              status: "active",
              type: "full",
              account: { id: cfAccId, name: "Customer Cloudflare Org" },
            },
          ],
          { result_info: { page: 1, per_page: 50, total_pages: 1, count: 1, total_count: 1 } },
        );
      }
      if (url.endsWith(`/zones/${cfZoneId}`) && method === "GET") {
        return ok({
          id: cfZoneId,
          name: "customer.example",
          status: "active",
          type: "full",
          account: { id: cfAccId, name: "Customer Cloudflare Org" },
        });
      }
      if (url.includes("/d1/database") && method === "GET") return ok([]);
      if (url.includes("/d1/database") && method === "POST") {
        return ok({ uuid: "d1-uuid-created", name: "mail-vault-db" });
      }
      if (url.includes("/r2/buckets") && method === "GET") return ok({ buckets: [] });
      if (url.includes("/r2/buckets") && method === "POST") return ok({ name: "created" });
      if (url.includes("/queues") && method === "GET") return ok([]);
      if (url.includes("/queues") && method === "POST") return ok({ queue_id: "q-1" });
      if (url.includes("/vectorize/v2/indexes") && method === "GET") return ok([]);
      if (url.includes("/vectorize/v2/indexes") && method === "POST") return ok({ name: "mailvault-messages" });
      if (url.includes("/dns_records") && method === "GET") return ok(dnsRecords);
      if (url.includes("/dns_records") && method === "POST") {
        const rec = { id: `dns-${dnsRecords.length + 1}`, ...(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>) };
        dnsRecords.push(rec);
        return ok(rec);
      }
      if (url.includes("/email/routing/dns") && method === "GET") {
        return ok([
          { type: "MX", name: "customer.example", content: "route1.mx.cloudflare.net", priority: 69 },
        ]);
      }
      if (url.includes("/email/routing/enable") && method === "POST") {
        dnsRecords = [
          {
            id: "mx-cf-1",
            type: "MX",
            name: "customer.example",
            content: "route1.mx.cloudflare.net",
            priority: 69,
          },
        ];
        return ok({ enabled: true, status: "ready" });
      }
      if (url.includes("/email/routing") && !url.includes("/rules") && method === "GET") {
        return ok({ enabled: dnsRecords.length > 0, status: dnsRecords.length > 0 ? "ready" : "unconfigured" });
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "GET") {
        return ok(catchAllRule);
      }
      if (url.includes("/email/routing/rules/catch_all") && method === "PUT") {
        catchAllRule = {
          enabled: true,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: ["mail-vault-worker"] }],
        };
        return ok(catchAllRule);
      }
      if (url.includes("/email/sending") && method === "GET") return ok([]);
      if (url.includes("/email/sending") && method === "POST") {
        return ok({ name: "send.customer.example", enabled: true, tag: "tag-send-1" });
      }
      return ok({});
    };

    // 1. Test EPHEMERAL zero-retention connection first
    const ephemeralSummary = await connectCustomerCloudflare(
      env,
      wsId,
      {
        apiToken: "cf_ephemeral_token_1234567890_wxyz",
        storageMode: "EPHEMERAL",
      },
      cfMockFetch,
    );
    expect(ephemeralSummary.hasStoredToken).toBe(false);
    expect(ephemeralSummary.tokenHint).toBe("••••wxyz");
    const ephemeralRow = await DB.prepare(
      `SELECT encrypted_token FROM byoc_connections WHERE workspace_id = ?1`,
    )
      .bind(wsId)
      .first<{ encrypted_token: string | null }>();
    expect(ephemeralRow?.encrypted_token).toBeNull();

    // 2. Connect in MANAGED AES-256-GCM vault mode and run 1-click full stack provisioning
    const managedSummary = await connectCustomerCloudflare(
      env,
      wsId,
      {
        apiToken: "cf_managed_token_1234567890_9abc",
        storageMode: "MANAGED",
      },
      cfMockFetch,
    );
    expect(managedSummary.connected).toBe(true);
    expect(managedSummary.hasStoredToken).toBe(true);
    expect(managedSummary.tokenHint).toBe("••••9abc");
    expect(managedSummary.zones.map((z) => z.name)).toEqual(["customer.example"]);

    const report = await provisionCustomerByocStack(
      env,
      wsId,
      {
        zoneId: cfZoneId,
        primaryLocal: "founder",
        provisionInfra: true,
        provisionDomain: true,
        allowTakeover: false,
      },
      cfMockFetch,
    );

    expect(report.status).toBe("SUCCEEDED");
    expect(report.resources).toMatchObject({
      accountId: cfAccId,
      d1DatabaseId: "d1-uuid-created",
      domain: "customer.example",
      primaryAlias: "founder@customer.example",
      sendingDomain: "send.customer.example",
    });
    expect(report.steps.every((s) => s.status === "created" || s.status === "ok" || s.status === "existing")).toBe(
      true,
    );
  });

  it("evaluates System-1 TypeSafe AI Jev calibrated decisions (/v1/systemone) and falls back deterministically", async () => {
    // 1. Direct TypeSafe AI Jev `/v1/systemone` contract test
    let capturedBody: Record<string, unknown> | null = null;
    const jevFetch: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            category: {
              type: "choice",
              choice: "finance",
              probabilities: { finance: 0.91, primary: 0.06, spam: 0.03 },
              confidence: 0.91,
            },
            phishing: { type: "noul", noul: 0.03 },
            urgency: { type: "score", score: 2.1, confidence: 0.88 },
            needsReply: { type: "noul", noul: 0.76 },
            safeForAutomation: { type: "noul", noul: 0.94 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const jevDecision = await evaluateEmailDecisions(
      {
        subject: "Q4 Cloud Invoice #8821",
        envelopeFrom: "billing@vendor.example",
        headerFrom: "Vendor Billing <billing@vendor.example>",
        replyTo: null,
        aliasAddress: "finance@acme.example",
        authVerdict: AuthVerdict.Trusted,
        auth: null,
        hasAttachments: true,
        attachmentNames: ["invoice-8821.pdf"],
        codeCount: 0,
        textExcerpt: "Please confirm receipt of Q4 invoice #8821 before Friday.",
      },
      {
        decisionEnabled: true,
        typesafeApiKey: "ts_live_jev_key_1234",
        typesafeBaseUrl: "https://api.typesafe.ai/v1/systemone",
        typesafeModel: "jev-latest",
      },
      { fetchImpl: jevFetch },
    );

    expect(capturedBody).toMatchObject({
      model: "jev-latest",
    });
    expect(jevDecision).toMatchObject({
      engine: "typesafe-jev",
      model: "jev-latest",
      category: "finance",
      phishingProb: 0.03,
      urgencyScore: 2.1,
      urgencyLabel: "high",
      needsReplyProb: 0.76,
      needsReply: true,
      safeForAutomation: true,
    });

    // 2. Route persistence + heuristic fallback test on real D1/R2 message
    const domainId = newId();
    const aliasId = newId();
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
       VALUES (?1, ?2, 'acme.example', 'active', 'full', 'READY', 'ENABLED')`,
    )
      .bind(domainId, `zone-${domainId.slice(0, 8)}`)
      .run();
    await DB.prepare(
      `INSERT INTO aliases (id, domain_id, local_part, address, status)
       VALUES (?1, ?2, 'ceo', 'ceo@acme.example', 'ACTIVE')`,
    )
      .bind(aliasId, domainId)
      .run();

    const parsedKey = `parsed/${newId()}.json`;
    await putParsed(BUCKET, parsedKey, {
      text: "URGENT WIRE: Verify your password and send gift card immediately or account suspended!",
      html: null,
    });
    const spoofMsgId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `<spoof-${newId()}@bad.example>`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "attacker@evil-mailer.example",
      envelopeTo: "ceo@acme.example",
      headerFrom: "CEO Office <ceo@acme.example>",
      headerTo: "ceo@acme.example",
      replyTo: "drop@offshore.example",
      subject: "Urgent wire transfer required",
      preview: "URGENT WIRE",
      receivedAt: nowIso(),
      rawSize: 320,
      rawR2Key: `raw/${newId()}.eml`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Spoofed,
      auth: null,
    });
    if (!spoofMsgId) throw new Error("failed to insert spoofed message");

    const analyzeRes = await worker.fetch(
      req(`/api/messages/${spoofMsgId}/analyze`, { method: "POST", headers: H, body: "{}" }),
      BASE_ENV,
      CTX,
    );
    expect(analyzeRes.status).toBe(200);
    const analyzed = (await analyzeRes.json()) as { decision: { engine: string; category: string; phishingProb: number; safeForAutomation: boolean } };
    expect(analyzed.decision.engine).toBe("heuristic-fallback");
    expect(analyzed.decision.phishingProb).toBeGreaterThan(0.75);
    expect(analyzed.decision.category).toBe("spam");
    expect(analyzed.decision.safeForAutomation).toBe(false);

    // Persisted onto message detail
    const detailRes = await worker.fetch(req(`/api/messages/${spoofMsgId}`), BASE_ENV, CTX);
    const detail = (await detailRes.json()) as { aiCategory?: string; aiDecision?: { phishingProb: number } };
    expect(detail.aiCategory).toBe("spam");
    expect(detail.aiDecision?.phishingProb).toBeGreaterThan(0.75);
  });

  it("runs System-2 FPT AI Factory and Cloudflare Workers AI in parallel consensus with automatic failover", async () => {
    const domainId = newId();
    const aliasId = newId();
    await DB.prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
       VALUES (?1, ?2, 'dual.example', 'active', 'full', 'READY', 'ENABLED')`,
    )
      .bind(domainId, `zone-${domainId.slice(0, 8)}`)
      .run();
    await DB.prepare(
      `INSERT INTO aliases (id, domain_id, local_part, address, status)
       VALUES (?1, ?2, 'sales', 'sales@dual.example', 'ACTIVE')`,
    )
      .bind(aliasId, domainId)
      .run();

    const parsedKey = `parsed/${newId()}.json`;
    await putParsed(BUCKET, parsedKey, {
      text: "Chào team, vui lòng gửi báo giá gói Enterprise BYOC cho 200 nhân sự trước thứ Sáu nhé?",
      html: null,
    });
    const msgId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `<lead-${newId()}@client.vn>`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "procurement@client.vn",
      envelopeTo: "sales@dual.example",
      headerFrom: "Procurement <procurement@client.vn>",
      headerTo: "sales@dual.example",
      subject: "Yêu cầu báo giá Enterprise BYOC",
      preview: "Chào team, vui lòng gửi báo giá",
      receivedAt: nowIso(),
      rawSize: 410,
      rawR2Key: `raw/${newId()}.eml`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
    });
    if (!msgId) throw new Error("failed to insert lead message");

    let workersCalls = 0;
    let fptCalls = 0;
    let fptShouldFail = false;

    const dualEnv: Env = {
      ...BASE_ENV,
      AI: {
        run: async () => {
          workersCalls += 1;
          return {
            response: JSON.stringify({
              summary: "Bản tóm tắt dự phòng từ Cloudflare Workers AI.",
              keyPoints: ["Khách hỏi gói Enterprise 200 user"],
              actionItems: ["Gửi báo giá trước thứ Sáu"],
              replies: [
                { tone: "concise", label: "Xác nhận", body: "Chúng tôi sẽ gửi báo giá trước thứ Sáu." },
                { tone: "professional", label: "Chuyên nghiệp", body: "Cảm ơn quý công ty, bộ phận kinh doanh sẽ gửi báo giá chi tiết." },
                { tone: "friendly", label: "Thân thiện", body: "Chào bạn, mình gửi ngay bảng giá Enterprise chiều nay nhé!" },
              ],
            }),
          };
        },
      } as unknown as Ai,
    };

    // Save FPT AI Factory config via API (encrypts API key in D1 vault)
    const cfgRes = await worker.fetch(
      req("/api/ai/config", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({
          generationMode: "parallel",
          fptBaseUrl: "https://mkp-api.fptcloud.com/v1",
          fptModel: "Qwen/Qwen2.5-72B-Instruct",
          fptApiKey: "fpt_live_secret_key_7788",
        }),
      }),
      dualEnv,
      CTX,
    );
    expect(cfgRes.status).toBe(200);
    const cfgStatus = (await cfgRes.json()) as { fptConfigured: boolean; fptKeyHint: string };
    expect(cfgStatus).toMatchObject({ fptConfigured: true, fptKeyHint: "••••7788" });

    // Stub global fetch for FPT AI Factory endpoint
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mkp-api.fptcloud.com/v1/chat/completions") {
        fptCalls += 1;
        if (fptShouldFail) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            model: "Qwen/Qwen2.5-72B-Instruct",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Khách hàng yêu cầu báo giá gói Enterprise BYOC cho 200 nhân sự trước thứ Sáu.",
                    keyPoints: ["Quy mô 200 nhân sự", "Hạn chót thứ Sáu"],
                    actionItems: ["Soạn và gửi báo giá Enterprise BYOC"],
                    replies: [
                      { tone: "concise", label: "Ngắn gọn", body: "Đã nhận yêu cầu, chúng tôi sẽ gửi trước thứ Sáu." },
                      { tone: "professional", label: "Trang trọng", body: "Kính gửi bộ phận mua sắm, chúng tôi xin gửi báo giá gói 200 nhân sự trước thứ Sáu." },
                      { tone: "friendly", label: "Cởi mở", body: "Cảm ơn bạn đã quan tâm, team gửi báo giá ngay hôm nay nhé!" },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });

    // 1. Both FPT AI Factory and Workers AI run in parallel -> parallel-consensus
    const sumRes = await worker.fetch(
      req(`/api/messages/${msgId}/summarize`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ lang: "vi", includeThread: true }),
      }),
      dualEnv,
      CTX,
    );
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as {
      provider: string;
      data: { summary: string; keyPoints: string[]; actionItems: string[] };
    };
    expect(sumJson.provider).toBe("parallel-consensus");
    expect(sumJson.data.summary).toContain("200 nhân sự");
    expect(fptCalls).toBe(1);
    expect(workersCalls).toBe(1);

    // 2. Smart replies return 3 structured options
    const replyRes = await worker.fetch(
      req(`/api/messages/${msgId}/smart-reply`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ lang: "vi" }),
      }),
      dualEnv,
      CTX,
    );
    expect(replyRes.status).toBe(200);
    const replyJson = (await replyRes.json()) as {
      provider: string;
      data: { replies: Array<{ tone: string; body: string }> };
    };
    expect(replyJson.provider).toBe("parallel-consensus");
    expect(replyJson.data.replies).toHaveLength(3);

    // 3. FPT AI Factory experiences 503 outage -> immediate failover to already-running Workers AI
    fptShouldFail = true;
    const failoverRes = await worker.fetch(
      req(`/api/messages/${msgId}/summarize`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ lang: "vi", includeThread: false }),
      }),
      dualEnv,
      CTX,
    );
    expect(failoverRes.status).toBe(200);
    const failoverJson = (await failoverRes.json()) as {
      provider: string;
      data: { summary: string };
    };
    expect(failoverJson.provider).toBe("workers-ai");
    expect(failoverJson.data.summary).toContain("Cloudflare Workers AI");
  });
});
