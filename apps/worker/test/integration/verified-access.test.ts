import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { createJmapToken } from "../../src/jmap/server";
import { getTestBindings, type TestBindings } from "./_mf";

const ORIGIN = "https://mail.tung.codes";
const OWNER = "owner@tung.codes";
const SECOND_OWNER = "second@tung.codes";
const CTX = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let bindings: TestBindings;
let DB: D1Database;
let env: Env;
let sent: Array<{ to: string[]; text?: string }> = [];

beforeAll(async () => {
  bindings = await getTestBindings();
  DB = bindings.db;
  env = {
    ...bindings.env,
    ENVIRONMENT: "production",
    DEV_AUTH_BYPASS: "false",
    SAAS_PUBLIC_HOSTS: "mail.tung.codes",
    ENCRYPTION_MASTER_KEY: "test-verified-access-master-key-32by",
    ALLOWED_EMAILS: `${OWNER},${SECOND_OWNER}`,
    EMAIL: {
      send: async (msg: { to: string[]; text?: string }) => {
        sent.push(msg);
        return { messageId: `msg-${sent.length}` };
      },
    } as unknown as SendEmail,
  };
});

afterAll(async () => {
  await bindings.dispose();
});

beforeEach(async () => {
  sent = [];
  for (const table of [
    "jmap_tokens",
    "auth_tokens",
    "user_sessions",
    "workspace_invitations",
    "workspace_subscriptions",
    "workspace_members",
    "workspaces",
    "users",
  ]) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
});

async function call(
  path: string,
  init: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {},
) {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    "x-mailvault": "1",
    "content-type": "application/json",
  };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    env,
    CTX,
  );
  const cookie = /mv_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  const json = (await res.json().catch(() => null)) as any;
  return { status: res.status, json, cookie: cookie ? `mv_session=${cookie}` : "" };
}

async function register(email: string) {
  const res = await call("/api/saas/auth/register", {
    method: "POST",
    body: { email, password: "Password!2027" },
  });
  expect(res.status).toBe(201);
  return res;
}

function emailedToken(): string {
  return decodeURIComponent(/token=([A-Za-z0-9_%-]+)/.exec(sent.at(-1)?.text ?? "")![1]!);
}

const verify = (cookie?: string) =>
  call("/api/saas/auth/verify-email", { method: "POST", body: { token: emailedToken() }, cookie });

const mintToken = (cookie: string) =>
  call("/api/jmap/tokens", { method: "POST", body: { label: "Desktop" }, cookie });

async function verifiedAt(email: string): Promise<string | null | undefined> {
  const row = await DB.prepare(`SELECT email_verified_at FROM users WHERE email = ?1`)
    .bind(email)
    .first<{ email_verified_at: string | null }>();
  return row?.email_verified_at;
}

async function invite(adminCookie: string, email: string): Promise<string> {
  await DB.prepare(`UPDATE workspaces SET plan = 'PRO'`).run();
  await DB.prepare(
    `INSERT OR REPLACE INTO workspace_subscriptions (workspace_id, plan, provider, status, seats_limit, domains_limit, sends_per_day_limit, updated_at)
     SELECT id, 'PRO', 'manual', 'ACTIVE', 3, 5, 300, ?1 FROM workspaces`,
  )
    .bind(new Date().toISOString())
    .run();
  const res = await call("/api/saas/workspace/members", {
    method: "POST",
    body: { email, role: "member" },
    cookie: adminCookie,
  });
  expect(res.status).toBe(201);
  return new URLSearchParams(res.json.inviteUrl.split("?")[1]).get("token")!;
}

const accept = (token: string) =>
  call("/api/saas/workspace/invitations/accept", {
    method: "POST",
    body: { token, password: "Password!2027" },
  });

describe("account access requires a verified address", () => {
  it("requires a verified address for mailbox and JMAP token access", async () => {
    const signup = await register(OWNER);
    expect((await call("/api/messages", { cookie: signup.cookie })).status).toBe(403);
    expect((await mintToken(signup.cookie)).status).toBe(403);

    const ws = await DB.prepare(`SELECT id FROM workspaces`).first<{ id: string }>();
    const { token } = await createJmapToken(DB, ws!.id, OWNER, {
      label: "Old",
      scopes: "mail:read",
    });
    expect((await call("/api/jmap/session", { bearer: token })).status).toBe(403);
  });

  it("leaves an invited account unverified until its email link is used", async () => {
    const inviter = await register("someone@example.com");
    const link = await invite(inviter.cookie, OWNER);
    const joined = await accept(link);
    expect(joined.status).toBe(200);
    expect(joined.json.user.emailVerified).toBe(false);
    expect(await verifiedAt(OWNER)).toBeNull();
    expect(sent.at(-1)?.to).toEqual([OWNER]);
    expect((await call("/api/messages", { cookie: joined.cookie })).status).toBe(403);
    expect((await mintToken(joined.cookie)).status).toBe(403);
  });

  it("verifies an ALLOWED_EMAILS address from its own session", async () => {
    const other = await register("someone@example.com");
    const signup = await register(OWNER);

    expect((await verify()).status).toBe(403);
    expect((await verify(other.cookie)).status).toBe(403);
    expect(await verifiedAt(OWNER)).toBeNull();

    expect((await verify(signup.cookie)).status).toBe(200);
    expect((await call("/api/messages", { cookie: signup.cookie })).status).toBe(200);
    const minted = await mintToken(signup.cookie);
    expect(minted.status).toBe(201);
    expect((await call("/api/jmap/session", { bearer: minted.json.token })).status).toBe(200);
  });

  it("ends JMAP token access together with workspace membership", async () => {
    const admin = await register(OWNER);
    expect((await verify(admin.cookie)).status).toBe(200);
    const member = await accept(await invite(admin.cookie, SECOND_OWNER));
    expect((await verify(member.cookie)).status).toBe(200);
    const minted = await mintToken(member.cookie);
    expect((await call("/api/jmap/session", { bearer: minted.json.token })).status).toBe(200);

    const user = await DB.prepare(`SELECT id FROM users WHERE email = ?1`)
      .bind(SECOND_OWNER)
      .first<{ id: string }>();
    const removed = await call(`/api/saas/workspace/members/${user!.id}`, {
      method: "DELETE",
      cookie: admin.cookie,
    });
    expect(removed.status).toBe(200);
    expect((await call("/api/jmap/session", { bearer: minted.json.token })).status).toBe(401);

    const ws = await DB.prepare(`SELECT workspace_id AS id FROM workspace_members`).first<{
      id: string;
    }>();
    const leftover = await createJmapToken(DB, ws!.id, SECOND_OWNER, {
      label: "Left over",
      scopes: "mail:read",
    });
    expect((await call("/api/jmap/session", { bearer: leftover.token })).status).toBe(403);
  });
});
