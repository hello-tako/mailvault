import { beforeAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { getTestBindings, type TestBindings } from "./_mf";
import {
  cancelScheduledSend,
  listWaitingScheduled,
  scheduleSend,
  processScheduledSend,
} from "../../src/mail/scheduled";
import { listContacts, upsertContact, deleteContact } from "../../src/db/contacts";
import { ensureWorkspaceForActor } from "../../src/db/saas";
import {
  claimStagedAttachments,
  deleteStagedAttachment,
  extendStagedAttachmentsExpiry,
  getStagedAttachment,
  stageBinaryAttachment,
} from "../../src/db/staged-attachments";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let WORKSPACE_ID = "";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const j = async (r: Response): Promise<any> => r.json();
const H = { "x-mailvault": "1", "content-type": "application/json" };
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });

let aliasAddress = "";

async function seedSendingDomain() {
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();
  const domainId = crypto.randomUUID();
  const local = `sched-${domainId.slice(0, 8)}`;
  aliasAddress = `${local}@send.example`;
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'send.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, ?3, ?4, 'ACTIVE')`,
  )
    .bind(crypto.randomUUID(), domainId, local, aliasAddress)
    .run();
}

const sent: any[] = [];

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  WORKSPACE_ID = (await ensureWorkspaceForActor(DB, { email: "dev@localhost" })).id;
  // The same accepting stub the send suite uses: the wire is recorded, nothing leaves.
  (TEST_ENV as any).EMAIL = {
    send: async (message: unknown) => {
      sent.push(message);
      return { messageId: `<wire-${sent.length}@send.example>` };
    },
  };
  await seedSendingDomain();
});

