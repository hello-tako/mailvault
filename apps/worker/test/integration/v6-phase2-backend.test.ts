import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { messageCounters } from "../../src/db/messages";
import { updateWorkspaceAiConfig } from "../../src/db/ai";
import { createSaasSession, ensureWorkspaceForActor } from "../../src/db/saas";
import { ingestEmail } from "../../src/mail/ingest";
import { newId, nowIso } from "../../src/lib/util";
import { byocNodeKeyAad, byocTokenAad } from "../../src/saas/cf-oauth";
import { getDailyUsage, withDailyQuota, reserveWorkspaceDomain } from "../../src/saas/entitlements";
import { badRequest } from "../../src/lib/errors";
import { encryptSecret } from "../../src/saas/crypto";
import { ensureSchema as ensureSovereignSchema, resetSchemaCache } from "../../../sovereign-worker/src/schema";
import type { D1Database as SovereignD1Database } from "../../../sovereign-worker/src/types";
import { getTestBindings, type TestBindings } from "./_mf";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const OWNER_ORIGIN = "http://localhost";
const SAAS_ORIGIN = "https://mail.tung.codes";
const ACC_ID = "11111111222222223333333344444444";
const CUST_D1_ID = "d1-v6-phase2-customer-0001";
const CF_TOKEN = "cf_v6_phase2_token_secret_123456";
const NODE_KEY = "node_v6_phase2_key_secret_999999";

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

