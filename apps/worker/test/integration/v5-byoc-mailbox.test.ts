import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { createSaasSession } from "../../src/db/saas";
import { newId, nowIso } from "../../src/lib/util";
import {
  reconcileByocSends,
  getByocMessage,
  listByocMessages,
  sendByocEmail,
} from "../../src/saas/byoc-mailbox";
import { SOVEREIGN_WORKER_VERSION } from "../../src/saas/fleet";
import { byocNodeKeyAad, byocRefreshTokenAad, byocTokenAad } from "../../src/saas/cf-oauth";
import { encryptSecret, hashPassword } from "../../src/saas/crypto";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared";
import { getTestBindings, type TestBindings } from "./_mf";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ORIGIN = "https://mail.tung.codes";
const ACC_ID = "11111111222222223333333344444444";
const D1_ID = "d1-cust-mailbox-0001";
const PRIMARY_DOMAIN = "alpha.example";
const SECONDARY_DOMAIN = "beta.example";
const CUSTOM_DOMAIN = "mail.alpha.example";
const WORKERS_DEV_URL = "https://mail-vault.cust-acc.workers.dev";
const CF_TOKEN = "cf_managed_customer_token_secret_98765";
const NODE_KEY = "owner_super_secret_node_key_do_not_leak_42";

