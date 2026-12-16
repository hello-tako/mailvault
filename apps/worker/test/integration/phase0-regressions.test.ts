import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { AuthVerdict } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import {
  indexMessage,
  insertAttachments,
  insertMessage,
  listMessages,
  setFlag,
} from "../../src/db/messages";
import { requestMessageDeletion } from "../../src/db/deletions";
import { backfillFtsBodies } from "../../src/mail/fts-backfill";
import { processScheduledSend } from "../../src/mail/scheduled";
import { putAttachment, putParsed, putRaw } from "../../src/storage/r2";
import { newId, nowIso } from "../../src/lib/util";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;
let domainId = "";
let aliasId = "";
let aliasAddress = "";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });
}

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
  (TEST_ENV as unknown as { EMAIL: { send: (msg: unknown) => Promise<{ messageId: string }> } }).EMAIL = {
    send: async () => ({ messageId: `<wire-${newId()}@demo.example>` }),
  };
});

afterAll(async () => {
  await bindings.dispose();
});

beforeEach(async () => {
  await DB.prepare(`DELETE FROM scheduled_sends`).run();
  await DB.prepare(`DELETE FROM portal_grants`).run();
  await DB.prepare(`DELETE FROM deletion_jobs`).run();
  await DB.prepare(`DELETE FROM attachments`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  domainId = newId();
  aliasId = newId();
  aliasAddress = `team-${domainId.slice(0, 8)}@demo.example`;
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'demo.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, ?3, ?4, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress.split("@")[0], aliasAddress)
    .run();
});

describe("Phase 0 integration regressions", () => {
  it("blocks Stored XSS on ?inline=1 for SVG attachments while allowing raster PNG with sandbox CSP", async () => {
    const svgKey = `att/${newId()}/xss.svg`;
    const pngKey = `att/${newId()}/safe.png`;
    await putAttachment(BUCKET, svgKey, new TextEncoder().encode("<svg onload='alert(1)'/>"), "image/svg+xml");
    await putAttachment(BUCKET, pngKey, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png");

    const msgId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `pm-${newId()}`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "sender@example.net",
      envelopeTo: aliasAddress,
      headerFrom: "Sender <sender@example.net>",
      headerTo: aliasAddress,
      subject: "Attachment test",
      preview: "Files",
      receivedAt: nowIso(),
      rawSize: 512,
      rawR2Key: `raw/${newId()}`,
      parsedR2Key: null,
      hasAttachments: true,
      attachmentCount: 2,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
    });
    if (!msgId) throw new Error("failed to insert message");
    await insertAttachments(DB, msgId, [
      {
        filename: "xss.svg",
        safeFilename: "xss.svg",
        contentType: "image/svg+xml",
        size: 24,
        r2Key: svgKey,
        contentId: null,
      },
      {
        filename: "safe.png",
        safeFilename: "safe.png",
        contentType: "image/png",
        size: 4,
        r2Key: pngKey,
        contentId: null,
      },
    ]);

    const detailRes = await worker.fetch(req(`/api/messages/${msgId}`), TEST_ENV, CTX);
    const detail = (await detailRes.json()) as {
      attachments: Array<{ id: string; filename: string }>;
    };
    const svgAtt = detail.attachments.find((a) => a.filename === "xss.svg")!;
    const pngAtt = detail.attachments.find((a) => a.filename === "safe.png")!;

    const svgInline = await worker.fetch(
      req(`/api/messages/${msgId}/attachments/${svgAtt.id}?inline=1`),
      TEST_ENV,
      CTX,
    );
    expect(svgInline.status).toBe(200);
    expect(svgInline.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(svgInline.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgInline.headers.get("content-security-policy")).toContain("sandbox");

    const pngInline = await worker.fetch(
      req(`/api/messages/${msgId}/attachments/${pngAtt.id}?inline=1`),
      TEST_ENV,
      CTX,
    );
    expect(pngInline.status).toBe(200);
    expect(pngInline.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(pngInline.headers.get("content-type")).toBe("image/png");
    expect(pngInline.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("allows maxViews=1 portal links to load their OTP via VIEW_TICKET and hides deleted messages", async () => {
    const msgId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `pm-${newId()}`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "auth@service.example",
      envelopeTo: aliasAddress,
      headerFrom: "Service <auth@service.example>",
      headerTo: aliasAddress,
      subject: "Your OTP",
      preview: "Code 774411",
      receivedAt: nowIso(),
      rawSize: 256,
      rawR2Key: `raw/${newId()}`,
      parsedR2Key: null,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [{ value: "774411", kind: "numeric", length: 6, confidence: 0.95, context: "otp" }],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
    });
    if (!msgId) throw new Error("failed to insert message");

    const mintRes = await worker.fetch(
      req(`/api/aliases/${aliasId}/portal-links`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ ttlMinutes: 15, maxViews: 1 }),
      }),
      TEST_ENV,
      CTX,
    );
    const { token } = (await mintRes.json()) as { token: string };

    // 1. Browser loads the HTML shell, consuming the single view and receiving VIEW_TICKET.
    const pageRes = await worker.fetch(req(`/c/${token}`), TEST_ENV, CTX);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    const viewTicket = /VIEW_TICKET\s*=\s*"([^"]+)"/.exec(html)?.[1] ?? "";
    expect(viewTicket.length).toBeGreaterThan(10);

    // 2. Browser script polls /code with x-portal-view and succeeds despite views === maxViews.
    const codeRes = await worker.fetch(
      req(`/c/${token}/code`, { headers: { "x-portal-view": viewTicket } }),
      TEST_ENV,
      CTX,
    );
    expect(codeRes.status).toBe(200);
    const payload = (await codeRes.json()) as { state: string; code?: string };
    expect(payload).toMatchObject({ state: "code", code: "774411" });

    // 3. Soft-deleting the message immediately suppresses its OTP from the portal.
    await requestMessageDeletion(DB, msgId);
    const afterDeleteRes = await worker.fetch(
      req(`/c/${token}/code`, { headers: { "x-portal-view": viewTicket } }),
      TEST_ENV,
      CTX,
    );
    const afterDelete = (await afterDeleteRes.json()) as { state: string };
    expect(afterDelete.state).toBe("waiting");
  });

  it("supports Vietnamese FTS5 queries, >100 bulk IDs in setFlag, and empty-body FTS backfill termination", async () => {
    const parsedKey = `parsed/${newId()}.json`;
    await putParsed(BUCKET, parsedKey, { text: null, html: "" });

    const vnId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `pm-${newId()}`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "shop@vn.example",
      envelopeTo: aliasAddress,
      headerFrom: "Cửa hàng <shop@vn.example>",
      headerTo: aliasAddress,
      subject: "Xác nhận đơn hàng #2026",
      preview: "Cảm ơn quý khách",
      receivedAt: nowIso(),
      rawSize: 400,
      rawR2Key: `raw/${newId()}`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
    });
    if (!vnId) throw new Error("failed to insert Vietnamese message");
    await indexMessage(DB, vnId, {
      subject: "Xác nhận đơn hàng #2026",
      preview: "Cảm ơn quý khách",
      sender: "Cửa hàng <shop@vn.example>",
      body: "Chi tiết đơn hàng giao tại Hà Nội",
    });

    const vnHits = await listMessages(DB, {
      filter: "all",
      archived: "active",
      q: "đơn hàng",
      limit: 20,
      offset: 0,
    });
    expect(vnHits.items.map((m) => m.id)).toContain(vnId);

    const subjHits = await listMessages(DB, {
      filter: "all",
      archived: "active",
      q: "subject:đơn Hà Nội",
      limit: 20,
      offset: 0,
    });
    expect(subjHits.items.map((m) => m.id)).toContain(vnId);

    // Simulate pre-0022 empty body row and verify backfillFtsBodies terminates cleanly.
    await DB.prepare(`UPDATE messages_fts SET body = '' WHERE message_id = ?1`).bind(vnId).run();
    const firstBackfill = await backfillFtsBodies(DB, BUCKET, 50);
    expect(firstBackfill.processed).toBe(1);
    expect(firstBackfill.remaining).toBe(0);

    // Bulk flag update exceeding D1's 100-bind-parameter ceiling (110 IDs).
    const bulkIds: string[] = [vnId];
    for (let i = 0; i < 109; i += 1) {
      const id = await insertMessage(DB, {
        domainId,
        aliasId,
        providerMessageId: `pm-bulk-${i}-${newId()}`,
        dedupeKey: `dk-bulk-${i}-${newId()}`,
        envelopeFrom: "bulk@example.net",
        envelopeTo: aliasAddress,
        headerFrom: "Bulk <bulk@example.net>",
        headerTo: aliasAddress,
        subject: `Bulk ${i}`,
        preview: "item",
        receivedAt: nowIso(),
        rawSize: 100,
        rawR2Key: `raw/${newId()}`,
        parsedR2Key: null,
        hasAttachments: false,
        attachmentCount: 0,
        codes: [],
        links: [],
        authVerdict: AuthVerdict.Trusted,
        auth: null,
      });
      if (!id) throw new Error("failed to insert bulk message");
      bulkIds.push(id);
    }
    const changed = await setFlag(DB, bulkIds, "starred", 1);
    expect(changed).toBe(110);
  });

  it("schedules and dispatches both reply and forward messages", async () => {
    const rawKey = `raw/${newId()}.eml`;
    const parsedKey = `parsed/${newId()}.json`;
    await putRaw(
      BUCKET,
      rawKey,
      new TextEncoder().encode(
        "From: Client <client@example.org>\r\nTo: " +
          aliasAddress +
          "\r\nSubject: Proposal\r\nMessage-ID: <prop-1@example.org>\r\n\r\nHello team!\r\n",
      ),
    );
    await putParsed(BUCKET, parsedKey, { text: "Hello team!", html: null });

    const parentId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: "<prop-1@example.org>",
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "client@example.org",
      envelopeTo: aliasAddress,
      headerFrom: "Client <client@example.org>",
      headerTo: aliasAddress,
      subject: "Proposal",
      preview: "Hello team!",
      receivedAt: nowIso(),
      rawSize: 200,
      rawR2Key: rawKey,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
    });
    if (!parentId) throw new Error("failed to insert parent message");

    const replySched = await worker.fetch(
      req("/api/outbox/schedule", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          kind: "reply",
          delaySeconds: 30,
          input: { replyToMessageId: parentId, text: "Scheduled reply body" },
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(replySched.status).toBe(201);
    const { id: replySchedId } = (await replySched.json()) as { id: string };
    expect(await processScheduledSend(TEST_ENV, replySchedId)).toBe("sent");

    const fwdSched = await worker.fetch(
      req("/api/outbox/schedule", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          kind: "forward",
          delaySeconds: 30,
          input: {
            forwardOfMessageId: parentId,
            fromAddress: aliasAddress,
            to: ["colleague@example.org"],
            intro: "FYI scheduled forward",
            attachOriginal: true,
          },
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(fwdSched.status).toBe(201);
    const { id: fwdSchedId } = (await fwdSched.json()) as { id: string };
    expect(await processScheduledSend(TEST_ENV, fwdSchedId)).toBe("sent");
  });
});
