import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { Hono } from "hono";
import type { AppEnv } from "../../src/app-env";
import type { Env } from "../../src/env";
import {
  addPasskey,
  findPasskeyByCredential,
  getOrCreatePasskeyUserId,
  grantIsValid,
  listPasskeys,
  newGrant,
  toPublic,
} from "../../src/db/security";
import { ensureWorkspaceForActor } from "../../src/db/saas";
import { buildJmapSession, createJmapToken, executeJmapRequest } from "../../src/jmap/server";
import { handleError } from "../../src/lib/errors";
import { log } from "../../src/lib/logging";
import { registrationOptions, verifyAssertion } from "../../src/lib/webauthn";
import { jmapRoute } from "../../src/routes/jmap";
import { requireIrreversibleStepUp } from "../../src/security/irreversible";
import { getTestBindings, type TestBindings } from "../integration/_mf";

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

let bindings: TestBindings;
let db: D1Database;
let env: Env;

beforeAll(async () => {
  bindings = await getTestBindings();
  db = bindings.db;
  env = bindings.env;
});

afterAll(async () => {
  await bindings?.dispose();
});

beforeEach(async () => {
  await db.prepare(`DELETE FROM passkeys`).run();
  await db.prepare(`DELETE FROM step_up_grants`).run();
  await db.prepare(`DELETE FROM app_settings`).run();
  await db.prepare(`DELETE FROM jmap_tokens`).run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logging PII redaction and circular-ref safety", () => {
  it("handles circular objects/arrays, depth cap, bigint, Error, and serialization failures without throwing", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cyclic: Record<string, unknown> = { ok: true, count: 42n };
    cyclic.self = cyclic;
    const cyclicArr: unknown[] = [1];
    cyclicArr.push(cyclicArr);
    cyclic.arr = cyclicArr;
    cyclic.boom = new Error("Upstream failed Bearer superSecretToken12345");

    let deep: Record<string, unknown> = { leaf: "hidden" };
    for (let i = 0; i < 10; i += 1) deep = { child: deep };
    cyclic.deep = deep;

    expect(() => log.warn("cycle_test", cyclic)).not.toThrow();
    const parsed = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, any>;
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBe("42");
    expect(parsed.self).toBe("[circular]");
    expect(parsed.arr[1]).toBe("[circular]");
    expect(parsed.boom.name).toBe("Error");
    expect(parsed.boom.message).not.toContain("superSecretToken12345");
    expect(parsed.boom.message).toContain("Bearer [redacted]");
    expect(JSON.stringify(parsed.deep)).toContain("[max-depth]");

    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, "bad", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    expect(() => log.warn("explode_test", throwing)).not.toThrow();
    const fallback = JSON.parse(String(spy.mock.calls[1]?.[0])) as Record<string, any>;
    expect(fallback).toMatchObject({
      level: "warn",
      event: "explode_test",
      error: "log_serialization_failed",
    });
    expect(typeof fallback.time).toBe("string");
  });

  it("redacts email-bearing keys, IP keys, and secrets inside error strings", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    log.info("pii_test", {
      actor: "Alice.Owner@Example.COM",
      email: "bob@example.org",
      owner_email: "carol@example.net",
      to: ["dave@example.io", "system"],
      ip_hint: "203.0.113.42",
      "cf-connecting-ip": "198.51.100.7",
      error: "401 Bearer secretBearerValue999 https://x.test?token=tokABC mv_jmap_xyz123456789",
      reason: "bad key https://x.test?api_key=keyXYZ",
    });
    const raw = String(spy.mock.calls[0]?.[0]);
    expect(raw).not.toContain("Alice.Owner");
    expect(raw).not.toContain("bob@");
    expect(raw).not.toContain("carol@");
    expect(raw).not.toContain("dave@");
    expect(raw).not.toContain("203.0.113.42");
    expect(raw).not.toContain("198.51.100.7");
    expect(raw).not.toContain("secretBearerValue999");
    expect(raw).not.toContain("tokABC");
    expect(raw).not.toContain("xyz123456789");
    expect(raw).not.toContain("keyXYZ");

    const parsed = JSON.parse(raw) as Record<string, any>;
    expect(parsed.actor).toBe("*@example.com");
    expect(parsed.email).toBe("*@example.org");
    expect(parsed.owner_email).toBe("*@example.net");
    expect(parsed.to).toEqual(["*@example.io", "system"]);
    expect(parsed.ip_hint).toBe("[redacted-ip]");
    expect(parsed["cf-connecting-ip"]).toBe("[redacted-ip]");
    expect(parsed.error).toContain("Bearer [redacted]");
    expect(parsed.error).toContain("token=[redacted]");
    expect(parsed.error).toContain("mv_jmap_[redacted]");
    expect(parsed.reason).toContain("api_key=[redacted]");
  });
});

