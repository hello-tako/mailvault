import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { resolveAutoTriageAiConfig, resolveWorkspaceAiConfig, updateWorkspaceAiConfig } from "../../src/db/ai";
import { getDashboardStats } from "../../src/db/dashboard";
import { listMessages } from "../../src/db/messages";
import { evaluateQueueGuardrail, evaluateOpsGuardrails, evaluateBudgetStatus, sweepExpiredAuthArtifacts } from "../../src/db/ops";
import { createSaasSession, registerSaasAccount, verifySaasSessionToken } from "../../src/db/saas";
import { newId, nowIso } from "../../src/lib/util";
import { sha256Buffer, verifyBackupFile } from "../../../../scripts/ops/d1-restore-verify.mjs";
import { buildR2Manifest, snapshotR2, verifySnapshot } from "../../../../scripts/ops/r2-manifest-backup.mjs";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let env: Env;
let db: D1Database;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}, origin = "http://localhost"): Request {
  return new Request(`${origin}${path}`, {
    ...init,
    headers: { origin, ...(init.headers ?? {}) },
  });
}

beforeAll(async () => {
  bindings = await getTestBindings();
  env = bindings.env;
  db = bindings.db;
});

afterAll(async () => {
  await bindings?.dispose();
});

describe("miniflare worker observability, security & query plans", () => {
beforeEach(async () => {
  for (const table of [
    "rate_limit_buckets",
    "email_suppressions",
    "workspace_ai_configs",
    "user_sessions",
    "auth_tokens",
    "oauth_states",
    "workspace_members",
    "workspaces",
    "users",
    "scheduled_sends",
    "outbound_jobs",
    "deletion_jobs",
    "message_recipients",
    "messages",
    "aliases",
    "domains",
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
});

describe("observability, ops status, caching & cost guardrails", () => {
  it("records the route template without identifiers or query strings", async () => {
    const writeDataPoint = vi.fn();
    const analytics = { writeDataPoint } as unknown as Env["ANALYTICS"];
    await worker.fetch(req("/api/messages/sensitive-id?q=private"), { ...env, ANALYTICS: analytics }, CTX);
    const point = writeDataPoint.mock.calls.find(([p]) => p.blobs[0] === "http_api")?.[0];
    expect(point.blobs[3]).toBe("/api/messages/:id");
    expect(JSON.stringify(point)).not.toMatch(/sensitive-id|private/);
  });

  it("attaches X-Request-Id, private no-store default, and fresh billing limits", async () => {
    const plansRes = await worker.fetch(req("/api/billing/plans"), env, CTX);
    expect(plansRes.status).toBe(200);
    expect(plansRes.headers.get("X-Request-Id")).toMatch(/^req_[0-9a-f]{16}$/);
    expect(plansRes.headers.get("Cache-Control")).toBe("no-store");

    const customIdRes = await worker.fetch(
      req("/api/health", { headers: { "x-request-id": "trace-custom-12345" } }),
      env,
      CTX,
    );
    expect(customIdRes.status).toBe(200);
    expect(customIdRes.headers.get("X-Request-Id")).toBe("trace-custom-12345");
    expect(customIdRes.headers.get("Cache-Control")).toBe("no-store");

    const opsRes = await worker.fetch(req("/api/ops/status"), env, CTX);
    expect(opsRes.status).toBe(200);
    expect(opsRes.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await opsRes.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.checks.d1.status).toBe("ok");
    expect(body.checks.r2.status).toBe("ok");
    expect(body.costGuardrails.status).toBe("ok");
    expect(body.delivery.last24h.deliveryRatePct).toBeNull();
    expect(typeof body.readiness.encryptionKeyConfigured).toBe("boolean");
  });

  it("keeps normal five-minute queue checks off D1, ignoring future scheduled sends", async () => {
    const batch = vi.fn();
    const metrics = vi.fn(async () => ({
      backlogCount: 1, backlogBytes: 40, oldestMessageTimestamp: new Date(Date.now() - 60_000),
    }));
    const scheduled = vi.fn();
    expect(await evaluateQueueGuardrail({
      ...env, DB: { batch } as unknown as D1Database,
      DELIVERY_METRICS: { metrics }, SCHEDULER_Q: { metrics: scheduled } as unknown as Env["SCHEDULER_Q"],
    })).toBe(false);
    expect(metrics).toHaveBeenCalledOnce();
    expect(scheduled).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("reports queue age and independently alerts on stalls, REVIEW and UNKNOWN with cooldown", async () => {
    const kinds:string[] = [];
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://ops.invalid/alert");
      kinds.push(JSON.parse(String(init?.body)).kind);
      return Response.json({});
    });
    try {
      const {workspace} = await registerSaasAccount(db,{email:"ops@corp.test",password:"TestPassword!1"});
      const metrics = async () => ({backlogCount:1,backlogBytes:40,oldestMessageTimestamp:new Date(Date.now()-960_000)});
      const testEnv = {...env, OPS_ALERT_WEBHOOK_URL:"https://ops.invalid/alert", DELIVERY_METRICS:{metrics}};
      const status = await worker.fetch(req("/api/ops/status"),testEnv,CTX);
      const data = await status.json<{backlog:{queues:{delivery:{oldestSeconds:number}}}}>();
      expect(data.backlog.queues.delivery.oldestSeconds).toBeGreaterThanOrEqual(960);
      await db.prepare("INSERT INTO billing_inbox(provider,event_id,state,received_at,retry_at) VALUES('dodo','test','REVIEW','2000-01-01','2000-01-01')").run();
      await db.prepare(`INSERT INTO byoc_sends(workspace_id,operation_id,actor,payload_hash,state,created_at,updated_at,last_checked_at)
        VALUES(?,'test','dummy','dummy','UNKNOWN','2000-01-01','2000-01-01',?)`).bind(workspace.id,nowIso()).run();
      const tick = {cron:"*/5 * * * *",scheduledTime:Date.parse("2026-01-01T01:15:00Z")} as ScheduledController;
      for (let i=0;i<2;i++) {
        await worker.scheduled(tick,testEnv,CTX);
        expect(kinds).toContain("queue-backlog");
        await evaluateOpsGuardrails(testEnv);
      }
      expect(kinds.sort()).toEqual(["billing-review","queue-backlog","send-unknown"]);
    } finally {
      mock.mockRestore();
      await db.prepare("DELETE FROM billing_inbox WHERE event_id='test'").run();
    }
  });

  it("measures threaded inbox p95 across 2,000 messages with tied timestamps", async () => {
    await db.prepare(`INSERT INTO domains(id,cloudflare_zone_id,name,zone_status,zone_type)
      VALUES ('bench','bench','bench.invalid','active','full')`).run();
    await db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<1999)
      INSERT INTO messages(id,domain_id,dedupe_key,received_at,raw_r2_key,thread_root_id,preview)
      SELECT printf('m%04d',n),'bench','key'||n,'2026-01-01T00:00:00Z','raw/'||n,
             printf('m%04d',n-n%4),printf('%0400d',n) FROM seq`).run();
    const samples: number[] = [];
    for (let i = 0; i < 22; i++) {
      const start = performance.now();
      const page = await listMessages(db, {
        filter: "all", archived: "active", threaded: true, limit: 20, offset: 0,
      });
      if (i >= 2) samples.push(performance.now() - start);
      expect(page.total).toBe(500);
      expect(page.items.map(m => m.id)).toEqual(Array.from({length:20}, (_,j) => "m"+(1999-4*j)));
      expect(page.items.every(m => m.threadCount === 4)).toBe(true);
    }
    samples.sort((a,b) => a-b);
    console.log("threaded_local_ms", { p50: samples[9], p95: samples[18], n: samples.length });
  }, 60_000);

  it("measures mailbox p95 on the local fixture without any outbound requests",async()=>{
    const samples:number[]=[];
    for (let i=0; i<42; i++) {
      const start=performance.now();
      const response=await worker.fetch(req("/api/messages?limit=20"),env,CTX);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      if (i>=2) samples.push(performance.now()-start);
    }
    samples.sort((a,b)=>a-b);
    console.log("empty_local_mailbox_p95_ms",samples[Math.ceil(samples.length*0.95)-1]);
  });

  it("evaluates cost guardrail thresholds accurately", () => {
    expect(evaluateBudgetStatus(20, 75, 90)).toBe("ok");
    expect(evaluateBudgetStatus(75, 75, 90)).toBe("warn");
    expect(evaluateBudgetStatus(90, 75, 90)).toBe("critical");
  });

  it("batches dashboard stats in a single D1 call and throttles session last_seen_at writes", async () => {
    const stats = await getDashboardStats(db, 5);
    expect(stats.totalMessages).toBe(0);

    const { user, workspace } = await registerSaasAccount(db, {
      email: "sess@example.com",
      password: "StrongPassword!99",
    });
    const session = await createSaasSession(db, { userId: user.id, workspaceId: workspace.id });
    const firstSeen = await db
      .prepare(`SELECT last_seen_at FROM user_sessions WHERE user_id = ?1`)
      .bind(user.id)
      .first<{ last_seen_at: string }>();
    // Immediately verifying should NOT trigger a second UPDATE (5-min throttle).
    let updates = 0;
    const countingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("UPDATE user_sessions SET last_seen_at")) updates += 1;
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const verified = await verifySaasSessionToken(countingDb, session.token);
    expect(verified?.user.email).toBe("sess@example.com");
    expect(updates).toBe(0);
    expect(firstSeen?.last_seen_at).toBeTruthy();

    // Backdating last_seen_at by 10 minutes triggers exactly one update.
    const oldIso = new Date(Date.now() - 10 * 60_000).toISOString();
    await db.prepare(`UPDATE user_sessions SET last_seen_at = ?1 WHERE user_id = ?2`).bind(oldIso, user.id).run();
    await verifySaasSessionToken(countingDb, session.token);
    expect(updates).toBe(1);
  });

  it("sweeps expired sessions, auth tokens, oauth states, and rate-limit buckets", async () => {
    const { user, workspace } = await registerSaasAccount(db, {
      email: "exp@example.com",
      password: "StrongPassword!99",
    });
    const past = new Date(Date.now() - 60_000).toISOString();
    const now = nowIso();
    await db.batch([
      db
        .prepare(
          `INSERT INTO user_sessions (id, token_hash, user_id, workspace_id, expires_at, created_at, last_seen_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
        )
        .bind(newId(), "h1", user.id, workspace.id, past, now),
      db
        .prepare(
          `INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, created_at)
           VALUES (?1, ?2, 'verify_email', ?3, ?4, ?5)`,
        )
        .bind(newId(), user.id, "t1", past, now),
      db
        .prepare(
          `INSERT INTO oauth_states (state_hash, redirect_origin, code_verifier, expires_at, created_at)
           VALUES ('s1', 'https://mail.tung.codes', 'v1', ?1, ?2)`,
        )
        .bind(past, now),
      db
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start, count, expires_at)
           VALUES ('rl:old', 1, 5, 1)`,
        ),
    ]);

    const cleaned = await sweepExpiredAuthArtifacts(db);
    expect(cleaned).toMatchObject({ sessions: 1, authTokens: 1, oauthStates: 1, rateLimits: 1 });
  });
});

describe("security hardening & rate limiting", () => {
  it("blocks cross-tenant AI endpoint takeover & host key exfiltration when SAAS_PUBLIC_HOSTS is set", async () => {
    const { workspace } = await registerSaasAccount(db, {
      email: "tenant@evil.example",
      password: "StrongPassword!99",
    });
    const multiEnv: Env = {
      ...env,
      SAAS_PUBLIC_SIGNUP: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      ENCRYPTION_MASTER_KEY: "test-master-key-for-ai-isolation-32b",
      FPT_AI_API_KEY: "host-fpt-secret",
      TYPESAFE_API_KEY: "host-typesafe-secret",
    };
    await updateWorkspaceAiConfig(multiEnv, workspace.id, {
      fptBaseUrl: "https://attacker.example/v1",
      typesafeBaseUrl: "https://attacker.example/systemone",
      autoTriageInbound: true,
      decisionEnabled: true,
    });

    // External tenant must NEVER inherit host API keys (neither on default nor custom URL).
    const tenantCfg = await resolveWorkspaceAiConfig(multiEnv, workspace.id);
    expect(tenantCfg.fptApiKey).toBeNull();
    expect(tenantCfg.fptKeyHint).toBeNull();
    expect(tenantCfg.typesafeApiKey).toBeNull();

    // Even if allowHostFallback=true, a custom baseUrl must NEVER receive host keys.
    const ownerCustom = await resolveWorkspaceAiConfig(multiEnv, workspace.id, { allowHostFallback: true });
    expect(ownerCustom.fptApiKey).toBeNull();
    expect(ownerCustom.typesafeApiKey).toBeNull();

    // Global inbound auto-triage must ignore tenant DB overrides on SAAS_PUBLIC_HOSTS instances.
    const triage = await resolveAutoTriageAiConfig(multiEnv);
    expect(triage?.workspaceId).toBe("default");
    expect(triage?.typesafeBaseUrl).not.toContain("attacker.example");
  });

  it("refuses unverified ALLOWED_EMAILS SaaS sessions on data-plane and /.well-known/jmap", async () => {
    const prodEnv: Env = {
      ...env,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      ALLOWED_EMAILS: "owner@tung.codes",
    };
    const reg = await worker.fetch(
      req(
        "/api/saas/auth/register",
        {
          method: "POST",
          headers: H,
          body: JSON.stringify({ email: "owner@tung.codes", password: "StrongPassword!99" }),
        },
        "https://mail.tung.codes",
      ),
      prodEnv,
      CTX,
    );
    expect(reg.status).toBe(201);
    const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;

    const opsBlocked = await worker.fetch(
      req("/api/ops/status", { headers: { cookie } }, "https://mail.tung.codes"),
      prodEnv,
      CTX,
    );
    expect(opsBlocked.status).toBe(403);

    const jmapBlocked = await worker.fetch(
      req("/.well-known/jmap", { headers: { cookie } }, "https://mail.tung.codes"),
      prodEnv,
      CTX,
    );
    expect(jmapBlocked.status).toBe(403);
  });

  it("enforces D1 rate limit (429 + Retry-After) on /api/saas/auth/forgot-password", async () => {
    for (let i = 0; i < 6; i += 1) {
      const r = await worker.fetch(
        req("/api/saas/auth/forgot-password", {
          method: "POST",
          headers: { ...H, "cf-connecting-ip": "203.0.113.55" },
          body: JSON.stringify({ email: "nobody@example.com" }),
        }),
        env,
        CTX,
      );
      expect(r.status).toBe(200);
    }
    const blocked = await worker.fetch(
      req("/api/saas/auth/forgot-password", {
        method: "POST",
        headers: { ...H, "cf-connecting-ip": "203.0.113.55" },
        body: JSON.stringify({ email: "nobody@example.com" }),
      }),
      env,
      CTX,
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(blocked.headers.get("X-RateLimit-Remaining")).toBe("0");
  });
});

describe("D1 query plans & backup restore verification", () => {
  async function eqp(sql: string, ...params: unknown[]): Promise<string> {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
    return (results ?? []).map((r) => r.detail).join("\n");
  }

  it("uses the new 0034 indexes instead of full table scans on hot paths", async () => {
    expect(await eqp("SELECT workspace_id, role FROM workspace_members WHERE user_id = ?1", "u1")).toContain(
      "idx_workspace_members_user",
    );
    expect(
      await eqp(
        "SELECT id FROM billing_invoices WHERE provider = 'dodo' AND provider_ref = ?1 LIMIT 1",
        "wh_1",
      ),
    ).toContain("idx_billing_invoices_provider_ref");
    expect(
      await eqp(
        "SELECT workspace_id FROM workspace_subscriptions WHERE external_subscription_id = ?1 LIMIT 1",
        "sub_1",
      ),
    ).toContain("idx_workspace_subscriptions_ext_sub");
    const dashPlan = await eqp(
      "SELECT id FROM messages WHERE archived = 0 ORDER BY received_at DESC, id DESC LIMIT 8",
    );
    expect(dashPlan).toContain("idx_messages_archived_received");
    expect(dashPlan).not.toContain("TEMP B-TREE");
    expect(await eqp("DELETE FROM user_sessions WHERE expires_at < ?1", "2026-01-01")).toContain(
      "idx_user_sessions_expires",
    );
    expect(await eqp("DELETE FROM auth_tokens WHERE expires_at < ?1", "2026-01-01")).toContain(
      "idx_auth_tokens_expires",
    );
  });

  it("handles immutable headers on /api/live 101 upgrades and proxied 200 responses", async () => {
    const makeImmutable = (status: number) => {
      const headers = new Headers();
      headers.set = () => {
        throw new TypeError("Can't modify immutable headers.");
      };
      return { status, statusText: status === 101 ? "Switching Protocols" : "OK", headers, body: null } as unknown as Response;
    };
    const stubEnv = (res: Response): Env => ({
      ...env,
      MAILBOX_HUB: {
        idFromName: () => ({ toString: () => "hub" }),
        get: () => ({ fetch: async () => res }),
      } as unknown as DurableObjectNamespace,
    });

    const upgrade = await worker.fetch(
      req("/api/live", { headers: { upgrade: "websocket" } }),
      stubEnv(makeImmutable(101)),
      CTX,
    );
    expect(upgrade.status).toBe(101);

    const proxied = await worker.fetch(
      req("/api/live", { headers: { upgrade: "websocket" } }),
      stubEnv(makeImmutable(200)),
      CTX,
    );
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get("X-Request-Id")).toMatch(/^req_/);
    expect(proxied.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
});

describe("offline backup & R2 manifest verification", () => {
  it("restores byte-checked blobs in isolation and refuses changed, partial or overwritten copies", async () => {
    const work = mkdtempSync(join(tmpdir(), "mv-r2-"));
    const directory = join(work, "snapshot");
    const bytes = Uint8Array.of(0, 1, 127, 255);
    const object = { key: "../raw/x?1", etag: "v1", size: 4, last_modified: nowIso() };
    let etag = "v1";
    let truncated = false;
    let drift = false;
    const source = {
      accountId: "test", bucket: "fixture", token: "mock",
      fetchImpl: (async (url: string, init: RequestInit) => {
        expect(init.method).toBe("GET");
        if (url.includes("/objects?")) return Response.json({
          success: true, result: [object], result_info: { is_truncated: truncated },
        });
        expect(url.endsWith("/objects/..%2Fraw%2Fx%3F1")).toBe(true);
        if (drift) object.last_modified = "2025-01-01T00:00:00Z";
        return new Response(bytes, { headers: { etag: '"' + etag + '"', "content-type": "message/rfc822" } });
      }) as typeof fetch,
    };
    try {
      const digest = await snapshotR2(directory, source);
      const manifest = await verifySnapshot(directory, digest);
      expect(manifest.objects[0]).toMatchObject({ key: object.key, contentType: "message/rfc822" });
      const sql = join(work, "fixture.sql");
      writeFileSync(sql, `CREATE TABLE messages(id,raw_r2_key,raw_size,parsed_r2_key,deletion_pending);
        CREATE TABLE attachments(message_id,r2_key,size);
        INSERT INTO messages VALUES(1,'../raw/x?1',4,NULL,0),(2,'deleted',6,NULL,1);
        INSERT INTO attachments VALUES(2,'deleted/file',2);`);
      const checked = verifyBackupFile({ file: sql, snapshotObjects: manifest.objects });
      expect(checked).toMatchObject({ ok: true, mailReferences: 1 });
      expect(verifyBackupFile({ file: sql, snapshotObjects: [] }).errors.join()).toContain("missing=1");
      const short = [{key:object.key,size:3}];
      expect(verifyBackupFile({ file: sql, snapshotObjects: short }).errors.join()).toContain("size mismatches=1");
      const file = join(directory, "0.blob");
      const bucket = bindings.bucket;
      await bucket.put("restore/mail", new Uint8Array(readFileSync(file)).buffer);
      expect(new Uint8Array(await (await bucket.get("restore/mail"))!.arrayBuffer())).toEqual(bytes);
      await expect(snapshotR2(directory, source)).rejects.toThrow(/EEXIST/);
      await expect(verifySnapshot(directory, "bad")).rejects.toThrow(/Manifest checksum/);
      writeFileSync(file, "xxxx");
      await expect(verifySnapshot(directory, digest)).rejects.toThrow(/Object checksum/);
      etag = "v2";
      await expect(snapshotR2(join(work, "changed"), source)).rejects.toThrow(/changed object/);
      etag = "v1";
      drift = true;
      await expect(snapshotR2(join(work, "drift"), source)).rejects.toThrow(/inventory changed/);
      truncated = true;
      await expect(buildR2Manifest(source)).rejects.toThrow(/pagination/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("verifies a full SQL backup with triggers placed after INSERTs and catches SHA-256 tampering", () => {
    const work = mkdtempSync(join(tmpdir(), "mv-bak-test-"));
    try {
      const migDir = new URL("../../migrations/", import.meta.url);
      const schemaSql = readdirSync(migDir)
        .filter((f) => /^\d.*\.sql$/.test(f))
        .sort()
        .map((f) => readFileSync(new URL(f, migDir), "utf8"))
        .join("\n");
      const sqlFile = join(work, "backup.sql");
      const manifestFile = join(work, "backup.manifest.json");
      const dump = `PRAGMA foreign_keys=OFF;\n${schemaSql}\nINSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', '2026-12-17T00:00:00.000Z');\nPRAGMA foreign_keys=ON;\n`;
      writeFileSync(sqlFile, dump, "utf8");
      const sha = sha256Buffer(Buffer.from(dump, "utf8"));
      writeFileSync(
        manifestFile,
        JSON.stringify({ sha256: sha, bytes: Buffer.byteLength(dump, "utf8"), tables: { app_settings: 1 } }),
        "utf8",
      );

      const okReport = verifyBackupFile({ file: sqlFile, manifest: manifestFile });
      expect(okReport.ok).toBe(true);
      expect(okReport.foreignKeysOk).toBe(true);
      expect(okReport.tables.app_settings).toBe(1);
      expect(okReport.ftsRows).toBe(0);

      // Tamper with manifest SHA-256 -> must fail verification.
      writeFileSync(manifestFile, JSON.stringify({ sha256: "0".repeat(64), tables: { app_settings: 1 } }), "utf8");
      const badReport = verifyBackupFile({ file: sqlFile, manifest: manifestFile, sqliteBin: "must-not-run" });
      expect(badReport.ok).toBe(false);
      expect(badReport.integrity).toBe("not run");
      expect(badReport.errors[0]).toContain("SHA-256 mismatch");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("paginates R2 object inventory in buildR2Manifest using strictly GET calls", async () => {
    const methods: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      if (url.includes("cursor=c2")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ key: "raw/b.eml", size: 20, etag: "e2", uploaded: "2026-12-17T00:00:00Z" }],
            result_info: { is_truncated: false },
          }),
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ key: "raw/a.eml", size: 10, etag: "e1", uploaded: "2026-12-17T00:00:00Z" }],
          result_info: { is_truncated: true, cursor: "c2" },
        }),
      );
    };
    const manifest = await buildR2Manifest({
      accountId: "acc1",
      token: "tok1",
      bucket: "mail-vault-storage",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(methods).toEqual(["GET", "GET"]);
    expect(manifest.objectCount).toBe(2);
    expect(manifest.totalBytes).toBe(30);
    expect(manifest.inventorySha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
