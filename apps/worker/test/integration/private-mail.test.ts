import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { createPrivateMailbox, getPrivateMessage, listPrivateMessages, requestPrivateMailRevoke, sweepPrivateMail } from "../../src/db/private-mail";
import { stagePrivateEmail, type PrivateMailJob } from "../../src/mail/private-mail";
import { getTestBindings, type TestBindings } from "./_mf";

let b: TestBindings;

interface OwnerFixture {
  userId: string;
  workspaceId: string;
  zoneId: string;
  domainId: string;
}

async function seedOwner(): Promise<OwnerFixture> {
  const suffix = crypto.randomUUID();
  const fixture = {
    userId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    zoneId: `zone-${suffix}`,
    domainId: crypto.randomUUID(),
  };
  const now = new Date().toISOString();
  await b.db.prepare(
    `INSERT INTO users (id, email, password_hash, password_salt, created_at, updated_at)
     VALUES (?1, ?2, 'test-hash', 'test-salt', ?3, ?3)`,
  ).bind(fixture.userId, `owner-${suffix}@example.test`, now).run();
  await b.db.prepare(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, 'Private mail test', ?3, ?4, ?4)`,
  ).bind(fixture.workspaceId, `ws-${suffix}`, fixture.userId, now).run();
  await b.db.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES (?1, ?2, 'owner', ?3)`,
  ).bind(fixture.workspaceId, fixture.userId, now).run();
  await b.db.prepare(
    `INSERT INTO byoc_connections (id, workspace_id, cf_account_id, last_verified_at, created_at, updated_at)
     VALUES (?1, ?2, 'test-account', ?3, ?3, ?3)`,
  ).bind(crypto.randomUUID(), fixture.workspaceId, now).run();
  await b.db.prepare(
    `INSERT INTO byoc_domains
       (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, created_at, updated_at)
     VALUES (?1, ?2, (SELECT id FROM byoc_connections WHERE workspace_id = ?2), ?3, ?4, 'active', 'READY', ?5, ?5)`,
  ).bind(crypto.randomUUID(), fixture.workspaceId, fixture.zoneId, `mail-${suffix}.example.test`, now).run();
  await b.db.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status)
     VALUES (?1, ?2, ?3, 'active', 'full', 'READY')`,
  ).bind(fixture.domainId, fixture.zoneId, `mail-${suffix}.example.test`).run();
  return fixture;
}

async function mailbox(fixture: OwnerFixture, idempotencyKey = crypto.randomUUID(), nowMs?: number) {
  return createPrivateMailbox(b.db, {
    workspaceId: fixture.workspaceId,
    zoneId: fixture.zoneId,
    idempotencyKey,
    nowMs,
  });
}

function enabledEnv(workspaceId: string): Env {
  return {
    ...b.env,
    PRIVATE_MAIL_ENABLED: "true",
    PRIVATE_MAIL_CANARY_WORKSPACES: workspaceId,
    PRIVATE_MAIL_INBOUND_PER_10MIN: "20",
  } as Env;
}

function email(to: string, content = "One-time code: 123456", attachment = false) {
  const raw = attachment
    ? `From: sender@example.net\r\nTo: ${to}\r\nSubject: fixture\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=fixture-boundary\r\n\r\n--fixture-boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${content}\r\n--fixture-boundary\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="payload.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQID\r\n--fixture-boundary--\r\n`
    : `From: sender@example.net\r\nTo: ${to}\r\nSubject: fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${content}\r\n`;
  const bytes = new TextEncoder().encode(raw);
  let rejectReason: string | undefined;
  return {
    message: {
      from: "sender@example.net",
      to,
      rawSize: bytes.byteLength,
      raw: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      setReject(reason: string) {
        rejectReason = reason;
      },
    },
    rejection: () => rejectReason,
  };
}

