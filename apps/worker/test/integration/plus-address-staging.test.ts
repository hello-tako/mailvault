import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { createPrivateMailbox } from "../../src/db/private-mail";
import { getTestBindings, type TestBindings } from "./_mf";

// Local Miniflare only. This does not test Cloudflare's live routing-rule matcher.
const domain = "mailvault-staging.takolio.com";
let bindings: TestBindings;
let workspaceId: string;
let zoneId: string;
let domainId: string;
let env: Env;

beforeAll(async () => {
  bindings = await getTestBindings();
  const db = bindings.db;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const userId = crypto.randomUUID();
  workspaceId = crypto.randomUUID();
  zoneId = `test-zone-${id}`;
  domainId = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO users (id, email, password_hash, password_salt, created_at, updated_at)
     VALUES (?1, ?2, 'test-hash', 'test-salt', ?3, ?3)`,
  ).bind(userId, `local-test-${id}@example.test`, now).run();
  await db.prepare(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, 'Local plus test', ?3, ?4, ?4)`,
  ).bind(workspaceId, `test-${id}`, userId, now).run();
  await db.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES (?1, ?2, 'owner', ?3)`,
  ).bind(workspaceId, userId, now).run();
  const connectionId = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO byoc_connections (id, workspace_id, cf_account_id, last_verified_at, created_at, updated_at)
     VALUES (?1, ?2, 'local-test-account', ?3, ?3, ?3)`,
  ).bind(connectionId, workspaceId, now).run();
  await db.prepare(
    `INSERT INTO byoc_domains
       (id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status, mail_status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'active', 'READY', ?6, ?6)`,
  ).bind(crypto.randomUUID(), workspaceId, connectionId, zoneId, domain, now).run();
  await db.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status)
     VALUES (?1, ?2, ?3, 'active', 'full', 'READY')`,
  ).bind(domainId, zoneId, domain).run();
  env = {
    ...bindings.env,
    PRIVATE_MAIL_ENABLED: "true",
    PRIVATE_MAIL_CANARY_WORKSPACES: workspaceId,
  } as Env;
});

afterAll(async () => { await bindings?.dispose(); });

function syntheticEmail(to: string) {
  const content = `From: sender@example.test\r\nTo: ${to}\r\nSubject: staging plus fixture\r\nMessage-ID: <${crypto.randomUUID()}@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic local test only.\r\n`;
  const bytes = new TextEncoder().encode(content);
  let rejection: string | undefined;
  return {
    message: {
      from: "sender@example.test",
      to,
      rawSize: bytes.length,
      raw: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(bytes); controller.close(); },
      }),
      setReject(reason: string) { rejection = reason; },
    },
    getRejection: () => rejection,
  };
}

async function seedPlusMailbox(address: string, ageMs = 0) {
  const created = Date.now() - ageMs;
  const id = crypto.randomUUID();
  await bindings.db.prepare(
    `INSERT INTO private_mailboxes
       (id, workspace_id, domain_id, generation, address, idempotency_key_hash, created_at, expires_at, state)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'ACTIVE')`,
  ).bind(id, workspaceId, domainId, crypto.randomUUID(), address, crypto.randomUUID(),
    new Date(created).toISOString(), new Date(created + 600_000).toISOString()).run();
  return id;
}

describe("plus-addressing staging-format simulation", () => {
  it("current generator emits a random local-part, not a fixed-base plus address", async () => {
    const { mailbox } = await createPrivateMailbox(bindings.db, {
      workspaceId, zoneId, idempotencyKey: crypto.randomUUID(),
    });
    expect(mailbox.address.endsWith(`@${domain}`)).toBe(true);
    expect(mailbox.address.split("@")[0]).not.toContain("+");
  });

  it("accepts and queues an exact base+tag address seeded in local D1", async () => {
    const address = `staging-inbox+known-tag@${domain}`;
    const inboxId = await seedPlusMailbox(address);
    const incoming = syntheticEmail(address);
    bindings.queue.reset();
    await worker.email(incoming.message as never, env);
    expect(incoming.getRejection()).toBeUndefined();
    expect(bindings.queue.sent).toHaveLength(1);
    expect(bindings.queue.sent[0]).toMatchObject({ kind: "private-mail-v1", inboxId });
    const row = await bindings.db.prepare(
      "SELECT COUNT(*) AS n FROM private_mail_staging WHERE inbox_id = ?1",
    ).bind(inboxId).first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it("rejects an unregistered plus tag rather than mapping it to the seeded mailbox", async () => {
    const incoming = syntheticEmail(`staging-inbox+unknown-tag@${domain}`);
    bindings.queue.reset();
    await worker.email(incoming.message as never, env);
    expect(incoming.getRejection()).toBe("no mailbox for this address");
    expect(bindings.queue.sent).toHaveLength(0);
  });

  it("rejects an expired exact plus address", async () => {
    const address = `staging-inbox+expired-tag@${domain}`;
    await seedPlusMailbox(address, 610_000);
    const incoming = syntheticEmail(address);
    bindings.queue.reset();
    await worker.email(incoming.message as never, env);
    expect(incoming.getRejection()).toBe("temporary inbox unavailable");
    expect(bindings.queue.sent).toHaveLength(0);
  });
});