describe("JMAP hardening", () => {
  function jmapTestApp(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.onError(handleError);
    app.route("/", jmapRoute);
    return app;
  }

  it("advertises mayCreateTopLevelMailbox: false and returns canCalculateChanges: false on Email/query", async () => {
    const session = (await buildJmapSession(env, "https://mail.example", "ws-1", "owner@example.com")) as any;
    expect(session.capabilities["urn:ietf:params:jmap:mail"].mayCreateTopLevelMailbox).toBe(false);

    const res = await executeJmapRequest(env, "ws-1", {
      methodCalls: [["Email/query", { filter: {} }, "q1"]],
    });
    expect(res.methodResponses[0]?.[0]).toBe("Email/query");
    expect(res.methodResponses[0]?.[1].canCalculateChanges).toBe(false);
  });

  it("rejects Bearer tokens whose owner is no longer a data-plane owner and guards /blob and /upload", async () => {
    const ws = await ensureWorkspaceForActor(db, {
      email: "owner@example.com",
    });
    const { token: removedToken } = await createJmapToken(db, ws.id, "former@example.com", {
      label: "Old Laptop",
      scopes: "mail:read,mail:write,mail:send",
    });
    const { token: ownerToken } = await createJmapToken(db, ws.id, "owner@example.com", {
      label: "Current Laptop",
      scopes: "mail:read,mail:write,mail:send",
    });
    const prodEnv: Env = {
      ...env,
      ENVIRONMENT: "production",
      DEV_AUTH_BYPASS: "false",
      ALLOWED_EMAILS: "owner@example.com",
    };
    const app = jmapTestApp();

    const denied = await app.fetch(
      new Request("https://mail.example/api/jmap/session", {
        headers: { Authorization: `Bearer ${removedToken}` },
      }),
      prodEnv,
      CTX,
    );
    expect(denied.status).toBe(403);

    const allowed = await app.fetch(
      new Request("https://mail.example/api/jmap/session", {
        headers: { Authorization: `Bearer ${ownerToken}` },
      }),
      prodEnv,
      CTX,
    );
    expect(allowed.status).toBe(200);

    for (const path of ["/api/jmap/blob/abc", `/api/jmap/upload/${ws.id}`]) {
      const unauth = await app.fetch(new Request(`https://mail.example${path}`), prodEnv, CTX);
      expect(unauth.status, path).toBe(401);
      const authed = await app.fetch(
        new Request(`https://mail.example${path}`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        }),
        prodEnv,
        CTX,
      );
      expect(authed.status, path).toBe(501);
    }
  });

  it("returns JMAP invalidArguments instead of throwing on null/malformed args and tuples", async () => {
    const res = await executeJmapRequest(env, "ws-1", {
      methodCalls: [
        ["Mailbox/get", null, "c-null"],
        ["Mailbox/get", "not-an-object", "c-str"],
        ["Mailbox/get", { ids: "inbox" }, "c-ids-mb"],
        ["Email/get", { ids: 123 }, "c-ids-em"],
        ["Email/query", { filter: "bad" }, "c-filter"],
        ["Email/set", { update: [] }, "c-update"],
        ["Email/set", { destroy: "m1" }, "c-destroy"],
        ["EmailSubmission/set", { create: null }, "c-create-ok"],
        ["EmailSubmission/set", { create: "bad" }, "c-create-bad"],
        "not-a-tuple",
        ["Mailbox/get"],
        [42, {}, "c-num-method"],
        ["Email/set", { update: { m1: null } }, "c-null-patch"],
      ] as any,
    });

    const byId = new Map(res.methodResponses.map((r) => [r[2], r]));
    for (const id of [
      "c-null",
      "c-str",
      "c-ids-mb",
      "c-ids-em",
      "c-filter",
      "c-update",
      "c-destroy",
      "c-create-bad",
      "c-num-method",
    ]) {
      expect(byId.get(id)?.[0], id).toBe("error");
      expect(byId.get(id)?.[1].type, id).toBe("invalidArguments");
    }
    expect(byId.get("c-create-ok")?.[0]).toBe("EmailSubmission/set");
    expect((byId.get("c-null-patch")?.[1].notUpdated as Record<string, any>)?.m1?.type).toBe(
      "invalidProperties",
    );
    expect(res.methodResponses).toHaveLength(13);
  });
});