function makeReq(path: string, init: RequestInit = {}): Request {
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

function cookieVal(res: Response, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${escaped}=([^;]+)`).exec(res.headers.get("set-cookie") ?? "");
  return m?.[1] ? decodeURIComponent(m[1]) : "";
}

function d1Ok(results: unknown[] = [], meta?: { changes?: number }): Response {
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: [{ success: true, results, ...(meta ? { meta } : {}) }],
  });
}

function d1Err(message: string, status = 400): Response {
  return Response.json(
    {
      success: false,
      errors: [{ message }],
      messages: [],
      result: [],
    },
    { status },
  );
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

function reqUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

interface SeedByocOpts {
  storageMode?: "MANAGED" | "EPHEMERAL";
  withToken?: boolean;
  withNodeKey?: boolean;
  customDomain?: string | null;
  workersDevUrl?: string | null;
  secondaryDomain?: boolean;
  authType?: "api_token" | "oauth";
  tokenExpiresAt?: string | null;
  refreshToken?: string | null;
  sendingStatus?: string | null;
}

async function seedByocWorkspace(
  env: Env,
  db: D1Database,
  email: string,
  opts: SeedByocOpts = {},
) {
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

  const workspaceId = body.workspace.id;
  const connId = newId();
  const now = nowIso();
  const storageMode = opts.storageMode ?? "MANAGED";
  const encryptedToken =
    opts.withToken === false
      ? null
      : await encryptSecret(env, CF_TOKEN, byocTokenAad(workspaceId));
  const encryptedNodeKey =
    opts.withNodeKey === false
      ? null
      : await encryptSecret(env, NODE_KEY, byocNodeKeyAad(workspaceId));
  const encryptedRefresh = opts.refreshToken
    ? await encryptSecret(env, opts.refreshToken, byocRefreshTokenAad(workspaceId))
    : null;
  const zones = [
    { id: "zone-alpha", name: PRIMARY_DOMAIN, status: "active", type: "full" },
    ...(opts.secondaryDomain
      ? [{ id: "zone-beta", name: SECONDARY_DOMAIN, status: "active", type: "full" }]
      : []),
  ];

  await db
    .prepare(
      `INSERT INTO byoc_connections (
         id, workspace_id, cf_account_id, cf_account_name, auth_type, storage_mode,
         encrypted_token, encrypted_refresh_token, token_expires_at, encrypted_node_key,
         d1_database_id, worker_name, custom_domain, workers_dev_url,
         primary_domain, primary_alias, zones_json, capabilities_json,
         r2_ready, sending_status, status, last_verified_at, created_at, updated_at
       ) VALUES (?1, ?2, ?3, 'Cust CF', ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'mail-vault', ?11, ?12, ?13, ?14, ?15, '[]', 1, ?16, 'CONNECTED', ?17, ?17, ?17)`,
    )
    .bind(
      connId,
      workspaceId,
      ACC_ID,
      opts.authType ?? "api_token",
      storageMode,
      encryptedToken,
      encryptedRefresh,
      opts.tokenExpiresAt ?? null,
      encryptedNodeKey,
      D1_ID,
      opts.customDomain === undefined ? CUSTOM_DOMAIN : opts.customDomain,
      opts.workersDevUrl === undefined ? WORKERS_DEV_URL : opts.workersDevUrl,
      PRIMARY_DOMAIN,
      `hello@${PRIMARY_DOMAIN}`,
      JSON.stringify(zones),
      opts.sendingStatus ?? "READY",
      now,
    )
    .run();

  await db
    .prepare(
      `INSERT INTO byoc_domains (
         id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, created_at, updated_at, sending_status
       ) VALUES (?1, ?2, ?3, 'zone-alpha', ?4, 'active', ?5, ?5, ?6)`,
    )
    .bind(newId(), workspaceId, connId, PRIMARY_DOMAIN, now, opts.sendingStatus ?? "READY")
    .run();

  if (opts.secondaryDomain) {
    await db
      .prepare(
        `INSERT INTO byoc_domains (
           id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, created_at, updated_at, sending_status
         ) VALUES (?1, ?2, ?3, 'zone-beta', ?4, 'active', ?5, ?5, 'READY')`,
      )
      .bind(newId(), workspaceId, connId, SECONDARY_DOMAIN, now)
      .run();
  }

  const sess = cookieVal(reg, "mv_session");
  return {
    userId: body.user.id,
    workspaceId,
    cookieHeader: { Cookie: `mv_session=${encodeURIComponent(sess)}` },
  };
}

async function addWorkspaceMember(
  db: D1Database,
  workspaceId: string,
  email: string,
  role: "member" | "admin",
  verified = true,
) {
  const userId = newId();
  const { hash, salt } = await hashPassword("MemberPass!2026");
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO users (id, email, display_name, password_hash, password_salt, status, email_verified_at, created_at, updated_at)
       VALUES (?1, ?2, 'Member', ?3, ?4, 'ACTIVE', ?5, ?6, ?6)`,
    )
    .bind(userId, email, hash, salt, verified ? now : null, now)
    .run();
  await db
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       VALUES (?1, ?2, ?3, ?4)`,
    )
    .bind(workspaceId, userId, role, now)
    .run();
  const sess = await createSaasSession(db, { userId, workspaceId });
  return { userId, cookieHeader: { Cookie: `mv_session=${encodeURIComponent(sess.token)}` } };
}

describe("v5 Phase 5 — BYOC Mailbox Parity API", () => {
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
      ENCRYPTION_MASTER_KEY: "v5-byoc-mailbox-test-master-key-32b!",
      CLOUDFLARE_OAUTH_CLIENT_ID: "cf-oauth-client-test",
      CLOUDFLARE_OAUTH_CLIENT_SECRET: "cf-oauth-secret-test",
      EMAIL: {
        send: vi.fn(async () => ({ messageId: "<test-welcome@send.tung.codes>" })),
      } as unknown as Env["EMAIL"],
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
  });

  it("lists sent/spam folders, excludes archived from unread, paginates by cursor, escapes LIKE wildcards, and includes meta", async () => {
    const { cookieHeader } = await seedByocWorkspace(ENV, DB, "list@cust.example", {
      secondaryDomain: true,
    });
    const seenQueries: Array<{ sql: string; params: unknown[] }> = [];

    const allMsgs = [
      {
        id: "m-3",
        sender: "alice@ext.example",
        sender_name: "Alice",
        recipient: "hello@alpha.example",
        subject: "Deal 100%_off",
        preview: "Promo",
        text_body: "Use code 100%_off\\now",
        otp_code: null,
        raw_key: "raw/m-3.eml",
        direction: "IN",
        thread_key: "thr-1",
        auth_verdict: "PASS",
        has_attachments: 1,
        is_read: 0,
        starred: 0,
        archived: 0,
        trashed: 0,
        is_spam: 0,
        message_id_header: "<m3@ext.example>",
        in_reply_to: null,
        received_at: "2026-12-17T10:00:00.000Z",
      },
      {
        id: "m-2",
        sender: "bob@ext.example",
        sender_name: null,
        recipient: "hello@alpha.example",
        subject: "Same timestamp lower id",
        preview: "Body 2",
        text_body: "Body 2",
        otp_code: null,
        raw_key: "",
        direction: "IN",
        thread_key: null,
        auth_verdict: null,
        has_attachments: 0,
        is_read: 1,
        starred: 1,
        archived: 0,
        trashed: 0,
        is_spam: 0,
        message_id_header: null,
        in_reply_to: null,
        received_at: "2026-12-17T10:00:00.000Z",
      },
      {
        id: "m-1",
        sender: "carol@ext.example",
        sender_name: "Carol",
        recipient: "hello@alpha.example",
        subject: "Older inbox",
        preview: "Body 1",
        text_body: "Body 1",
        otp_code: null,
        raw_key: "",
        direction: "IN",
        thread_key: null,
        auth_verdict: "PASS",
        has_attachments: 0,
        is_read: 0,
        starred: 0,
        archived: 0,
        trashed: 0,
        is_spam: 0,
        message_id_header: null,
        in_reply_to: null,
        received_at: "2026-12-16T10:00:00.000Z",
      },
      {
        id: "m-sent",
        sender: "hello@alpha.example",
        sender_name: "Me",
        recipient: "alice@ext.example",
        subject: "Re: Deal",
        preview: "Thanks",
        text_body: "Thanks",
        otp_code: null,
        raw_key: "",
        direction: "OUT",
        thread_key: "thr-1",
        auth_verdict: "PASS",
        has_attachments: 0,
        is_read: 1,
        starred: 0,
        archived: 0,
        trashed: 0,
        is_spam: 0,
        message_id_header: "<msent@alpha.example>",
        in_reply_to: "<m3@ext.example>",
        received_at: "2026-12-17T11:00:00.000Z",
      },
      {
        id: "m-spam",
        sender: "spam@bad.example",
        sender_name: null,
        recipient: "hello@alpha.example",
        subject: "Win prize",
        preview: "Click",
        text_body: "Click",
        otp_code: null,
        raw_key: "",
        direction: "IN",
        thread_key: null,
        auth_verdict: "FAIL",
        has_attachments: 0,
        is_read: 0,
        starred: 0,
        archived: 0,
        trashed: 0,
        is_spam: 1,
        message_id_header: null,
        in_reply_to: null,
        received_at: "2026-12-17T09:00:00.000Z",
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = reqUrl(input);
      if (url.includes(`/d1/database/${D1_ID}/query`)) {
        expect(getHeader(init, "authorization")).toBe(`Bearer ${CF_TOKEN}`);
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
        const params = body.params ?? [];
        seenQueries.push({ sql: body.sql, params });
        if (body.sql.includes("SUM(CASE WHEN")) {
          return d1Ok([
            {
              inbox_count: 3,
              unread_count: 2,
              starred_count: 1,
              sent_count: 1,
              archived_count: 0,
              spam_count: 1,
              trash_count: 0,
            },
          ]);
        }
        if (body.sql.includes("COALESCE(direction, 'IN') = 'OUT'")) {
          return d1Ok(allMsgs.filter((m) => m.direction === "OUT"));
        }
        if (body.sql.includes("COALESCE(is_spam, 0) = 1")) {
          return d1Ok(allMsgs.filter((m) => m.is_spam === 1));
        }
        if (body.sql.includes("ESCAPE '\\'")) {
          return d1Ok([allMsgs[0]]);
        }
        // Inbox cursor pagination
        let inbox = allMsgs.filter((m) => m.direction === "IN" && m.is_spam === 0);
        if (body.sql.includes("received_at < ?")) {
          const [ts, , id] = params as [string, string, string];
          inbox = inbox.filter((m) => m.received_at < ts || (m.received_at === ts && m.id < id));
        }
        const limit = Number(params[params.length - 1] ?? 51);
        return d1Ok(inbox.slice(0, limit));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Page 1 (limit=2)
    const p1Res = await worker.fetch(
      makeReq("/api/saas/mailbox/messages?folder=inbox&limit=2", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as {
      items: Array<{ id: string; direction: string; hasAttachments: boolean; authVerdict: string | null }>;
      nextCursor: string | null;
      counts: Record<string, number>;
      meta: { domains: string[]; canSend: boolean; workersDevUrl: string; nodeUrl: string };
    };
    expect(p1.items.map((i) => i.id)).toEqual(["m-3", "m-2"]);
    expect(p1.items[0]).toMatchObject({ direction: "IN", hasAttachments: true, authVerdict: "PASS" });
    expect(p1.nextCursor).toBeTruthy();
    expect(p1.counts).toEqual({
      inbox: 3,
      unread: 2,
      starred: 1,
      sent: 1,
      archived: 0,
      spam: 1,
      trash: 0,
    });
    expect(p1.meta).toMatchObject({
      domains: [PRIMARY_DOMAIN, SECONDARY_DOMAIN],
      canSend: true,
      workersDevUrl: WORKERS_DEV_URL,
      nodeUrl: `https://${CUSTOM_DOMAIN}`,
    });

    // Page 2 with cursor
    const p2Res = await worker.fetch(
      makeReq(`/api/saas/mailbox/messages?folder=inbox&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`, {
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p2.items.map((i) => i.id)).toEqual(["m-1"]);
    expect(p2.nextCursor).toBeNull();

    // Sent folder
    const sentRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages?folder=sent", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(sentRes.status).toBe(200);
    expect(((await sentRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual(["m-sent"]);

    // Spam folder
    const spamRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages?folder=spam", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(spamRes.status).toBe(200);
    expect(((await spamRes.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual(["m-spam"]);

    // Unread SQL excludes archived, trashed, and spam
    await worker.fetch(
      makeReq("/api/saas/mailbox/messages?folder=unread", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    const unreadQuery = seenQueries.find(
      (q) => !q.sql.includes("SUM(CASE WHEN") && q.sql.includes("COALESCE(is_read, 0) = 0"),
    );
    expect(unreadQuery?.sql).toContain("COALESCE(archived, 0) = 0");
    expect(unreadQuery?.sql).toContain("COALESCE(is_spam, 0) = 0");

    // Escaped LIKE query including text_body
    const searchRes = await worker.fetch(
      makeReq(`/api/saas/mailbox/messages?folder=all&q=${encodeURIComponent("100%_off\\now")}`, {
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(searchRes.status).toBe(200);
    const likeQuery = seenQueries.find((q) => q.sql.includes("ESCAPE '\\'"));
    expect(likeQuery?.sql).toContain("LOWER(COALESCE(text_body, '')) LIKE ? ESCAPE '\\'");
    expect(likeQuery?.params[0]).toBe("%100\\%\\_off\\\\now%");
  });

  it("falls back cleanly to legacy v1 schema on 'no such column' in list, counts, and detail", async () => {
    const { workspaceId } = await seedByocWorkspace(ENV, DB, "v1@cust.example");
    const fetchMock: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string };
      if (body.sql.includes("is_spam") || body.sql.includes("direction")) {
        return d1Err("no such column: is_spam: SQLITE_ERROR");
      }
      if (body.sql.includes("FROM byoc_attachments")) {
        return d1Err("no such table: byoc_attachments: SQLITE_ERROR");
      }
      if (body.sql.includes("SUM(CASE WHEN")) {
        return d1Ok([
          { inbox_count: 1, unread_count: 1, starred_count: 0, sent_count: 0, archived_count: 0, spam_count: 0, trash_count: 0 },
        ]);
      }
      if (body.sql.includes("UPDATE byoc_messages")) {
        return d1Ok([]);
      }
      return d1Ok([
        {
          id: "legacy-1",
          sender: "old@ext.example",
          sender_name: null,
          recipient: "hello@alpha.example",
          subject: "Legacy v1 email",
          preview: "Works",
          text_body: "Works",
          html_body: "<p>Hi</p><script>alert(1)</script>",
          otp_code: null,
          raw_key: "",
          is_read: 0,
          starred: 0,
          archived: 0,
          trashed: 0,
          received_at: "2026-01-01T00:00:00.000Z",
        },
      ]);
    });

    const list = await listByocMessages(ENV, workspaceId, { folder: "inbox" }, fetchMock);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]!.direction).toBe("IN");
    expect(list.items[0]!.isSpam).toBe(false);
    expect(list.counts.inbox).toBe(1);
    expect(list.counts.sent).toBe(0);

    const spam = await listByocMessages(ENV, workspaceId, { folder: "spam" }, fetchMock);
    expect(spam.items).toEqual([]);

    const detail = await getByocMessage(ENV, workspaceId, "legacy-1", { markRead: false }, fetchMock);
    expect(detail.isRead).toBe(false);
    expect(detail.attachments).toEqual([]);
    expect(detail.thread).toEqual([]);
    expect(detail.htmlBody).not.toContain("<script");
  });

  it("gets message detail with attachments (mapping size_bytes -> size), thread items, HTML sanitization, and marks read", async () => {
    const { cookieHeader } = await seedByocWorkspace(ENV, DB, "detail@cust.example");
    let markedRead = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
      if (body.sql.includes("FROM byoc_attachments")) {
        expect(body.sql).toContain("size_bytes");
        return d1Ok([
          { id: "att-1", filename: "invoice.pdf", content_type: "application/pdf", size_bytes: 4096 },
        ]);
      }
      if (body.sql.includes("WHERE thread_key = ?")) {
        return d1Ok([
          {
            id: "msg-1",
            sender: "a@ext.example",
            sender_name: "Alice",
            subject: "Invoice",
            preview: "See attached",
            direction: "IN",
            is_read: 0,
            received_at: "2026-12-17T08:00:00.000Z",
          },
          {
            id: "msg-2",
            sender: "hello@alpha.example",
            sender_name: "Me",
            subject: "Re: Invoice",
            preview: "Got it",
            direction: "OUT",
            is_read: 1,
            received_at: "2026-12-17T09:00:00.000Z",
          },
        ]);
      }
      if (body.sql.includes("UPDATE byoc_messages SET is_read = 1")) {
        markedRead = true;
        return d1Ok([]);
      }
      if (body.sql.includes("WHERE id = ?")) {
        return d1Ok([
          {
            id: "msg-1",
            sender: "a@ext.example",
            sender_name: "Alice",
            recipient: "hello@alpha.example",
            subject: "Invoice",
            preview: "See attached",
            text_body: "See attached",
            html_body: "<div>Hello<img src='https://evil.test/p.gif'><script>bad()</script></div>",
            otp_code: null,
            raw_key: "raw/msg-1.eml",
            direction: "IN",
            thread_key: "thr-inv",
            auth_verdict: "PASS",
            has_attachments: 1,
            is_read: 0,
            starred: 0,
            archived: 0,
            trashed: 0,
            is_spam: 0,
            message_id_header: "<inv@ext.example>",
            in_reply_to: null,
            received_at: "2026-12-17T08:00:00.000Z",
          },
        ]);
      }
      return d1Ok([]);
    });

    const res = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-1", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(res.status).toBe(200);
    const msg = (await res.json()) as {
      isRead: boolean;
      htmlBody: string;
      attachments: Array<{ id: string; filename: string; contentType: string; size: number }>;
      thread: Array<{ id: string; direction: string; isRead: boolean }>;
    };
    expect(markedRead).toBe(true);
    expect(msg.isRead).toBe(true);
    expect(msg.htmlBody).toContain("Hello");
    expect(msg.htmlBody).not.toContain("<script");
    expect(msg.attachments).toEqual([
      { id: "att-1", filename: "invoice.pdf", contentType: "application/pdf", size: 4096 },
    ]);
    expect(msg.thread).toHaveLength(2);
    expect(msg.thread[0]).toMatchObject({ id: "msg-1", direction: "IN", isRead: true });
    expect(msg.thread[1]).toMatchObject({ id: "msg-2", direction: "OUT", isRead: true });
  });

  it("proxies send with Bearer key (no ?key=), retries workersDevUrl on TLS error, rejects foreign domain, and enforces daily quota", async () => {
    const { workspaceId, cookieHeader } = await seedByocWorkspace(ENV, DB, "send@cust.example", {
      secondaryDomain: true,
    });
    const nodeCalls: Array<{ url: string; auth: string | null; body: unknown }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = reqUrl(input);
      if (url === `https://${CUSTOM_DOMAIN}/api/send`) {
        throw new TypeError(`TLS handshake failed while calling ${NODE_KEY}`);
      }
      if (url === `${WORKERS_DEV_URL}/api/send`) {
        nodeCalls.push({
          url,
          auth: getHeader(init, "authorization"),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return Response.json(
          { id: "out-1", messageId: "<out-1@beta.example>", sent: true },
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Foreign sender domain rejected before calling customer node or charging quota
    const foreignRes = await worker.fetch(
      makeReq("/api/saas/mailbox/send", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({
          from: "ceo@evil.example",
          to: ["victim@ext.example"],
          subject: "Spoof",
          text: "No",
        }),
      }),
      ENV,
      CTX,
    );
    expect(foreignRes.status).toBe(403);
    expect(((await foreignRes.json()) as { error: { code: string } }).error.code).toBe(
      "BYOC_SENDER_DOMAIN_FORBIDDEN",
    );
    expect(nodeCalls).toHaveLength(0);

    // Valid send on secondary domain succeeds via workersDevUrl fallback
    const okRes = await worker.fetch(
      makeReq("/api/saas/mailbox/send", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({
          from: `billing@${SECONDARY_DOMAIN}`,
          fromName: "Billing",
          to: ["client@ext.example"],
          subject: "Receipt",
          text: "Paid!",
        }),
      }),
      ENV,
      CTX,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      id: "out-1",
      messageId: "<out-1@beta.example>",
      sent: true,
    });
    expect(nodeCalls).toHaveLength(1);
    expect(nodeCalls[0]!.url).not.toContain("key=");
    expect(nodeCalls[0]!.auth).toBe(`Bearer ${NODE_KEY}`);

    // Unverified workspace member cannot send
    const unverified = await addWorkspaceMember(DB, workspaceId, "unv@cust.example", "member", false);
    const unvRes = await worker.fetch(
      makeReq("/api/saas/mailbox/send", {
        method: "POST",
        headers: unverified.cookieHeader,
        body: JSON.stringify({
          from: `hello@${PRIMARY_DOMAIN}`,
          to: ["x@ext.example"],
          subject: "Hi",
          text: "Hi",
        }),
      }),
      ENV,
      CTX,
    );
    expect(unvRes.status).toBe(403);

    // Daily sends quota enforced -> 402 PLAN_LIMIT_EXCEEDED
    const today = new Date().toISOString().slice(0, 10);
    await DB.prepare(
      `UPDATE workspace_usage_daily SET count = ?1 WHERE workspace_id = ?2 AND day = ?3 AND metric = 'sends'`,
    )
      .bind(SAAS_PLAN_CATALOG.FREE.sendsPerDayLimit, workspaceId, today)
      .run();

    const quotaRes = await worker.fetch(
      makeReq("/api/saas/mailbox/send", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({
          from: `hello@${PRIMARY_DOMAIN}`,
          to: ["x@ext.example"],
          subject: "Over limit",
          text: "No",
        }),
      }),
      ENV,
      CTX,
    );
    expect(quotaRes.status).toBe(402);
    expect(((await quotaRes.json()) as { error: { code: string } }).error.code).toBe(
      "PLAN_LIMIT_EXCEEDED",
    );
  });

  it("checks all destinations in verified-only mode before dispatch and releases failed reservations", async () => {
    const { workspaceId, cookieHeader } = await seedByocWorkspace(ENV, DB, "verified@cust.example");
    await DB.prepare("UPDATE byoc_connections SET recipient_mode='verified_only' WHERE workspace_id=?").bind(workspaceId).run();
    let sent = 0;
    let available = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(reqUrl(input));
      if (url.pathname === "/api/send") return Response.json({ id: String(++sent) });
      if (!url.pathname.endsWith("/email/routing/addresses") || !available) return new Response(null, { status: 403 });
      const first = url.searchParams.get("page") === "1";
      return Response.json({ success: true, result_info: { total_pages: 2 }, result: [
        { email: first ? "a@demo.example" : "b@demo.example", verified: "2026-12-01T00:00:00Z" },
        { email: "pending@demo.example", verified: null },
      ] });
    });
    const submit = (bcc: string[]) => worker.fetch(makeReq("/api/saas/mailbox/send", {
      method: "POST", headers: cookieHeader, body: JSON.stringify({
        from: `hello@${PRIMARY_DOMAIN}`, to: ["A@demo.example"], cc: ["b@demo.example"], bcc, subject: "Hi", text: "Hi",
      }),
    }), ENV, CTX);
    expect((await submit(["pending@demo.example"])).status).toBe(403);
    available = false;
    expect((await submit([])).status).toBe(424);
    available = true;
    expect((await submit([])).status).toBe(200);
    expect(sent).toBe(1);
    expect(await DB.prepare("SELECT count FROM workspace_usage_daily WHERE workspace_id=? AND metric='sends'")
      .bind(workspaceId).first("count")).toBe(1);
  });

  it("registers only the customer's delivery consumer and all six events, reuses exact matches",async()=>{
    const {workspaceId,cookieHeader} = await seedByocWorkspace(ENV,DB,"events@cust.example");
    const zone="a".repeat(32);
    const url=`/api/saas/cloudflare/domains/${zone}/events`;
    const env={...ENV,CF_ACCOUNT_ID:"b".repeat(32)};
    const submit=(headers=cookieHeader)=>worker.fetch(makeReq(url,{method:"POST",headers,body:"{}"}),env,CTX);
    await DB.prepare("UPDATE byoc_domains SET cf_zone_id=?,sending_domain=? WHERE workspace_id=?")
      .bind(zone,"send.alpha.example",workspaceId).run();
    const member=await addWorkspaceMember(DB,workspaceId,"limited@cust.example","member");
    expect((await submit(member.cookieHeader)).status).toBe(403);
    expect((await submit()).status).toBe(409);
    await DB.prepare(`INSERT INTO fleet_nodes(id,workspace_id,cf_account_id,current_version,rollout_status,created_at,updated_at)
      VALUES ('node1',?,?,?,'HEALTHY',?,?)`).bind(workspaceId,ACC_ID,SOVEREIGN_WORKER_VERSION,nowIso(),nowIso()).run();
    const queues:object[]=[];
    const consumers:{type:string;script_name:string}[]=[];
    const subscriptions:{events:string[]}[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
      const path=new URL(reqUrl(input)).pathname;
      const ok=(result:unknown)=>Response.json({success:true,result});
      if (path.endsWith("/zones/"+zone)) return ok({id:zone,name:PRIMARY_DOMAIN,status:"active",account:{id:ACC_ID}});
      if (!path.includes(`/accounts/${ACC_ID}/`)) return new Response(null,{status:403});
      const body=init?.method==="POST" ? JSON.parse(String(init.body)) : null;
      if(path.endsWith("/queues")) {
        if(body) queues.push({...body,queue_id:"q1"});
        return ok(body?queues[0]:queues);
      }
      if(path.endsWith("/q1/consumers")) {
        if(body) consumers.push(body);
        return ok(body?consumers[0]:consumers);
      }
      if(path.endsWith("/subscriptions")) {
        if(body) subscriptions.push({...body,id:"sub1"});
        return ok(body?subscriptions[0]:subscriptions);
      }
      return new Response(null,{status:404});
    });
    expect((await submit()).status).toBe(200);
    expect((await submit()).status).toBe(200);
    expect(consumers).toMatchObject([{type:"worker",script_name:"mail-vault"}]);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]!.events).toHaveLength(6);
    expect(await DB.prepare("SELECT event_subscription_id FROM byoc_domains WHERE workspace_id=?").bind(workspaceId)
      .first("event_subscription_id")).toBe("sub1");
    consumers[0]!.script_name="other";
    expect((await submit()).status).toBe(409);
    expect(consumers).toHaveLength(1);
  });

  it("keeps one send and one quota entry across repeats, conflicts and uncertain acknowledgement", async () => {
    const { workspaceId, cookieHeader } = await seedByocWorkspace(ENV, DB, "replay@cust.example");
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (!reqUrl(input).endsWith("/api/send")) return Response.json({success:true,result:[{results:[]}]});
      if (++calls === 1) return Response.json({id:"out-1", sent:true});
      throw new TypeError("connection lost");
    });
    const submit = (key: string, text = "Hello") => worker.fetch(makeReq("/api/saas/mailbox/send", {
      method:"POST", headers:{...cookieHeader, "Idempotency-Key":key},
      body:JSON.stringify({from:`hello@${PRIMARY_DOMAIN}`, to:["bob@example.test"], subject:"Receipt", text}),
    }), ENV, CTX);
    expect((await submit("a")).status).toBe(200);
    expect((await submit("a")).status).toBe(200);
    expect((await submit("a", "Changed")).status).toBe(409);
    expect((await submit("b")).status).toBe(502);
    expect((await submit("b")).status).toBe(409);
    await DB.prepare("UPDATE byoc_sends SET updated_at='2000-01-01' WHERE state='UNKNOWN'").run();
    vi.mocked(globalThis.fetch).mockImplementation(async input=>{
      if(reqUrl(input).endsWith("/api/send")) calls++;
      return d1Ok([{value:JSON.stringify({result:{id:"out-2",sent:true}})}]);
    });
    await reconcileByocSends(ENV);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM byoc_sends WHERE workspace_id=? AND state='ACCEPTED'")
      .bind(workspaceId).first("n")).toBe(2);
    expect(await (await submit("b")).json()).toMatchObject({id:"out-2"});
    expect(calls).toBe(2);
    expect(await DB.prepare("SELECT count FROM workspace_usage_daily WHERE workspace_id=? AND metric='sends'")
      .bind(workspaceId).first("count")).toBe(2);
  });

  it("returns BYOC_SEND_UNAVAILABLE when node key is absent and never leaks nodeKey on failure", async () => {
    const noKey = await seedByocWorkspace(ENV, DB, "nokey@cust.example", { withNodeKey: false });
    await expect(
      sendByocEmail(ENV, noKey.workspaceId, {
        from: `hello@${PRIMARY_DOMAIN}`,
        to: ["a@ext.example"],
        subject: "Hi",
        text: "Hi",
      }),
    ).rejects.toMatchObject({ status: 400, code: "BYOC_SEND_UNAVAILABLE" });

    const withKey = await seedByocWorkspace(ENV, DB, "failkey@cust.example", { workersDevUrl: null });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failFetch: typeof fetch = vi.fn(async () => {
      throw new Error(`network fail Bearer ${NODE_KEY} raw=${NODE_KEY}`);
    });
    await expect(
      sendByocEmail(
        ENV,
        withKey.workspaceId,
        { from: `hello@${PRIMARY_DOMAIN}`, to: ["a@ext.example"], subject: "Hi", text: "Hi" },
        failFetch,
      ),
    ).rejects.toMatchObject({ status: 502, code: "BYOC_NODE_UNREACHABLE" });
    const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).not.toContain(NODE_KEY);
  });

  it("proxies raw .eml and attachments with strict sandboxed download headers and validates IDs", async () => {
    const { cookieHeader } = await seedByocWorkspace(ENV, DB, "proxy@cust.example");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = reqUrl(input);
      expect(url).not.toContain("key=");
      expect(getHeader(init, "authorization")).toBe(`Bearer ${NODE_KEY}`);
      if (url === `https://${CUSTOM_DOMAIN}/api/messages/msg-1/raw`) {
        return new Response("From: a@b.test\r\nSubject: Hi\r\n\r\nHello", {
          status: 200,
          headers: {
            "Content-Type": "text/html",
            "Content-Disposition": 'inline; filename="../evil.eml"',
            "Set-Cookie": "stolen=1",
          },
        });
      }
      if (url === `https://${CUSTOM_DOMAIN}/api/messages/msg-1/attachments/att-svg`) {
        return new Response("<svg onload=alert(1)/>", {
          status: 200,
          headers: {
            "Content-Type": "image/svg+xml",
            "Content-Disposition": 'inline; filename="payload.svg"',
            "Content-Length": "22",
            "Set-Cookie": "stolen=2",
          },
        });
      }
      if (url === `https://${CUSTOM_DOMAIN}/api/messages/msg-1/attachments/att-pdf`) {
        return new Response("%PDF-1.4", {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": 'attachment; filename="report.pdf"',
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const rawRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-1/raw", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-type")).toBe("message/rfc822");
    expect(rawRes.headers.get("content-disposition")).toBe('attachment; filename="evil.eml"');
    expect(rawRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rawRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(rawRes.headers.get("cache-control")).toBe("private, no-store");
    expect(rawRes.headers.get("set-cookie")).toBeNull();
    expect(await rawRes.text()).toContain("Hello");

    const svgRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-1/attachments/att-svg", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toBe('attachment; filename="payload.svg"');
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgRes.headers.get("cache-control")).toBe("private, no-store");
    expect(svgRes.headers.get("set-cookie")).toBeNull();

    const pdfRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-1/attachments/att-pdf", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");

    // Invalid IDs rejected
    const badRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/bad%20id/raw", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(badRes.status).toBe(400);

    const missingRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-404/raw", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(missingRes.status).toBe(404);
  });

  it("handles patch isSpam, delete (node-first + D1 fallback + 404), bulk actions (RBAC), and empty-trash", async () => {
    const { workspaceId, cookieHeader } = await seedByocWorkspace(ENV, DB, "ops@cust.example");
    const member = await addWorkspaceMember(DB, workspaceId, "mem@cust.example", "member");
    const d1Sqls: string[] = [];
    const nodePaths: string[] = [];
    let messages = new Set(["m-1", "m-2", "m-3"]);
    let nodeDeleteStatus = 200;
    let nodeEmptyTrashStatus = 200;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = reqUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith(`https://${CUSTOM_DOMAIN}`)) {
        const path = new URL(url).pathname;
        nodePaths.push(`${method} ${path}`);
        if (method === "DELETE" && path === "/api/messages/m-1" && nodeDeleteStatus === 200) {
          messages.delete("m-1");
          return Response.json({ ok: true, deleted: true });
        }
        if (method === "DELETE") {
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        if (method === "POST" && path === "/api/messages/bulk") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { ids: string[] };
          for (const id of body.ids) messages.delete(id);
          return Response.json({ ok: true, action: "delete", affected: body.ids.length });
        }
        if (method === "POST" && path === "/api/messages/empty-trash") {
          if (nodeEmptyTrashStatus === 200) return Response.json({ ok: true, deleted: 4 });
          return Response.json({ error: "Not found" }, { status: 404 });
        }
      }
      if (url.includes(`/d1/database/${D1_ID}/query`)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
        d1Sqls.push(body.sql);
        if (body.sql.includes("SELECT id FROM byoc_messages WHERE id = ?")) {
          const id = String(body.params?.[0] ?? "");
          return d1Ok(messages.has(id) ? [{ id }] : []);
        }
        if (body.sql.includes("DELETE FROM byoc_messages WHERE id = ?")) {
          messages.delete(String(body.params?.[0] ?? ""));
          return d1Ok([], { changes: 1 });
        }
        if (body.sql.includes("SELECT COUNT(*) AS c FROM byoc_messages WHERE COALESCE(trashed, 0) = 1")) {
          return d1Ok([{ c: 2 }]);
        }
        if (body.sql.includes("DELETE FROM byoc_messages WHERE COALESCE(trashed, 0) = 1")) {
          return d1Ok([], { changes: 2 });
        }
        return d1Ok([], { changes: 2 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Patch isSpam clears archived
    const patchRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/m-2", {
        method: "PATCH",
        headers: cookieHeader,
        body: JSON.stringify({ isSpam: true }),
      }),
      ENV,
      CTX,
    );
    expect(patchRes.status).toBe(200);
    expect(d1Sqls[d1Sqls.length - 1]).toContain("archived = ?");
    expect(d1Sqls[d1Sqls.length - 1]).toContain("is_spam = ?");

    // Member can bulk read, cannot bulk delete or empty-trash
    const memRead = await worker.fetch(
      makeReq("/api/saas/mailbox/bulk", {
        method: "POST",
        headers: member.cookieHeader,
        body: JSON.stringify({ ids: ["m-1", "m-2"], action: "read" }),
      }),
      ENV,
      CTX,
    );
    expect(memRead.status).toBe(200);
    expect(await memRead.json()).toEqual({ action: "read", affected: 2 });

    const memDel = await worker.fetch(
      makeReq("/api/saas/mailbox/bulk", {
        method: "POST",
        headers: member.cookieHeader,
        body: JSON.stringify({ ids: ["m-1"], action: "delete" }),
      }),
      ENV,
      CTX,
    );
    expect(memDel.status).toBe(403);

    const memEmpty = await worker.fetch(
      makeReq("/api/saas/mailbox/empty-trash", {
        method: "POST",
        headers: member.cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(memEmpty.status).toBe(403);

    // Bulk spam sets is_spam = 1, archived = 0
    const spamRes = await worker.fetch(
      makeReq("/api/saas/mailbox/bulk", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ ids: ["m-2", "m-3"], action: "spam" }),
      }),
      ENV,
      CTX,
    );
    expect(spamRes.status).toBe(200);
    expect(d1Sqls[d1Sqls.length - 1]).toContain("is_spam = 1, archived = 0");

    // Admin bulk delete prefers customer node
    const bulkDel = await worker.fetch(
      makeReq("/api/saas/mailbox/bulk", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ ids: ["m-2", "m-3"], action: "delete" }),
      }),
      ENV,
      CTX,
    );
    expect(bulkDel.status).toBe(200);
    expect(await bulkDel.json()).toEqual({ action: "delete", affected: 2 });
    expect(nodePaths).toContain("POST /api/messages/bulk");

    // Delete m-1 via customer node
    const del1 = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/m-1", { method: "DELETE", headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(del1.status).toBe(200);
    expect(nodePaths).toContain("DELETE /api/messages/m-1");

    // Delete fallback when node returns 404 (legacy v1 node) -> deletes in D1
    messages = new Set(["m-legacy"]);
    nodeDeleteStatus = 404;
    const delLegacy = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/m-legacy", { method: "DELETE", headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(delLegacy.status).toBe(200);
    expect(d1Sqls.some((s) => s.includes("DELETE FROM byoc_attachments"))).toBe(true);

    // Delete nonexistent -> 404
    const delMissing = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/m-nope", { method: "DELETE", headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(delMissing.status).toBe(404);

    // Empty trash prefers node
    const empty1 = await worker.fetch(
      makeReq("/api/saas/mailbox/empty-trash", { method: "POST", headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(empty1.status).toBe(200);
    expect(await empty1.json()).toEqual({ deleted: 4 });

    // Empty trash falls back to D1 when node returns 404
    nodeEmptyTrashStatus = 404;
    const empty2 = await worker.fetch(
      makeReq("/api/saas/mailbox/empty-trash", { method: "POST", headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(empty2.status).toBe(200);
    expect(await empty2.json()).toEqual({ deleted: 2 });
  });

  it("supports multi-domain aliases (create, duplicate check at plan limit, patch PAUSED, delete) and secondary-domain test email", async () => {
    const { cookieHeader } = await seedByocWorkspace(ENV, DB, "alias@cust.example", {
      secondaryDomain: true,
    });
    const aliases: Array<{ address: string; label: string | null; status: string; created_at: string }> = [
      { address: `hello@${PRIMARY_DOMAIN}`, label: "Main", status: "ACTIVE", created_at: "2026-12-01T00:00:00Z" },
      { address: `a@${PRIMARY_DOMAIN}`, label: null, status: "ACTIVE", created_at: "2026-12-02T00:00:00Z" },
      { address: `b@${PRIMARY_DOMAIN}`, label: null, status: "ACTIVE", created_at: "2026-12-03T00:00:00Z" },
      { address: `c@${PRIMARY_DOMAIN}`, label: null, status: "ACTIVE", created_at: "2026-12-04T00:00:00Z" },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
      const params = body.params ?? [];
      if (body.sql.includes("INSERT INTO byoc_aliases")) {
        const addr = String(params[0]).toLowerCase();
        const idx = aliases.findIndex((a) => a.address.toLowerCase() === addr);
        if (idx >= 0 || aliases.length >= Number(params.at(-1))) return d1Ok([]);
        const row = {
          address: addr,
          label: (params[1] as string | null) ?? null,
          status: "ACTIVE",
          created_at: String(params[2]),
        };
        aliases.push(row);
        return d1Ok([{ address: addr }]);
      }
      if (body.sql.includes("SELECT COUNT(*) AS total, COUNT(*) FILTER")) {
        return d1Ok([{ total: aliases.length, present: Number(aliases.some((a) => a.address === params[0])) }]);
      }
      if (body.sql.includes("UPDATE byoc_aliases")) {
        const addr = String(params[params.length - 1]).toLowerCase();
        const row = aliases.find((a) => a.address.toLowerCase() === addr);
        if (row) {
          if (body.sql.includes("label = ?")) row.label = (params[0] as string | null) ?? null;
          if (body.sql.includes("status = ?")) {
            row.status = String(body.sql.includes("label = ?") ? params[1] : params[0]);
          }
        }
        return d1Ok([], { changes: row ? 1 : 0 });
      }
      if (body.sql.includes("DELETE FROM byoc_aliases")) {
        const addr = String(params[0]).toLowerCase();
        const before = aliases.length;
        const remaining = aliases.filter((a) => a.address.toLowerCase() !== addr);
        aliases.splice(0, aliases.length, ...remaining);
        return d1Ok([], { changes: before - aliases.length });
      }
      if (body.sql.includes("FROM byoc_aliases") && body.sql.includes("WHERE LOWER(address) = ?")) {
        const addr = String(params[0]).toLowerCase();
        const onlyActive = body.sql.includes("status = 'ACTIVE'");
        return d1Ok(
          aliases.filter((a) => a.address.toLowerCase() === addr && (!onlyActive || a.status === "ACTIVE")),
        );
      }
      if (body.sql.includes("FROM byoc_aliases")) {
        return d1Ok([...aliases]);
      }
      return d1Ok([]);
    });

    // List includes all configured domains
    const listRes = await worker.fetch(
      makeReq("/api/saas/mailbox/aliases", { headers: cookieHeader }),
      ENV,
      CTX,
    );
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { domains: string[] }).domains).toEqual([
      PRIMARY_DOMAIN,
      SECONDARY_DOMAIN,
    ]);

    // Create 5th alias on secondary domain (hits FREE aliasesLimit = 5)
    const createRes = await worker.fetch(
      makeReq("/api/saas/mailbox/aliases", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ localPart: "support", domain: SECONDARY_DOMAIN, label: "Support" }),
      }),
      ENV,
      CTX,
    );
    expect(createRes.status).toBe(201);
    expect(await createRes.json()).toMatchObject({
      address: `support@${SECONDARY_DOMAIN}`,
      status: "ACTIVE",
    });

    // A conflicting create at capacity must preserve the existing alias. Edits use PATCH.
    const dupRes = await worker.fetch(
      makeReq("/api/saas/mailbox/aliases", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ localPart: "support", domain: SECONDARY_DOMAIN, label: "Support Desk" }),
      }),
      ENV,
      CTX,
    );
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toMatchObject({ error: { code: "ALIAS_EXISTS" } });
    expect(aliases.find((a) => a.address === `support@${SECONDARY_DOMAIN}`)?.label).toBe("Support");

    // Creating a 6th distinct alias is blocked with 402
    const overRes = await worker.fetch(
      makeReq("/api/saas/mailbox/aliases", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ localPart: "extra", domain: SECONDARY_DOMAIN }),
      }),
      ENV,
      CTX,
    );
    expect(overRes.status).toBe(402);

    // Test email works for secondary domain active alias
    const testOk = await worker.fetch(
      makeReq("/api/saas/mailbox/test-email", {
        method: "POST",
        headers: cookieHeader,
        body: JSON.stringify({ to: `support@${SECONDARY_DOMAIN}` }),
      }),
      ENV,
      CTX,
    );
    expect(testOk.status).toBe(200);
    expect(await testOk.json()).toEqual({ sent: true, to: `support@${SECONDARY_DOMAIN}` });

    // Patch alias to PAUSED
    const patchRes = await worker.fetch(
      makeReq(`/api/saas/mailbox/aliases/${encodeURIComponent(`support@${SECONDARY_DOMAIN}`)}`, {
        method: "PATCH",
        headers: cookieHeader,
        body: JSON.stringify({ status: "PAUSED", label: "Paused Desk" }),
      }),
      ENV,
      CTX,
    );
    expect(patchRes.status).toBe(200);
    expect(aliases.find((a) => a.address === `support@${SECONDARY_DOMAIN}`)?.status).toBe("PAUSED");

    // Delete alias
    const delRes = await worker.fetch(
      makeReq(`/api/saas/mailbox/aliases/${encodeURIComponent(`support@${SECONDARY_DOMAIN}`)}`, {
        method: "DELETE",
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(delRes.status).toBe(200);

    // Deleting again returns 404
    const del404 = await worker.fetch(
      makeReq(`/api/saas/mailbox/aliases/${encodeURIComponent(`support@${SECONDARY_DOMAIN}`)}`, {
        method: "DELETE",
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(del404.status).toBe(404);
  });

  it("summarizes via customer sovereign Worker AI when no BYOK key is set, else returns BYOC_AI_KEY_REQUIRED", async () => {
    const { cookieHeader } = await seedByocWorkspace(ENV, DB, "ai@cust.example");
    let aiAvailable = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = reqUrl(input);
      if (url === `https://${CUSTOM_DOMAIN}/api/ai/summarize`) {
        expect(getHeader(init, "authorization")).toBe(`Bearer ${NODE_KEY}`);
        if (!aiAvailable) return Response.json({ error: "Workers AI not configured" }, { status: 503 });
        return Response.json({
          summary: "Customer asked for a refund.",
          keyPoints: ["Order #42"],
          actionItems: ["Reply with policy"],
        });
      }
      if (url.includes(`/d1/database/${D1_ID}/query`)) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string };
        if (body.sql.includes("WHERE id = ?")) {
          return d1Ok([
            {
              id: "msg-ai",
              sender: "buyer@ext.example",
              sender_name: "Buyer",
              recipient: "hello@alpha.example",
              subject: "Refund",
              preview: "Please refund order #42",
              text_body: "Please refund order #42",
              html_body: null,
              otp_code: null,
              raw_key: "",
              is_read: 1,
              starred: 0,
              archived: 0,
              trashed: 0,
              received_at: "2026-12-17T08:00:00.000Z",
            },
          ]);
        }
        return d1Ok([]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const okRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-ai/summarize?lang=en", {
        method: "POST",
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      provider: "workers-ai",
      data: {
        summary: "Customer asked for a refund.",
        keyPoints: ["Order #42"],
        actionItems: ["Reply with policy"],
      },
    });

    aiAvailable = false;
    const failRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages/msg-ai/summarize?lang=en", {
        method: "POST",
        headers: cookieHeader,
      }),
      ENV,
      CTX,
    );
    expect(failRes.status).toBe(400);
    expect(((await failRes.json()) as { error: { code: string } }).error.code).toBe(
      "BYOC_AI_KEY_REQUIRED",
    );
  });

  it("auto-refreshes expired OAuth tokens via getValidByocToken and rejects EPHEMERAL with 400 BYOC_EPHEMERAL_NO_TOKEN", async () => {
    const oauthWs = await seedByocWorkspace(ENV, DB, "oauth@cust.example", {
      authType: "oauth",
      tokenExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      refreshToken: "cf_refresh_token_123",
    });

    let refreshed = false;
    const oauthFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = reqUrl(input);
      if (url === "https://dash.cloudflare.com/oauth2/token") {
        refreshed = true;
        return Response.json({
          access_token: "cf_fresh_oauth_token_999",
          refresh_token: "cf_refresh_token_456",
          expires_in: 3600,
        });
      }
      if (url.includes(`/d1/database/${D1_ID}/query`)) {
        expect(getHeader(init, "authorization")).toBe("Bearer cf_fresh_oauth_token_999");
        return d1Ok([]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const listed = await listByocMessages(ENV, oauthWs.workspaceId, {}, oauthFetch);
    expect(refreshed).toBe(true);
    expect(listed.items).toEqual([]);

    const eph = await seedByocWorkspace(ENV, DB, "eph@cust.example", {
      storageMode: "EPHEMERAL",
      withToken: false,
    });
    const ephRes = await worker.fetch(
      makeReq("/api/saas/mailbox/messages", { headers: eph.cookieHeader }),
      ENV,
      CTX,
    );
    expect(ephRes.status).toBe(400);
    expect(((await ephRes.json()) as { error: { code: string } }).error.code).toBe(
      "BYOC_EPHEMERAL_NO_TOKEN",
    );
  });
});