function saasReq(path: string, init: RequestInit = {}): Request {
  return new Request(`${SAAS_ORIGIN}${path}`, {
    ...init,
    headers: {
      origin: SAAS_ORIGIN,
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

function reqUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

/**
 * Bridges Cloudflare's D1 REST API (`/d1/database/:id/query`) to a real Miniflare D1 SQLite database
 * so every SQL statement issued by `byoc-mailbox.ts` runs against real SQLite!
 */
async function executeBridgeD1Query(
  custDb: D1Database,
  sql: string,
  params: unknown[] = [],
): Promise<Response> {
  try {
    const stmt = params.length > 0 ? custDb.prepare(sql).bind(...params) : custDb.prepare(sql);
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || trimmed.startsWith("WITH")) {
      const res = await stmt.all();
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: [{ success: true, results: res.results ?? [], meta: res.meta ?? {} }],
      });
    }
    const res = await stmt.run();
    return Response.json({
      success: true,
      errors: [],
      messages: [],
      result: [
        {
          success: true,
          results: res.results ?? [],
          meta: { changes: Number(res.meta?.changes ?? 0) },
        },
      ],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { success: false, errors: [{ message }], messages: [], result: [] },
      { status: 400 },
    );
  }
}

describe("v6 Phase 2 — Backend Foundation (Counters, Workspaces, BYOC Multi-Domain, AI & Shared Inbox)", () => {
  let bindings: TestBindings;
  let DB: D1Database;
  let OWNER_ENV: Env;
  let SAAS_ENV: Env;
  let custMf: Miniflare;
  let custDb: D1Database;

  beforeAll(async () => {
    bindings = await getTestBindings();
    DB = bindings.db;
    OWNER_ENV = {
      ...bindings.env,
      ENCRYPTION_MASTER_KEY: "v6-phase2-test-master-key-32bytes!",
    };
    SAAS_ENV = {
      ...bindings.env,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      SAAS_PUBLIC_HOSTS: "mail.tung.codes",
      APP_ORIGIN: SAAS_ORIGIN,
      AUTH_EMAIL_FROM: "noreply@send.tung.codes",
      ENCRYPTION_MASTER_KEY: "v6-phase2-test-master-key-32bytes!",
      EMAIL: {
        send: vi.fn(async () => ({ messageId: "<verify@send.tung.codes>" })),
      } as unknown as Env["EMAIL"],
    };

    custMf = new Miniflare({
      script: `export default { fetch() { return new Response("ok"); } }`,
      modules: true,
      compatibilityDate: "2024-12-30",
      d1Databases: { CUST_DB: "v6-phase2-customer-d1" },
    });
    custDb = (await custMf.getD1Database("CUST_DB")) as unknown as D1Database;
    resetSchemaCache();
    await ensureSovereignSchema(custDb as unknown as SovereignD1Database);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await custMf.dispose();
    await bindings.dispose();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const tbl of [
      "messages",
      "aliases",
      "domains",
      "byoc_provisioning_events",
      "byoc_deployments",
      "byoc_domains",
      "byoc_connections",
      "workspace_ai_configs",
      "workspace_usage_daily",
      "workspace_subscriptions",
      "workspace_invitations",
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

    for (const tbl of [
      "byoc_internal_notes",
      "byoc_assignments",
      "byoc_attachments",
      "byoc_aliases",
      "byoc_messages",
    ]) {
      await custDb.prepare(`DELETE FROM ${tbl}`).run();
    }
  });

  describe("1. Owner D1 Counter Optimization (4 statements) & Domain Metadata", () => {
    it("executes messageCounters() in exactly 4 batch statements, keeps mailboxes[] unscoped, scopes by aliasId, and updates domain metadata via PATCH /api/domains/:id", async () => {
      const now = nowIso();
      const domA = newId();
      const domB = newId();
      const aliasA1 = newId();
      const aliasA2 = newId();
      const aliasB1 = newId();

      await DB.batch([
        DB.prepare(
          `INSERT INTO domains (id, name, cloudflare_zone_id, zone_status, zone_type, routing_status, sending_status, created_at)
           VALUES (?1, 'one.example', 'zone-one', 'active', 'full', 'ACTIVE', 'READY', ?2)`,
        ).bind(domA, now),
        DB.prepare(
          `INSERT INTO domains (id, name, cloudflare_zone_id, zone_status, zone_type, routing_status, sending_status, created_at)
           VALUES (?1, 'two.example', 'zone-two', 'active', 'full', 'ACTIVE', 'READY', ?2)`,
        ).bind(domB, now),
        DB.prepare(
          `INSERT INTO aliases (id, domain_id, local_part, address, label, status, created_at)
           VALUES (?1, ?2, 'ops', 'ops@one.example', 'Ops', 'ACTIVE', ?3)`,
        ).bind(aliasA1, domA, now),
        DB.prepare(
          `INSERT INTO aliases (id, domain_id, local_part, address, label, status, created_at)
           VALUES (?1, ?2, 'billing', 'billing@one.example', 'Billing', 'ACTIVE', ?3)`,
        ).bind(aliasA2, domA, now),
        DB.prepare(
          `INSERT INTO aliases (id, domain_id, local_part, address, label, status, created_at)
           VALUES (?1, ?2, 'hi', 'hi@two.example', 'Hi', 'ACTIVE', ?3)`,
        ).bind(aliasB1, domB, now),
      ]);

      const deliver = async (to: string, from: string, mid: string, at: Date) => {
        const raw = [
          `From: ${from}`,
          `To: ${to}`,
          `Subject: Subj ${mid}`,
          `Date: ${at.toUTCString()}`,
          `Message-ID: <${mid}>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Hello",
        ].join("\r\n");
        const bytes = new TextEncoder().encode(raw);
        const res = await ingestEmail(
          {
            from,
            to,
            headers: new Headers(),
            raw: new Response(bytes).body as ReadableStream<Uint8Array>,
            rawSize: bytes.byteLength,
            setReject: () => {},
          },
          OWNER_ENV,
          DB,
          OWNER_ENV.MAIL_BUCKET,
        );
        if (res.status === "stored") {
          await DB.prepare(`UPDATE messages SET received_at = ?1 WHERE id = ?2`)
            .bind(at.toISOString(), res.messageId)
            .run();
        }
      };

      const oldDate = new Date(Date.now() - 4 * 86_400_000);
      await deliver("ops@one.example", "a@ext.example", "m-a1@ext", oldDate);
      await deliver("billing@one.example", "b@ext.example", "m-a2@ext", new Date());
      await deliver("hi@two.example", "c@ext.example", "m-b1@ext", new Date());

      // Spy on db.batch to prove strictly 4 statements
      let batchCount = 0;
      let batchStatementLen = -1;
      const spiedDb = new Proxy(DB, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return (stmts: D1PreparedStatement[]) => {
              batchCount += 1;
              batchStatementLen = stmts.length;
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const scopedByAlias = await messageCounters(spiedDb, domA, aliasA1);
      expect(batchCount).toBe(1);
      expect(batchStatementLen).toBe(4);
      expect(scopedByAlias.inbox).toEqual({ total: 1, unread: 1 });
      // Global unscoped mailboxes[] includes BOTH domains even while scoped to aliasA1!
      expect(scopedByAlias.mailboxes).toEqual(
        expect.arrayContaining([
          { domainId: domA, total: 2, unread: 2 },
          { domainId: domB, total: 1, unread: 1 },
        ]),
      );

      // Verify HTTP endpoint GET /api/messages/counters?domainId=...&aliasId=...
      const cRes = await worker.fetch(
        ownerReq(`/api/messages/counters?domainId=${domA}&aliasId=${aliasA2}`),
        OWNER_ENV,
        CTX,
      );
      expect(cRes.status).toBe(200);
      const cJson = (await cRes.json()) as {
        inbox: { total: number; unread: number };
        mailboxes: Array<{ domainId: string; total: number; unread: number }>;
      };
      expect(cJson.inbox).toEqual({ total: 1, unread: 1 });
      expect(cJson.mailboxes).toHaveLength(2);

      // Verify EXPLAIN QUERY PLAN uses both 0038 covering indexes + idx_messages_thread_dir_rec
      const planCounters = await DB.prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*), SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END)
           FROM messages
          WHERE domain_id = ?1 AND deletion_pending = 0 AND trashed_at IS NULL AND is_spam = 0 AND direction = 'IN' AND archived = 0`,
      )
        .bind(domA)
        .all<{ detail?: string }>();
      expect((planCounters.results ?? []).map((r) => r.detail ?? "").join(" ")).toContain(
        "idx_messages_active_counters",
      );

      const planAliasUnread = await DB.prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*)
           FROM messages
          WHERE alias_id = ?1 AND is_read = 0 AND deletion_pending = 0 AND trashed_at IS NULL AND is_spam = 0 AND archived = 0 AND direction = 'IN'`,
      )
        .bind(aliasA1)
        .all<{ detail?: string }>();
      expect((planAliasUnread.results ?? []).map((r) => r.detail ?? "").join(" ")).toContain(
        "idx_messages_alias_unread",
      );

      const planNudge = await DB.prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*) FROM messages m
          WHERE m.deletion_pending = 0 AND m.trashed_at IS NULL AND m.is_spam = 0
            AND m.direction = 'IN' AND m.archived = 0
            AND NOT EXISTS (
              SELECT 1 FROM messages r
               WHERE r.thread_root_id = COALESCE(m.thread_root_id, m.id)
                 AND r.direction = 'OUT' AND r.trashed_at IS NULL AND r.deletion_pending = 0 AND r.received_at > m.received_at
            )`,
      ).all<{ detail?: string }>();
      expect((planNudge.results ?? []).map((r) => r.detail ?? "").join(" ")).toContain(
        "idx_messages_thread_dir_rec",
      );

      // PATCH /api/domains/:id updates accentColor & displayLabel and validates inputs
      const badPatch = await worker.fetch(
        ownerReq(`/api/domains/${domA}`, {
          method: "PATCH",
          body: JSON.stringify({ accentColor: "not-a-hex" }),
        }),
        OWNER_ENV,
        CTX,
      );
      expect(badPatch.status).toBe(400);

      const okPatch = await worker.fetch(
        ownerReq(`/api/domains/${domA}`, {
          method: "PATCH",
          body: JSON.stringify({ accentColor: "#2563eb", displayLabel: "Primary Ops" }),
        }),
        OWNER_ENV,
        CTX,
      );
      expect(okPatch.status).toBe(200);
      const patched = (await okPatch.json()) as {
        id: string;
        accentColor: string | null;
        displayLabel: string | null;
      };
      expect(patched).toMatchObject({
        id: domA,
        accentColor: "#2563eb",
        displayLabel: "Primary Ops",
      });

      const listDom = (await (
        await worker.fetch(ownerReq("/api/domains"), OWNER_ENV, CTX)
      ).json()) as {
        items: Array<{ id: string; accentColor: string | null; displayLabel: string | null }>;
      };
      expect(listDom.items.find((d) => d.id === domA)).toMatchObject({
        accentColor: "#2563eb",
        displayLabel: "Primary Ops",
      });
    });
  });

  describe("2. Multi-Workspace Listing, Switching & BYOC Domain PATCH/DELETE", () => {
    it("lists all member workspaces, switches active session workspace cleanly, rejects non-member switch, and patches/deletes BYOC domains", async () => {
      const regA = await worker.fetch(
        saasReq("/api/saas/auth/register", {
          method: "POST",
          body: JSON.stringify({ email: "multi@cust.example", password: "StrongPassword!2026", workspaceName: "Alpha Co" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(regA.status).toBe(201);
      const bodyA = (await regA.json()) as { user: { id: string }; workspace: { id: string } };
      const cookieA = { Cookie: `mv_session=${encodeURIComponent(cookieVal(regA, "mv_session"))}` };
      await DB.prepare(`UPDATE users SET email_verified_at = ?1 WHERE id = ?2`)
        .bind(nowIso(), bodyA.user.id)
        .run();

      // Create second workspace B and add user as admin, plus third workspace C (non-member)
      const wsB = newId();
      const wsC = newId();
      const otherUser = newId();
      const now = nowIso();
      await DB.batch([
        DB.prepare(
          `INSERT INTO users (id, email, display_name, password_hash, password_salt, status, created_at, updated_at)
           VALUES (?1, 'stranger@cust.example', 'Stranger', 'hash', 'salt', 'ACTIVE', ?2, ?2)`,
        ).bind(otherUser, now),
        DB.prepare(
          `INSERT INTO workspaces (id, slug, name, owner_user_id, plan, mode, created_at, updated_at)
           VALUES (?1, 'beta-co', 'Beta Co', ?2, 'PRO', 'BYOC', ?3, ?3)`,
        ).bind(wsB, bodyA.user.id, now),
        DB.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           VALUES (?1, ?2, 'admin', ?3)`,
        ).bind(wsB, bodyA.user.id, now),
        DB.prepare(
          `INSERT INTO workspaces (id, slug, name, owner_user_id, plan, mode, created_at, updated_at)
           VALUES (?1, 'stranger-co', 'Stranger Co', ?2, 'FREE', 'BYOC', ?3, ?3)`,
        ).bind(wsC, otherUser, now),
      ]);

      // GET /api/saas/session includes workspaces[]
      const sess1 = (await (
        await worker.fetch(saasReq("/api/saas/session", { headers: cookieA }), SAAS_ENV, CTX)
      ).json()) as {
        workspace: { id: string };
        workspaces: Array<{ id: string; active: boolean; role: string }>;
      };
      expect(sess1.workspace.id).toBe(bodyA.workspace.id);
      expect(sess1.workspaces).toHaveLength(2);
      expect(sess1.workspaces.find((w) => w.id === bodyA.workspace.id)?.active).toBe(true);
      expect(sess1.workspaces.find((w) => w.id === wsB)?.active).toBe(false);

      // GET /api/saas/workspaces
      const wsList = (await (
        await worker.fetch(saasReq("/api/saas/workspaces", { headers: cookieA }), SAAS_ENV, CTX)
      ).json()) as { items: Array<{ id: string; active: boolean }>; activeWorkspaceId: string };
      expect(wsList.activeWorkspaceId).toBe(bodyA.workspace.id);
      expect(wsList.items).toHaveLength(2);

      // Switch to non-member workspace C -> 403
      const forbiddenSwitch = await worker.fetch(
        saasReq(`/api/saas/workspaces/${wsC}/switch`, { method: "POST", headers: cookieA }),
        SAAS_ENV,
        CTX,
      );
      expect(forbiddenSwitch.status).toBe(403);

      // Switch to member workspace B -> 200 & returns refreshed SaasSessionView
      const okSwitch = await worker.fetch(
        saasReq(`/api/saas/workspaces/${wsB}/switch`, { method: "POST", headers: cookieA }),
        SAAS_ENV,
        CTX,
      );
      expect(okSwitch.status).toBe(200);
      const switchedView = (await okSwitch.json()) as {
        workspace: { id: string; name: string; role: string };
        workspaces: Array<{ id: string; active: boolean }>;
      };
      expect(switchedView.workspace).toMatchObject({ id: wsB, name: "Beta Co", role: "admin" });
      expect(switchedView.workspaces.find((w) => w.id === wsB)?.active).toBe(true);

      // Subsequent GET /api/saas/session reflects switched workspace B
      const sess2 = (await (
        await worker.fetch(saasReq("/api/saas/session", { headers: cookieA }), SAAS_ENV, CTX)
      ).json()) as { workspace: { id: string } };
      expect(sess2.workspace.id).toBe(wsB);

      // Seed BYOC connection + 2 domains on workspace B, then PATCH & DELETE secondary
      const connId = newId();
      const dom1Id = newId();
      const dom2Id = newId();
      await DB.batch([
        DB.prepare(
          `INSERT INTO byoc_connections (
             id, workspace_id, cf_account_id, auth_type, storage_mode,
             d1_database_id, worker_name, custom_domain, primary_domain, primary_alias,
             zones_json, capabilities_json, r2_ready, sending_status, status, last_verified_at, created_at, updated_at
           ) VALUES (?1, ?2, ?3, 'api_token', 'MANAGED', ?4, 'mail-vault', 'mail.one.example', 'one.example', 'hi@one.example', '[]', '[]', 1, 'READY', 'CONNECTED', ?5, ?5, ?5)`,
        ).bind(connId, wsB, ACC_ID, CUST_D1_ID, now),
        DB.prepare(
          `INSERT INTO byoc_domains (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, sending_status, primary_alias, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'zone-1', 'one.example', 'active', 'READY', 'ENABLED', 'hi@one.example', ?4, ?4)`,
        ).bind(dom1Id, wsB, connId, now),
        DB.prepare(
          `INSERT INTO byoc_domains (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, sending_status, primary_alias, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'zone-2', 'two.example', 'active', 'READY', 'ENABLED', 'sales@two.example', ?4, ?4)`,
        ).bind(dom2Id, wsB, connId, now),
      ]);

      const patchDom = await worker.fetch(
        saasReq(`/api/saas/cloudflare/domains/${dom2Id}`, {
          method: "PATCH",
          headers: cookieA,
          body: JSON.stringify({ accentColor: "#10b981", displayLabel: "Sales Brand", setPrimary: true }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(patchDom.status).toBe(200);
      expect(await patchDom.json()).toMatchObject({
        domain: { id: dom2Id, accentColor: "#10b981", displayLabel: "Sales Brand" },
      });
      const connRow = await DB.prepare("SELECT primary_domain FROM byoc_connections WHERE workspace_id = ?1")
        .bind(wsB)
        .first<{ primary_domain: string }>();
      expect(connRow?.primary_domain).toBe("two.example");

      const delDom = await worker.fetch(
        saasReq(`/api/saas/cloudflare/domains/${dom1Id}`, { method: "DELETE", headers: cookieA }),
        SAAS_ENV,
        CTX,
      );
      expect(delDom.status).toBe(200);
      expect(await delDom.json()).toMatchObject({ removed: true, id: dom1Id });

      const remaining = (await (
        await worker.fetch(saasReq("/api/saas/cloudflare/domains", { headers: cookieA }), SAAS_ENV, CTX)
      ).json()) as { items: Array<{ id: string }> };
      expect(remaining.items.map((d) => d.id)).toEqual([dom2Id]);

      await DB.prepare("DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?")
        .bind(wsB, bodyA.user.id).run();
      await expect(ensureWorkspaceForActor(DB, {
        workspaceId: wsB, userId: bodyA.user.id, email: "multi@cust.example",
      })).rejects.toMatchObject({ status: 403 });
      const revoked = await worker.fetch(saasReq("/api/saas/cloudflare/domains", { headers: cookieA }), SAAS_ENV, CTX);
      expect(revoked.status).toBe(401);
    });
  });

  describe("3. BYOC Multi-Domain Control Plane, Dual-Brain AI Metering & Shared Inbox Entitlements", () => {
    async function seedByocCustomer(plan: "FREE" | "PRO" | "TEAM" | "AGENCY") {
      const email = `byoc-${plan.toLowerCase()}-${newId().slice(0, 6)}@cust.example`;
      const reg = await worker.fetch(
        saasReq("/api/saas/auth/register", {
          method: "POST",
          body: JSON.stringify({ email, password: "StrongPassword!2026" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(reg.status).toBe(201);
      const body = (await reg.json()) as { user: { id: string }; workspace: { id: string } };
      const now = nowIso();
      await DB.batch([
        DB.prepare(`UPDATE users SET email_verified_at = ?1 WHERE id = ?2`).bind(now, body.user.id),
        DB.prepare(`UPDATE workspaces SET plan = ?1 WHERE id = ?2`).bind(plan, body.workspace.id),
      ]);
      if (plan !== "FREE") {
        await DB.prepare(
          `INSERT INTO workspace_subscriptions (workspace_id, plan, status, provider, current_period_end, updated_at)
           VALUES (?1, ?2, 'ACTIVE', 'manual', '2099-01-01T00:00:00.000Z', ?3)`,
        )
          .bind(body.workspace.id, plan, now)
          .run();
      }

      const connId = newId();
      const encTok = await encryptSecret(SAAS_ENV, CF_TOKEN, byocTokenAad(body.workspace.id));
      const encKey = await encryptSecret(SAAS_ENV, NODE_KEY, byocNodeKeyAad(body.workspace.id));
      await DB.batch([
        DB.prepare(
          `INSERT INTO byoc_connections (
             id, workspace_id, cf_account_id, auth_type, storage_mode,
             encrypted_token, encrypted_node_key, d1_database_id, worker_name,
             custom_domain, workers_dev_url, primary_domain, primary_alias,
             zones_json, capabilities_json, r2_ready, sending_status, status, last_verified_at, created_at, updated_at
           ) VALUES (?1, ?2, ?3, 'api_token', 'MANAGED', ?4, ?5, ?6, 'mail-vault', 'mail.alpha.example', 'https://mail-vault.cust.workers.dev', 'alpha.example', 'hello@alpha.example', '[]', '[]', 1, 'READY', 'CONNECTED', ?7, ?7, ?7)`,
        ).bind(connId, body.workspace.id, ACC_ID, encTok, encKey, CUST_D1_ID, now),
        DB.prepare(
          `INSERT INTO byoc_domains (
             id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, sending_status,
             primary_alias, accent_color, display_label, created_at, updated_at
           ) VALUES (?1, ?2, ?3, 'z-alpha', 'alpha.example', 'active', 'READY', 'ENABLED', 'hello@alpha.example', '#2563eb', 'Alpha', ?4, ?4)`,
        ).bind(newId(), body.workspace.id, connId, now),
        DB.prepare(
          `INSERT INTO byoc_domains (
             id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, sending_status,
             primary_alias, accent_color, display_label, created_at, updated_at
           ) VALUES (?1, ?2, ?3, 'z-beta', 'beta.example', 'active', 'READY', 'DISABLED', 'sales@beta.example', '#16a34a', 'Beta', ?4, ?4)`,
        ).bind(newId(), body.workspace.id, connId, now),
      ]);

      const cookieHeader = { Cookie: `mv_session=${encodeURIComponent(cookieVal(reg, "mv_session"))}` };
      return { userId: body.user.id, workspaceId: body.workspace.id, email, cookieHeader };
    }

    it("applies the purchased revision to billing, seat checks, AI and sending until grace ends", async () => {
      const { workspaceId, cookieHeader } = await seedByocCustomer("PRO");
      const limits = { seatsLimit: 1, domainsLimit: 2, aliasesLimit: 7, sendsPerDayLimit: 0, aiRequestsPerDay: 1 };
      await DB.batch([
        DB.prepare("INSERT INTO plan_revisions VALUES ('pinned','PRO',?,'test',?,'Initial limits')")
          .bind(JSON.stringify(limits), nowIso()),
        DB.prepare("INSERT INTO plan_revisions VALUES ('latest','PRO','{}','test',?,'Replacement limits')")
          .bind(nowIso()),
        DB.prepare("UPDATE workspace_subscriptions SET plan_version='pinned',status='PAST_DUE',grace_until='2099-01-01' WHERE workspace_id=?")
          .bind(workspaceId),
      ]);
      const read = async (path: string) => (await worker.fetch(saasReq(path, {headers: cookieHeader}), SAAS_ENV, CTX)).json();
      expect(await read("/api/billing/status")).toMatchObject({
        effectivePlan: "PRO", planVersion: "pinned", entitlements: limits, usage: { aliases: { limit: 7 } },
      });
      const invite = await worker.fetch(saasReq("/api/saas/workspace/members", {
        method: "POST", headers: cookieHeader, body: JSON.stringify({ email: "member@example.test", role: "member" }),
      }), SAAS_ENV, CTX);
      expect(invite.status).toBe(402);
      const task = vi.fn(async () => ({ sent: true }));
      await expect(withDailyQuota(SAAS_ENV, workspaceId, null, "sends", task)).rejects.toMatchObject({ status: 402 });
      await withDailyQuota(SAAS_ENV, workspaceId, null, "ai_requests", task);
      await expect(withDailyQuota(SAAS_ENV, workspaceId, null, "ai_requests", task)).rejects.toMatchObject({ status: 402 });
      expect(task).toHaveBeenCalledTimes(1);
      await DB.prepare("UPDATE workspace_subscriptions SET grace_until='2000-01-01' WHERE workspace_id=?").bind(workspaceId).run();
      expect(await read("/api/billing/status")).toMatchObject({
        plan: "PRO", effectivePlan: "FREE", planVersion: null, entitlements: SAAS_PLAN_CATALOG.FREE,
      });
      expect(await read("/api/saas/session")).toMatchObject({
        workspace: { effectivePlan: "FREE" }, workspaces: [{ effectivePlan: "FREE" }],
      });
      await withDailyQuota(SAAS_ENV, workspaceId, null, "sends", task);
      expect(task).toHaveBeenCalledTimes(2);
    });

    it.each(["FREE", "PRO", "TEAM", "AGENCY"] as const)(
      "reserves only one last send and AI slot for %s and releases the original UTC day",
      async (plan) => {
        const { workspaceId } = await seedByocCustomer(plan);
        const midnight = Date.parse("2027-01-01T00:00:00Z");
        const now = vi.spyOn(Date, "now").mockReturnValue(midnight - 1);
        try {
          for (const metric of ["sends", "ai_requests"] as const) {
            const limit = metric === "sends" ? SAAS_PLAN_CATALOG[plan].sendsPerDayLimit
              : SAAS_PLAN_CATALOG[plan].aiRequestsPerDay;
            const run = (task: () => Promise<{ sent: boolean }>) =>
              withDailyQuota(SAAS_ENV, workspaceId, null, metric, task);
            now.mockReturnValue(midnight - 1);
            await run(async () => {
              now.mockReturnValue(midnight);
              await run(async () => ({ sent: true }));
              return { sent: false };
            });
            expect(await getDailyUsage(DB, workspaceId, metric, "2026-12-31")).toBe(0);
            expect(await getDailyUsage(DB, workspaceId, metric)).toBe(1);
            await expect(run(async () => { throw badRequest("invalid"); })).rejects.toMatchObject({ status: 400 });
            expect(await getDailyUsage(DB, workspaceId, metric)).toBe(1);
            await DB.prepare("UPDATE workspace_usage_daily SET count=? WHERE workspace_id=? AND metric=? AND day=?")
              .bind(limit - 1, workspaceId, metric, "2027-01-01").run();
            const task = vi.fn(async () => ({ sent: true }));
            const results = await Promise.allSettled(Array.from({ length: 50 }, () => run(task)));
            const unexpected = results.find(r => r.status === "rejected" && r.reason.status !== 402);
            if (unexpected?.status === "rejected") throw unexpected.reason;
            expect(task).toHaveBeenCalledTimes(1);
            expect(results.filter(r => r.status === "rejected" && r.reason.code === "PLAN_LIMIT_EXCEEDED")).toHaveLength(49);
            expect(await getDailyUsage(DB, workspaceId, metric)).toBe(limit);
          }
        } finally {
          now.mockRestore();
        }
      },
    );

    it("serializes domain reservations and honors pause controls", async () => {
      const {workspaceId} = await seedByocCustomer("FREE");
      await DB.prepare("DELETE FROM byoc_domains WHERE workspace_id=?").bind(workspaceId).run();
      await DB.prepare("UPDATE byoc_connections SET primary_domain=NULL WHERE workspace_id=?").bind(workspaceId).run();
      const reserve = (zone:string) => reserveWorkspaceDomain(SAAS_ENV,workspaceId,zone,null);
      const results = await Promise.allSettled(Array.from({length:50}, (_,i)=>reserve(String(i))));
      const unexpected = results.find(r=>r.status==="rejected" && r.reason.status!==402);
      if (unexpected?.status==="rejected") throw unexpected.reason;
      expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
      expect(results.filter(r=>r.status==="rejected" && r.reason.status===402)).toHaveLength(49);
      await DB.prepare("UPDATE domain_reservations SET expires_at='2000-01-01' WHERE workspace_id=?").bind(workspaceId).run();
      await reserve("retry");
      await reserve("retry");
      await DB.prepare("INSERT INTO workspace_controls(workspace_id,pause_dns,pause_send,updated_at) VALUES (?,1,1,?)")
        .bind(workspaceId,nowIso()).run();
      await expect(reserve("retry")).rejects.toMatchObject({status:503});
      await expect(withDailyQuota(SAAS_ENV,workspaceId,null,"sends",async()=>({sent:true}))).rejects.toMatchObject({status:503});
    });

    it.each([["TEAM", 250], ["AGENCY", 2000]] as const)("enforces %s's %i aliases across every page", async (plan, limit) => {
      const { cookieHeader } = await seedByocCustomer(plan);
      await custDb.prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?2)
         INSERT INTO byoc_aliases (address, status, created_at)
         SELECT 'user' || i || '@alpha.example', 'ACTIVE', ?1 FROM n`,
      ).bind(nowIso(), limit - 1).run();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
        const { sql, params } = JSON.parse(String(init?.body));
        return executeBridgeD1Query(custDb, sql, params);
      });
      const aliases = (localPart?: string) => worker.fetch(saasReq("/api/saas/mailbox/aliases", {
        headers: cookieHeader,
        ...(localPart ? { method: "POST", body: JSON.stringify({ localPart }) } : {}),
      }), SAAS_ENV, CTX);
      const responses = await Promise.all([aliases("one"), aliases("two")]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 402]);
      await custDb.prepare("UPDATE byoc_aliases SET status='PAUSED', label='Old' WHERE address='user1@alpha.example'").run();
      expect((await aliases("user1")).status).toBe(409);
      expect(await custDb.prepare("SELECT status, label FROM byoc_aliases WHERE address='user1@alpha.example'").first())
        .toEqual({ status: "PAUSED", label: "Old" });
      const page = await (await aliases()).json() as { items: unknown[]; total: number };
      expect(page.items).toHaveLength(100);
      expect(page.total).toBe(limit);
      const items = page.items as Array<{address:string}>;
      while (items.length < limit) {
        const count = Math.min(100, limit - items.length);
        const url = `/api/saas/mailbox/aliases?after=${encodeURIComponent(items.at(-1)!.address)}`;
        const next = await (await worker.fetch(saasReq(url,{headers:cookieHeader}), SAAS_ENV, CTX))
          .json<{items:Array<{address:string}>;total:number}>();
        expect(next.items).toHaveLength(count);
        expect(next.total).toBe(limit);
        items.push(...next.items);
      }
      expect(new Set(items.map(a=>a.address)).size).toBe(limit);
    });

    it("supports multi-domain filtering, global mailboxes[]/aliasCounts[], counters, mark-all-read, correspondents, ?inline=1 attachment safety, alias v3 fields, and sending domain validation", async () => {
      const { cookieHeader } = await seedByocCustomer("PRO");

      await custDb.batch([
        custDb.prepare(
          `INSERT INTO byoc_messages (
             id, direction, thread_key, auth_verdict, auth_results_json, mailbox_domain, mailbox_address,
             sender, sender_name, recipient, subject, preview, text_body, is_read, starred, archived, trashed, is_spam, received_at
           ) VALUES
             ('m-a1', 'IN', 'thr-a', 'PASS', '{"spf":"pass","dkim":"pass","dmarc":"pass","raw":"spf=pass"}', 'alpha.example', 'hello@alpha.example', 'alice@ext.example', 'Alice', 'hello@alpha.example', 'Alpha Thread 1', 'First', 'Body 1', 0, 0, 0, 0, 0, '2026-12-18T10:00:00.000Z'),
             ('m-a2', 'IN', 'thr-a', 'PASS', '{"spf":"pass","dkim":"pass","dmarc":"pass","raw":"spf=pass"}', 'alpha.example', 'hello@alpha.example', 'alice@ext.example', 'Alice', 'hello@alpha.example', 'Re: Alpha Thread 1', 'Second', 'Body 2', 0, 0, 0, 0, 0, '2026-12-18T11:00:00.000Z'),
             ('m-b1', 'IN', 'thr-b', 'FAIL', '{"spf":"fail","dkim":"none","dmarc":"fail","raw":"dmarc=fail"}', 'beta.example', 'sales@beta.example', 'bob@lead.example', 'Bob', 'sales@beta.example', 'Beta Lead', 'Quote please', 'Need quote', 0, 0, 0, 0, 0, '2026-12-18T12:00:00.000Z'),
             ('m-out1', 'OUT', 'thr-b', 'PASS', NULL, 'alpha.example', 'hello@alpha.example', 'hello@alpha.example', 'Me', 'carol@partner.example', 'Partner Sync', 'Let us sync', 'Sync', 1, 0, 0, 0, 0, '2026-12-18T13:00:00.000Z')`,
        ),
      ]);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = reqUrl(input);
        if (url.includes(`/d1/database/${CUST_D1_ID}/query`)) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
          return executeBridgeD1Query(custDb, parsed.sql, parsed.params ?? []);
        }
        if (url.endsWith("/api/messages/m-a1/attachments/att-png")) {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: {
              "content-type": "image/png",
              "content-disposition": 'attachment; filename="logo.png"',
            },
          });
        }
        if (url.endsWith("/api/messages/m-a1/attachments/att-svg")) {
          return new Response("<svg><script>alert(1)</script></svg>", {
            status: 200,
            headers: {
              "content-type": "image/svg+xml",
              "content-disposition": 'attachment; filename="evil.svg"',
            },
          });
        }
        if (url.endsWith("/api/send")) {
          return Response.json({ id: "out-sent-1", messageId: "<out@alpha.example>", sent: true }, { status: 201 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      // Reject invalid provider input before forwarding it or consuming a send.
      for (const input of [{ cc: Array(49).fill("a@example.net"), bcc: ["b@example.net"] }, { subject: " " }, { subject: "x".repeat(501) }]) {
        const res = await worker.fetch(saasReq("/api/saas/mailbox/send", {
          method: "POST", headers: cookieHeader,
          body: JSON.stringify({ from: "hello@alpha.example", to: ["c@example.net"], subject: "Hi", text: "Hi", ...input }),
        }), SAAS_ENV, CTX);
        expect(res.status).toBe(400);
      }

      // Domain-scoped + threaded list
      const alphaList = (await (
        await worker.fetch(
          saasReq("/api/saas/mailbox/messages?folder=inbox&domain=alpha.example&threaded=1", {
            headers: cookieHeader,
          }),
          SAAS_ENV,
          CTX,
        )
      ).json()) as {
        items: Array<{ id: string; threadCount?: number; mailboxDomain: string }>;
        counts: { inbox: number; unread: number };
        mailboxes: Array<{ domain: string; accentColor: string | null; displayLabel: string | null; total: number; unread: number }>;
        aliasCounts: Array<{ address: string; unread: number }>;
      };
      expect(alphaList.items).toHaveLength(1);
      expect(alphaList.items[0]).toMatchObject({ id: "m-a2", threadCount: 2, mailboxDomain: "alpha.example" });
      expect(alphaList.counts).toMatchObject({ inbox: 2, unread: 2 });
      expect(alphaList.mailboxes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            domain: "alpha.example",
            accentColor: "#2563eb",
            displayLabel: "Alpha",
            total: 2,
            unread: 2,
          }),
          expect.objectContaining({
            domain: "beta.example",
            accentColor: "#16a34a",
            displayLabel: "Beta",
            total: 1,
            unread: 1,
          }),
        ]),
      );
      expect(alphaList.aliasCounts).toEqual(
        expect.arrayContaining([
          { address: "hello@alpha.example", unread: 2 },
          { address: "sales@beta.example", unread: 1 },
        ]),
      );

      // GET /api/saas/mailbox/counters?domain=beta.example
      const counters = (await (
        await worker.fetch(
          saasReq("/api/saas/mailbox/counters?domain=beta.example", { headers: cookieHeader }),
          SAAS_ENV,
          CTX,
        )
      ).json()) as { counts: { inbox: number; unread: number }; mailboxes: Array<{ domain: string; unread: number }> };
      expect(counters).toMatchObject({ canSend: true });
      expect(counters.counts).toMatchObject({ inbox: 1, unread: 1 });
      expect(counters.mailboxes).toHaveLength(2);

      // POST /api/saas/mailbox/mark-all-read scoped strictly to beta.example
      const markRes = await worker.fetch(
        saasReq("/api/saas/mailbox/mark-all-read", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({ folder: "inbox", domain: "beta.example" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(markRes.status).toBe(200);
      expect(await markRes.json()).toEqual({ affected: 1 });

      const afterCounters = (await (
        await worker.fetch(saasReq("/api/saas/mailbox/counters", { headers: cookieHeader }), SAAS_ENV, CTX)
      ).json()) as { mailboxes: Array<{ domain: string; unread: number }> };
      expect(afterCounters.mailboxes.find((m) => m.domain === "beta.example")?.unread).toBe(0);
      expect(afterCounters.mailboxes.find((m) => m.domain === "alpha.example")?.unread).toBe(2);

      // GET /api/saas/mailbox/correspondents
      const corrRes = (await (
        await worker.fetch(saasReq("/api/saas/mailbox/correspondents", { headers: cookieHeader }), SAAS_ENV, CTX)
      ).json()) as { items: Array<{ address: string; outgoing: boolean }> };
      expect(corrRes.items.map((c) => c.address)).toEqual([
        "carol@partner.example",
        "bob@lead.example",
        "alice@ext.example",
      ]);

      // ?inline=1 serves PNG inline, forces SVG to attachment + octet-stream
      const pngRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-a1/attachments/att-png?inline=1", { headers: cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-disposition")).toContain("inline;");
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");

      const svgRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-a1/attachments/att-svg?inline=1", { headers: cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("content-disposition")).toContain("attachment;");
      expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");

      // Aliases fromName + signatureHtml persistence
      const createAliasRes = await worker.fetch(
        saasReq("/api/saas/mailbox/aliases", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({
            localPart: "support",
            domain: "alpha.example",
            label: "Support",
            fromName: "Alpha Support",
            signatureHtml: "<p>Cheers, Alpha</p>",
          }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(createAliasRes.status).toBe(201);
      expect(await createAliasRes.json()).toMatchObject({
        address: "support@alpha.example",
        fromName: "Alpha Support",
      });

      const patchAliasRes = await worker.fetch(
        saasReq(`/api/saas/mailbox/aliases/${encodeURIComponent("support@alpha.example")}`, {
          method: "PATCH",
          headers: cookieHeader,
          body: JSON.stringify({ fromName: "Alpha Care" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(patchAliasRes.status).toBe(200);
      const listAliases = (await (
        await worker.fetch(saasReq("/api/saas/mailbox/aliases", { headers: cookieHeader }), SAAS_ENV, CTX)
      ).json()) as { items: Array<{ address: string; fromName: string | null }> };
      expect(listAliases.items.find((a) => a.address === "support@alpha.example")?.fromName).toBe("Alpha Care");

      // Send domain validation: beta.example has sending_status='DISABLED' -> rejected; alpha.example ('ENABLED') -> succeeds
      const blockedSend = await worker.fetch(
        saasReq("/api/saas/mailbox/send", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({
            from: "sales@beta.example",
            to: ["bob@lead.example"],
            subject: "Blocked",
            text: "Should fail",
          }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(blockedSend.status).toBe(400);
      expect(((await blockedSend.json()) as { error: { code: string } }).error.code).toBe(
        "BYOC_SENDING_NOT_ENABLED",
      );

      const allowedSend = await worker.fetch(
        saasReq("/api/saas/mailbox/send", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({
            from: "hello@alpha.example",
            fromName: "Alpha",
            to: ["alice@ext.example"],
            subject: "Allowed",
            text: "Works",
          }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(allowedSend.status).toBe(200);
      expect(await allowedSend.json()).toMatchObject({ sent: true });
    });

    it("meters BYOC analyze & smart-reply against daily AI quota and persists ai_decision_json", async () => {
      const { workspaceId, cookieHeader } = await seedByocCustomer("FREE");

      await updateWorkspaceAiConfig(SAAS_ENV, workspaceId, {
        fptApiKey: "fpt-test-key-secret",
        fptBaseUrl: "https://mkp-api.fptcloud.com/v1",
        fptModel: "Qwen2.5-72B-Instruct",
      });

      await custDb
        .prepare(
          `INSERT INTO byoc_messages (
             id, direction, thread_key, auth_verdict, auth_results_json, mailbox_domain, mailbox_address,
             sender, sender_name, recipient, subject, preview, text_body, otp_code, is_read, starred, archived, trashed, is_spam, received_at
           ) VALUES (
             'm-ai-1', 'IN', 'thr-ai', 'PASS', '{"spf":"pass","dkim":"pass","dmarc":"pass","raw":"spf=pass"}',
             'alpha.example', 'hello@alpha.example', 'billing@stripe.example', 'Stripe', 'hello@alpha.example',
             'Your invoice #42 is ready', 'Payment receipt', 'Invoice total $99.00. Payment receipt attached.', NULL,
             0, 0, 0, 0, 0, '2026-12-18T10:00:00.000Z'
           )`,
        )
        .run();

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = reqUrl(input);
        if (url.includes(`/d1/database/${CUST_D1_ID}/query`)) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
          return executeBridgeD1Query(custDb, parsed.sql, parsed.params ?? []);
        }
        if (url.includes("mkp-api.fptcloud.com")) {
          return Response.json({
            model: "Qwen2.5-72B-Instruct",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    replies: [
                      { tone: "concise", label: "Confirm", body: "Thanks, received the invoice." },
                      { tone: "professional", label: "Acknowledge", body: "Thank you for sending invoice #42." },
                      { tone: "friendly", label: "Warm", body: "Got it, thanks so much!" },
                    ],
                  }),
                },
              },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      // 1. Analyze persists ai_decision_json & increments daily ai_requests
      const analyzeRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-ai-1/analyze", { method: "POST", headers: cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(analyzeRes.status).toBe(200);
      const analyzeJson = (await analyzeRes.json()) as {
        decision: { category: string; engine: string };
        persisted: boolean;
      };
      expect(analyzeJson.persisted).toBe(true);
      expect(analyzeJson.decision.category).toBe("finance");

      // Detail endpoint returns persisted aiDecision & authResults
      const detailRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-ai-1", { headers: cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        aiDecision: { category: string } | null;
        authResults: { spf: string } | null;
      };
      expect(detail.aiDecision?.category).toBe("finance");
      expect(detail.authResults?.spf).toBe("pass");

      // 2. Smart-reply generates 3 replies via BYOK FPT key & increments usage
      const srRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-ai-1/smart-reply", {
          method: "POST",
          headers: cookieHeader,
          body: JSON.stringify({ lang: "en", instruction: "Confirm receipt" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(srRes.status).toBe(200);
      const srJson = (await srRes.json()) as { data: { replies: Array<{ tone: string; body: string }> } };
      expect(srJson.data.replies).toHaveLength(3);

      const today = nowIso().slice(0, 10);
      const usage = await DB.prepare(
        `SELECT count FROM workspace_usage_daily WHERE workspace_id = ?1 AND day = ?2 AND metric = 'ai_requests'`,
      )
        .bind(workspaceId, today)
        .first<{ count: number }>();
      expect(usage?.count).toBe(2);

      // Exhaust FREE aiRequestsPerDay (10) -> 402 PLAN_LIMIT_EXCEEDED
      await DB.prepare(
        `UPDATE workspace_usage_daily SET count = 10 WHERE workspace_id = ?1 AND day = ?2 AND metric = 'ai_requests'`,
      )
        .bind(workspaceId, today)
        .run();
      const quotaRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-ai-1/analyze", { method: "POST", headers: cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(quotaRes.status).toBe(402);
      expect(((await quotaRes.json()) as { error: { code: string } }).error.code).toBe(
        "PLAN_LIMIT_EXCEEDED",
      );
    });

    it("gates BYOC Shared Inbox assignment & notes with 402 FEATURE_NOT_IN_PLAN on FREE/PRO and succeeds on TEAM", async () => {
      await custDb
        .prepare(
          `INSERT INTO byoc_messages (
             id, direction, mailbox_domain, mailbox_address, sender, recipient, subject, preview, received_at
           ) VALUES ('m-shared-1', 'IN', 'alpha.example', 'hello@alpha.example', 'client@ext.example', 'hello@alpha.example', 'Help', 'Need help', '2026-12-18T10:00:00.000Z')`,
        )
        .run();

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = reqUrl(input);
        if (url.includes(`/d1/database/${CUST_D1_ID}/query`)) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
          return executeBridgeD1Query(custDb, parsed.sql, parsed.params ?? []);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      // FREE -> 402 FEATURE_NOT_IN_PLAN with requiredPlan: "TEAM"
      const freeUser = await seedByocCustomer("FREE");
      const freeAssign = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/assignment", {
          method: "PUT",
          headers: freeUser.cookieHeader,
          body: JSON.stringify({ assigneeEmail: "agent@alpha.example", status: "OPEN" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(freeAssign.status).toBe(402);
      expect(await freeAssign.json()).toMatchObject({
        error: {
          code: "FEATURE_NOT_IN_PLAN",
          details: { feature: "sharedInbox", requiredPlan: "TEAM" },
        },
      });

      // PRO -> 402 FEATURE_NOT_IN_PLAN with requiredPlan: "TEAM"
      const proUser = await seedByocCustomer("PRO");
      const proNotes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/notes", {
          method: "POST",
          headers: proUser.cookieHeader,
          body: JSON.stringify({ body: "Blocked on PRO" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(proNotes.status).toBe(402);
      expect(await proNotes.json()).toMatchObject({
        error: {
          code: "FEATURE_NOT_IN_PLAN",
          details: { feature: "sharedInbox", requiredPlan: "TEAM" },
        },
      });

      // TEAM -> full Shared Inbox workflow succeeds
      const teamUser = await seedByocCustomer("TEAM");
      const putRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/assignment", {
          method: "PUT",
          headers: teamUser.cookieHeader,
          body: JSON.stringify({ assigneeEmail: "agent@alpha.example", status: "PENDING" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toMatchObject({
        assignment: {
          messageId: "m-shared-1",
          assigneeEmail: "agent@alpha.example",
          status: "PENDING",
          updatedBy: teamUser.email,
        },
      });

      const getAssignRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/assignment", { headers: teamUser.cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(getAssignRes.status).toBe(200);
      expect(await getAssignRes.json()).toMatchObject({
        assignment: { assigneeEmail: "agent@alpha.example", status: "PENDING" },
      });

      const postNoteRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/notes", {
          method: "POST",
          headers: teamUser.cookieHeader,
          body: JSON.stringify({ body: "Escalated to Tier 2" }),
        }),
        SAAS_ENV,
        CTX,
      );
      expect(postNoteRes.status).toBe(201);
      const createdNote = (await postNoteRes.json()) as { note: { id: string; body: string } };
      expect(createdNote.note.body).toBe("Escalated to Tier 2");

      const listNotesRes = await worker.fetch(
        saasReq("/api/saas/mailbox/messages/m-shared-1/notes", { headers: teamUser.cookieHeader }),
        SAAS_ENV,
        CTX,
      );
      expect(listNotesRes.status).toBe(200);
      expect(((await listNotesRes.json()) as { items: Array<{ id: string }> }).items).toHaveLength(1);

      // Non-admin member cannot delete owner's note -> 403
      const memberUserId = newId();
      const now = nowIso();
      await DB.batch([
        DB.prepare(
          `INSERT INTO users (id, email, display_name, password_hash, password_salt, status, email_verified_at, created_at, updated_at)
           VALUES (?1, 'member@team.example', 'Member', 'hash', 'salt', 'ACTIVE', ?2, ?2, ?2)`,
        ).bind(memberUserId, now),
        DB.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           VALUES (?1, ?2, 'member', ?3)`,
        ).bind(teamUser.workspaceId, memberUserId, now),
      ]);
      const memSess = await createSaasSession(DB, {
        userId: memberUserId,
        workspaceId: teamUser.workspaceId,
      });
      const memCookie = { Cookie: `mv_session=${encodeURIComponent(memSess.token)}` };
      const forbiddenDel = await worker.fetch(
        saasReq(`/api/saas/mailbox/messages/m-shared-1/notes/${createdNote.note.id}`, {
          method: "DELETE",
          headers: memCookie,
        }),
        SAAS_ENV,
        CTX,
      );
      expect(forbiddenDel.status).toBe(403);

      // Owner deletes note -> 200
      const okDel = await worker.fetch(
        saasReq(`/api/saas/mailbox/messages/m-shared-1/notes/${createdNote.note.id}`, {
          method: "DELETE",
          headers: teamUser.cookieHeader,
        }),
        SAAS_ENV,
        CTX,
      );
      expect(okDel.status).toBe(200);
      expect(await okDel.json()).toEqual({ deleted: true, id: createdNote.note.id });
    });
  });
});