describe("scheduled sends (B6)", () => {
  it("schedules over the API, lists the wait, and cancels before it fires", async () => {
    const res = await worker.fetch(
      req("/api/outbox/schedule", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          kind: "compose",
          delaySeconds: 3600,
          input: {
            fromAddress: aliasAddress,
            to: ["late@example.net"],
            subject: "the night before",
            text: "written now, sent later",
          },
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(res.status).toBe(201);
    const { id } = await j(res);

    const listed = await j(await worker.fetch(req("/api/scheduled", { headers: H }), TEST_ENV, CTX));
    expect(listed.items.some((i: any) => i.id === id && i.subject === "the night before")).toBe(true);

    const cancelled = await worker.fetch(req(`/api/scheduled/${id}/cancel`, { method: "POST", headers: H }), TEST_ENV, CTX);
    expect((await j(cancelled)).cancelled).toBe(true);

    // A cancelled row must never fire, whatever the queue says.
    expect(await processScheduledSend(TEST_ENV, id)).toBe("skipped");
    const row = await DB.prepare(`SELECT state FROM scheduled_sends WHERE id = ?1`).bind(id).first<any>();
    expect(row.state).toBe("CANCELLED");
  });

  it("fires a waiting send through the normal outbound path", async () => {
    const { id } = await scheduleSend(DB, {
      workspaceId: WORKSPACE_ID,
      kind: "compose",
      payload: {
        fromAddress: aliasAddress,
        to: ["on.time@example.net"],
        subject: "punctual",
        text: "right on schedule",
      },
      delaySeconds: 10,
    });
    const outcome = await processScheduledSend(TEST_ENV, id);
    expect(outcome).toBe("sent");
    const row = await DB.prepare(`SELECT state, message_id FROM scheduled_sends WHERE id = ?1`).bind(id).first<any>();
    expect(row.state).toBe("SENT");
    expect(row.message_id).toBeTruthy();
    const msg = await DB.prepare(`SELECT subject, direction FROM messages WHERE id = ?1`).bind(row.message_id).first<any>();
    expect(msg.subject).toBe("punctual");
    expect(msg.direction).toBe("OUT");
  });

  it("clamps an unreasonable delay into the day the queue can honour", async () => {
    const { sendAt } = await scheduleSend(DB, {
      workspaceId: WORKSPACE_ID,
      kind: "compose",
      payload: { fromAddress: aliasAddress, to: ["y@example.net"], subject: "s", text: "t" },
      delaySeconds: 9_999_999,
    });
    expect(new Date(sendAt).getTime() - Date.now()).toBeLessThanOrEqual(86_400_000 + 5_000);
    // cleanup
    const waiting = await listWaitingScheduled(DB, WORKSPACE_ID);
    for (const w of waiting) await cancelScheduledSend(DB, w.id, WORKSPACE_ID);
  });

  it("does not expose or cancel another workspace's scheduled sends", async () => {
    const other = await ensureWorkspaceForActor(DB, { email: "other-scheduler@localhost" });
    const { id } = await scheduleSend(DB, {
      workspaceId: WORKSPACE_ID,
      kind: "compose",
      payload: { fromAddress: aliasAddress, to: ["private@example.net"], subject: "private", text: "scope" },
      delaySeconds: 3600,
    });

    expect(await listWaitingScheduled(DB, other.id)).toEqual([]);
    expect(await cancelScheduledSend(DB, id, other.id)).toBe(false);
    expect(await cancelScheduledSend(DB, id, WORKSPACE_ID)).toBe(true);
  });

  it("keeps staged attachment read, claim, extend, delete and scheduling inside its workspace", async () => {
    const other = await ensureWorkspaceForActor(DB, { email: "other-staging@localhost" });
    const staged = await stageBinaryAttachment(DB, bindings.bucket, {
      workspaceId: WORKSPACE_ID,
      filename: "note.txt",
      contentType: "text/plain",
      body: new Response("staged bytes").body as ReadableStream<Uint8Array>,
    });
    const row = await DB.prepare(`SELECT r2_key, expires_at FROM staged_attachments WHERE id = ?1`)
      .bind(staged.id)
      .first<{ r2_key: string; expires_at: string }>();

    expect(await getStagedAttachment(DB, staged.id, WORKSPACE_ID)).not.toBeNull();
    expect(await getStagedAttachment(DB, staged.id, other.id)).toBeNull();
    await claimStagedAttachments(DB, [staged.id], "other-message", other.id);
    expect(
      await DB.prepare(`SELECT claimed_message_id FROM staged_attachments WHERE id = ?1`)
        .bind(staged.id)
        .first<{ claimed_message_id: string | null }>(),
    ).toEqual({ claimed_message_id: null });
    await expect(
      extendStagedAttachmentsExpiry(DB, [staged.id], other.id, new Date(Date.now() + 7 * 86_400_000).toISOString()),
    ).rejects.toThrow(/unavailable in this workspace/i);
    await expect(
      scheduleSend(
        DB,
        {
          workspaceId: other.id,
          kind: "compose",
          delaySeconds: 3600,
          payload: { fromAddress: aliasAddress, to: ["other@example.net"], subject: "wrong scope", text: "no", stagedAttachmentIds: [staged.id] },
        },
        bindings.bucket,
      ),
    ).rejects.toThrow(/unavailable in this workspace/i);

    const scheduled = await scheduleSend(
      DB,
      {
        workspaceId: WORKSPACE_ID,
        kind: "compose",
        delaySeconds: 3600,
        payload: { fromAddress: aliasAddress, to: ["owner@example.net"], subject: "right scope", text: "yes", stagedAttachmentIds: [staged.id] },
      },
      bindings.bucket,
    );
    expect(await listWaitingScheduled(DB, other.id)).not.toContainEqual(expect.objectContaining({ id: scheduled.id }));
    expect(await cancelScheduledSend(DB, scheduled.id, other.id, bindings.bucket)).toBe(false);
    expect(await deleteStagedAttachment(DB, bindings.bucket, staged.id, other.id)).toBe(false);
    expect(await bindings.bucket.head(row!.r2_key)).not.toBeNull();
    expect(Date.parse(row!.expires_at)).toBeLessThan(
      Date.parse((await DB.prepare(`SELECT expires_at FROM staged_attachments WHERE id = ?1`).bind(staged.id).first<{ expires_at: string }>())!.expires_at),
    );

    expect(await cancelScheduledSend(DB, scheduled.id, WORKSPACE_ID, bindings.bucket)).toBe(true);
    expect(await deleteStagedAttachment(DB, bindings.bucket, staged.id, WORKSPACE_ID)).toBe(true);
  });
});

describe("contacts (B10)", () => {
  it("upserts by address, lists, and deletes", async () => {
    const first = await upsertContact(DB, { address: "Bank@Example.COM ", name: "Ngân hàng" });
    expect(first.address).toBe("bank@example.com");
    const again = await upsertContact(DB, { address: "bank@example.com", name: "Bank" });
    expect(again.id).toBe(first.id);
    expect(again.name).toBe("Bank");

    const list = await listContacts(DB, "bank");
    expect(list).toHaveLength(1);

    expect(await deleteContact(DB, first.id)).toBe(true);
    expect(await listContacts(DB, "bank")).toHaveLength(0);
  });

  it("offers contacts ahead of correspondence history in the composer", async () => {
    await upsertContact(DB, { address: "vip@example.org", name: "VIP Desk" });
    const res = await worker.fetch(req("/api/recipients?q=vip", { headers: H }), TEST_ENV, CTX);
    const { items } = await j(res);
    expect(items[0]?.address).toBe("vip@example.org");
    expect(items[0]?.contact).toBe(true);
    await upsertContact(DB, { address: "cleanup@example.org" });
    // leave rows; harmless in dev state
  });
});