function failRateLimitStore(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          if (sql.includes("INSERT INTO rate_limit_buckets")) throw new Error("injected quota-store outage");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

beforeAll(async () => {
  b = await getTestBindings();
});
afterAll(async () => {
  await b.dispose();
});

describe("private authenticated mail MVP", () => {
  it("creates an owner-domain inbox with a fixed 600-second TTL and idempotent address reservation", async () => {
    const fixture = await seedOwner();
    const key = crypto.randomUUID();
    const created = await mailbox(fixture, key);
    const replay = await mailbox(fixture, key);
    expect(Date.parse(created.mailbox.expires_at) - Date.parse(created.mailbox.created_at)).toBe(600_000);
    expect(created.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(replay.mailbox.address).toBe(created.mailbox.address);

    const another = await mailbox(fixture);
    expect(another.mailbox.address).not.toBe(created.mailbox.address);
    await expect(
      b.db.prepare(`INSERT INTO aliases (id, domain_id, local_part, address) VALUES (?1, ?2, 'reserved', ?3)`)
        .bind(crypto.randomUUID(), fixture.domainId, created.mailbox.address).run(),
    ).rejects.toThrow(/PRIVATE_MAIL_ADDRESS_RESERVED/);

    const badCreatedAt = new Date().toISOString();
    const badExpiresAt = new Date(Date.now() + 601_000).toISOString();
    await expect(
      b.db.prepare(
        `INSERT INTO private_mailboxes
           (id, workspace_id, domain_id, generation, address, idempotency_key_hash, created_at, expires_at, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'ACTIVE')`,
      ).bind(
        crypto.randomUUID(), fixture.workspaceId, fixture.domainId, crypto.randomUUID(),
        `invalid-${crypto.randomUUID()}@mail.test`, crypto.randomUUID(), badCreatedAt, badExpiresAt,
      ).run(),
    ).rejects.toThrow(/PRIVATE_MAIL_TTL_MUST_BE_600_SECONDS/);
  });

  it("rejects expired mail at ingress and applies the feature/canary gate before parsing", async () => {
    const fixture = await seedOwner();
    const expired = await mailbox(fixture, crypto.randomUUID(), Date.now() - 610_000);
    const expiredMail = email(expired.mailbox.address);
    const expiredResult = await stagePrivateEmail(expiredMail.message, enabledEnv(fixture.workspaceId), b.db);
    expect(expiredResult).toMatchObject({ status: "rejected", reason: "expired" });
    expect(expiredMail.rejection()).toBe("temporary inbox unavailable");

    const active = await mailbox(fixture);
    const disabledMail = email(active.mailbox.address);
    const disabledResult = await stagePrivateEmail(
      disabledMail.message,
      { ...enabledEnv(fixture.workspaceId), PRIVATE_MAIL_ENABLED: "false" },
      b.db,
    );
    expect(disabledResult).toMatchObject({ status: "rejected", reason: "feature_disabled" });
  });

  it("rejects attachment-bearing mail without persisting a staging row", async () => {
    const fixture = await seedOwner();
    const created = await mailbox(fixture);
    const incoming = email(created.mailbox.address, "text body", true);
    const result = await stagePrivateEmail(incoming.message, enabledEnv(fixture.workspaceId), b.db);
    expect(result).toMatchObject({ status: "rejected", reason: "attachment_rejected" });
    const rows = await b.db.prepare(`SELECT COUNT(*) AS count FROM private_mail_staging WHERE inbox_id = ?1`)
      .bind(created.mailbox.id).first<{ count: number }>();
    expect(rows?.count).toBe(0);
  });

  it("fails closed when the inbound quota store is unavailable", async () => {
    const fixture = await seedOwner();
    const created = await mailbox(fixture);
    const incoming = email(created.mailbox.address);
    const result = await stagePrivateEmail(incoming.message, enabledEnv(fixture.workspaceId), failRateLimitStore(b.db));
    expect(result).toMatchObject({ status: "rejected", reason: "rate_limited" });
    expect(incoming.rejection()).toBe("temporary inbox unavailable");
    const rows = await b.db.prepare(`SELECT COUNT(*) AS count FROM private_mail_staging WHERE inbox_id = ?1`)
      .bind(created.mailbox.id).first<{ count: number }>();
    expect(rows?.count).toBe(0);
  });

  it("commits through the isolated private queue branch without normal message writes or notifications", async () => {
    const fixture = await seedOwner();
    const created = await mailbox(fixture);
    const incoming = email(created.mailbox.address);
    const staged = await stagePrivateEmail(incoming.message, enabledEnv(fixture.workspaceId), b.db);
    expect(staged?.status).toBe("staged");
    if (!staged || staged.status !== "staged") throw new Error("expected private-mail staging");

    const ack = vi.fn();
    const retry = vi.fn();
    const waitUntil = vi.fn();
    const before = await b.db.prepare(`SELECT COUNT(*) AS count FROM messages`).first<{ count: number }>();
    const queueMessage = {
      body: staged.job satisfies PrivateMailJob,
      attempts: 1,
      ack,
      retry,
    };
    const stagingEnv = enabledEnv(fixture.workspaceId);
    stagingEnv.MAIL_INGEST_QUEUE_NAME = "mail-vault-staging-ingest";
    await worker.queue(
      { queue: "mail-vault-staging-ingest", messages: [queueMessage] } as never,
      stagingEnv,
      { waitUntil } as never,
    );
    const after = await b.db.prepare(`SELECT COUNT(*) AS count FROM messages`).first<{ count: number }>();
    const visible = await listPrivateMessages(b.db, fixture.workspaceId, created.mailbox.id, 10);
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(after?.count).toBe(before?.count);
    expect(visible).toHaveLength(1);
    expect(visible[0]?.body_text).toContain("123456");

    const foreign = await listPrivateMessages(b.db, `other-${crypto.randomUUID()}`, created.mailbox.id, 10);
    const message = visible[0]!;
    expect(foreign).toEqual([]);
    expect(await getPrivateMessage(b.db, `other-${crypto.randomUUID()}`, created.mailbox.id, message.id)).toBeNull();
  });

  it("rejects a queued commit after expiry, makes all content reads empty, and records a completed purge receipt", async () => {
    const fixture = await seedOwner();
    const created = await mailbox(fixture, crypto.randomUUID(), Date.now() - 597_000);
    const incoming = email(created.mailbox.address);
    const staged = await stagePrivateEmail(incoming.message, enabledEnv(fixture.workspaceId), b.db);
    expect(staged?.status).toBe("staged");
    if (!staged || staged.status !== "staged") throw new Error("expected private-mail staging");

    await new Promise((resolve) => setTimeout(resolve, 3_100));
    const ack = vi.fn();
    await worker.queue(
      { queue: "mail-ingest", messages: [{ body: staged.job, attempts: 1, ack, retry: vi.fn() }] } as never,
      enabledEnv(fixture.workspaceId),
      { waitUntil: vi.fn() } as never,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(await listPrivateMessages(b.db, fixture.workspaceId, created.mailbox.id, 10)).toEqual([]);
    expect(await getPrivateMessage(b.db, fixture.workspaceId, created.mailbox.id, staged.job.stagingId)).toBeNull();

    const sweep = await sweepPrivateMail(b.db, Date.now(), 100);
    const receipt = await b.db.prepare(
      `SELECT state, reason, content_rows_removed, completed_at FROM private_mail_purge_jobs WHERE inbox_id = ?1`,
    ).bind(created.mailbox.id).first<{ state: string; reason: string; content_rows_removed: number; completed_at: string | null }>();
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    expect(receipt).toMatchObject({ state: "DONE", reason: "EXPIRED", completed_at: expect.any(String) });
    expect(receipt?.content_rows_removed).toBeGreaterThanOrEqual(1);
    const contents = await b.db.prepare(
      `SELECT (SELECT COUNT(*) FROM private_mail_staging WHERE inbox_id = ?1) AS staged,
              (SELECT COUNT(*) FROM private_mail_messages WHERE inbox_id = ?1) AS messages`,
    ).bind(created.mailbox.id).first<{ staged: number; messages: number }>();
    expect(contents).toEqual({ staged: 0, messages: 0 });
  });

  it("revokes immediately, queues purge, and prevents terminal-state resurrection", async () => {
    const fixture = await seedOwner();
    const created = await mailbox(fixture);
    const incoming = email(created.mailbox.address);
    const staged = await stagePrivateEmail(incoming.message, enabledEnv(fixture.workspaceId), b.db);
    if (!staged || staged.status !== "staged") throw new Error("expected private-mail staging");
    await worker.queue(
      { queue: "mail-ingest", messages: [{ body: staged.job, attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as never,
      enabledEnv(fixture.workspaceId),
      { waitUntil: vi.fn() } as never,
    );

    const revoked = await requestPrivateMailRevoke(b.db, fixture.workspaceId, created.mailbox.id);
    expect(revoked).toMatchObject({ found: true, state: "REVOKED", purgeState: "PENDING" });
    expect(await listPrivateMessages(b.db, fixture.workspaceId, created.mailbox.id, 10)).toEqual([]);
    await sweepPrivateMail(b.db);
    const receipt = await b.db.prepare(
      `SELECT state, reason, content_rows_removed FROM private_mail_purge_jobs WHERE inbox_id = ?1`,
    ).bind(created.mailbox.id).first<{ state: string; reason: string; content_rows_removed: number }>();
    expect(receipt).toMatchObject({ state: "DONE", reason: "REVOKED", content_rows_removed: 2 });
    await expect(
      b.db.prepare(`UPDATE private_mailboxes SET state = 'ACTIVE' WHERE id = ?1`).bind(created.mailbox.id).run(),
    ).rejects.toThrow(/PRIVATE_MAILBOX_INVALID_STATE_TRANSITION/);
  });
});