describe("passkeys and scoped step-up grants", () => {
  it("enforces actorEmail, sessionId, and operation when stored while keeping legacy grants valid", async () => {
    const scoped = await newGrant(db, 60_000, {
      actorEmail: "Alice@Example.com",
      sessionId: "sess-1",
      operation: "alias.purge",
    });
    expect(
      await grantIsValid(db, scoped.token, {
        actorEmail: "alice@example.com",
        sessionId: "sess-1",
        operation: "alias.purge",
      }),
    ).toBe(true);
    expect(
      await grantIsValid(db, scoped.token, {
        actorEmail: "bob@example.com",
        sessionId: "sess-1",
        operation: "alias.purge",
      }),
    ).toBe(false);
    expect(
      await grantIsValid(db, scoped.token, {
        actorEmail: "alice@example.com",
        sessionId: "sess-2",
        operation: "alias.purge",
      }),
    ).toBe(false);
    expect(
      await grantIsValid(db, scoped.token, {
        actorEmail: "alice@example.com",
        sessionId: null,
        operation: "alias.purge",
      }),
    ).toBe(false);
    expect(
      await grantIsValid(db, scoped.token, {
        actorEmail: "alice@example.com",
        sessionId: "sess-1",
        operation: "domain.forget",
      }),
    ).toBe(false);

    // Session-wide grant (operation = null) remains compatible with 3-arg callers.
    const sessionWide = await newGrant(db, 60_000, {
      actorEmail: "alice@example.com",
      sessionId: "sess-1",
      operation: null,
    });
    await expect(
      requireIrreversibleStepUp(db, sessionWide.token, "message.delete"),
    ).resolves.toBeUndefined();
    await expect(
      requireIrreversibleStepUp(db, sessionWide.token, "message.delete", {
        actorEmail: "bob@example.com",
        sessionId: "sess-1",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Legacy grant with null scope columns stays valid when checked with scope.
    const legacy = await newGrant(db, 60_000);
    expect(
      await grantIsValid(db, legacy.token, {
        actorEmail: "alice@example.com",
        sessionId: "sess-9",
        operation: "passkey.remove",
      }),
    ).toBe(true);
  });

  it("stores opaque userId and rpId on passkeys, avoids raw email in user.id, and checks rpId on assertion", async () => {
    const email = "owner@example.com";
    const userId = await getOrCreatePasskeyUserId(db, email, []);
    expect(userId.length).toBeGreaterThanOrEqual(24);
    expect(userId).not.toContain(email);

    const rp = { rpName: "MailVault", rpID: "mail.example.com", origin: "https://mail.example.com" };
    const opts = await registrationOptions(rp, email, [], userId);
    const decodedUserId = Buffer.from(opts.user.id, "base64url").toString("utf8");
    expect(opts.user.id).not.toContain(email);
    expect(decodedUserId).not.toContain(email);

    const stored = await addPasskey(db, {
      credentialId: "cred-opaque-1",
      publicKey: "pub-key-1",
      counter: 0,
      transports: ["internal"],
      deviceLabel: "MacBook",
      userId,
      rpId: rp.rpID,
    });
    expect(stored?.userId).toBe(userId);
    expect(stored?.rpId).toBe("mail.example.com");

    const found = await findPasskeyByCredential(db, "cred-opaque-1");
    expect(found?.userId).toBe(userId);
    expect(found?.rpId).toBe("mail.example.com");
    expect((await listPasskeys(db))[0]?.rpId).toBe("mail.example.com");
    expect("userId" in toPublic(found!)).toBe(false);
    expect("publicKey" in toPublic(found!)).toBe(false);

    // Distinct actor gets a distinct opaque handle; same actor gets the same handle.
    expect(await getOrCreatePasskeyUserId(db, email, [found!])).toBe(userId);
    const otherUserId = await getOrCreatePasskeyUserId(db, "second@example.com", [found!]);
    expect(otherUserId).not.toBe(userId);

    // RP ID mismatch rejected before signature verification.
    const mismatch = await verifyAssertion(
      { rpName: "MailVault", rpID: "other.example.com", origin: "https://other.example.com" },
      { id: "cred-opaque-1", rawId: "cred-opaque-1", type: "public-key", response: {}, clientExtensionResults: {} } as any,
      "challenge-1",
      found!,
    );
    expect(mismatch.ok).toBe(false);
  });
});
