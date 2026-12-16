import { beforeAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const j = async (r: Response): Promise<any> => r.json();
const H = { "x-mailvault": "1", "content-type": "application/json" };
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });

let domainId = "";
let aliasId = "";
let aliasAddress = "";
const sentWire: any[] = [];

function buildMimeWithIcs(opts: {
  from: string;
  to: string;
  subject: string;
  ics: string;
}): Uint8Array {
  const boundary = "mv-ics-boundary-001";
  const lines = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@calendar.example>`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: text/plain; charset="utf-8"`,
    "",
    "You are invited to a product sync meeting.",
    `--${boundary}`,
    `Content-Type: text/calendar; method=REQUEST; charset="utf-8"; name="invite.ics"`,
    `Content-Disposition: attachment; filename="invite.ics"`,
    "",
    opts.ics,
    `--${boundary}--`,
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  BUCKET = bindings.bucket;

  (TEST_ENV as unknown as { EMAIL: unknown }).EMAIL = {
    send: async (msg: unknown) => {
      sentWire.push(msg);
      return { messageId: `<p4-sent-${sentWire.length}@phase4.example>` };
    },
  };

  await DB.prepare(`DELETE FROM calendar_rsvps`).run();
  await DB.prepare(`DELETE FROM mail_templates`).run();
  await DB.prepare(`DELETE FROM contacts`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  domainId = crypto.randomUUID();
  aliasId = crypto.randomUUID();
  aliasAddress = "exec@phase4.example";
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'phase4.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status)
     VALUES (?1, ?2, 'exec', ?3, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress)
    .run();
});

describe("Phase 4: Super-Webmail (Alias HTML Signatures, Canned Templates, VIP Contacts Hub, Calendar RSVP iMIP)", () => {
  it("stores and sanitizes per-alias HTML signatures while stripping unsafe scripts", async () => {
    const patchRes = await worker.fetch(
      req(`/api/aliases/${aliasId}`, {
        method: "PATCH",
        headers: H,
        body: JSON.stringify({
          signatureHtml: `<p>Best,<br><b>Founder</b></p><script>alert(1)</script>`,
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(patchRes.status).toBe(200);
    const updated = await j(patchRes);
    expect(updated.signatureHtml).toContain("<b>Founder</b>");
    expect(updated.signatureHtml).not.toContain("<script");

    const detail = await j(await worker.fetch(req(`/api/aliases/${aliasId}`, { headers: H }), TEST_ENV, CTX));
    expect(detail.alias.signatureHtml).toContain("Founder");
  });

  it("supports CRUD on quick canned templates with server-side HTML sanitization", async () => {
    const createdRes = await worker.fetch(
      req("/api/templates", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          name: "Partnership Intro",
          subject: "Exploring a partnership",
          bodyText: "Hi there, thanks for reaching out!",
          bodyHtml: `<p>Hi there, <strong>thanks</strong>!<img src="javascript:evil()"></p>`,
          shortcut: "intro",
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(createdRes.status).toBe(201);
    const created = await j(createdRes);
    expect(created.bodyHtml).toContain("<strong>thanks</strong>");
    expect(created.bodyHtml).not.toContain("javascript:");

    const listRes = await j(await worker.fetch(req("/api/templates", { headers: H }), TEST_ENV, CTX));
    expect(listRes.items.some((t: any) => t.id === created.id && t.shortcut === "intro")).toBe(true);

    const patchRes = await worker.fetch(
      req(`/api/templates/${created.id}`, {
        method: "PATCH",
        headers: H,
        body: JSON.stringify({ name: "VIP Partnership Intro" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(patchRes.status).toBe(200);
    expect((await j(patchRes)).name).toBe("VIP Partnership Intro");

    const delRes = await worker.fetch(
      req(`/api/templates/${created.id}`, { method: "DELETE", headers: H }),
      TEST_ENV,
      CTX,
    );
    expect(delRes.status).toBe(200);
    expect((await j(delRes)).removed).toBe(true);
  });

  it("manages VIP contacts hub with filtering, metadata updates, and VIP-first recipient prioritization", async () => {
    const cNormal = await j(
      await worker.fetch(
        req("/api/contacts", {
          method: "POST",
          headers: H,
          body: JSON.stringify({
            address: "aaa-regular@client.example",
            name: "Regular Contact",
            org: "Regular LLC",
            isVip: false,
          }),
        }),
        TEST_ENV,
        CTX,
      ),
    );
    const cVip = await j(
      await worker.fetch(
        req("/api/contacts", {
          method: "POST",
          headers: H,
          body: JSON.stringify({
            address: "zzz-ceo@enterprise.example",
            name: "CEO VIP",
            org: "Enterprise Corp",
            phone: "+84-900-123-456",
            isVip: true,
          }),
        }),
        TEST_ENV,
        CTX,
      ),
    );

    expect(cVip.isVip).toBe(true);
    expect(cVip.org).toBe("Enterprise Corp");

    // VIP sorts ahead of regular contacts despite alphabetical address ordering
    const allContacts = await j(await worker.fetch(req("/api/contacts", { headers: H }), TEST_ENV, CTX));
    expect(allContacts.items[0].id).toBe(cVip.id);

    // `?vip=1` returns strictly VIP contacts
    const vipOnly = await j(await worker.fetch(req("/api/contacts?vip=1", { headers: H }), TEST_ENV, CTX));
    expect(vipOnly.items).toHaveLength(1);
    expect(vipOnly.items[0].address).toBe("zzz-ceo@enterprise.example");

    // PATCH toggles VIP status & updates phone/note
    const patched = await j(
      await worker.fetch(
        req(`/api/contacts/${cNormal.id}`, {
          method: "PATCH",
          headers: H,
          body: JSON.stringify({ isVip: true, note: "Promoted to key partner" }),
        }),
        TEST_ENV,
        CTX,
      ),
    );
    expect(patched.isVip).toBe(true);
    expect(patched.note).toBe("Promoted to key partner");
  });

  it("parses .ics invites with organizer/UID and dispatches real RFC 6047 iMIP RSVP replies", async () => {
    const icsInvite = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:evt-supermail-2026@calendar.example",
      "DTSTART:20261220T090000Z",
      "DTEND:20261220T100000Z",
      "SUMMARY:Board Architecture Sync",
      "LOCATION:Tokyo HQ / Zoom",
      "ORGANIZER:mailto:organizer@calendar.example",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const bytes = buildMimeWithIcs({
      from: "organizer@calendar.example",
      to: aliasAddress,
      subject: "Invitation: Board Architecture Sync",
      ics: icsInvite,
    });
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(bytes);
        ctrl.close();
      },
    });

    const ingested = await ingestEmail(
      {
        from: "organizer@calendar.example",
        to: aliasAddress,
        headers: new Headers(),
        raw: stream,
        rawSize: bytes.byteLength,
        setReject: () => {},
      },
      TEST_ENV,
      DB,
      BUCKET,
      { resolveTxt: async () => [] },
    );
    expect(ingested.status).toBe("stored");
    if (ingested.status !== "stored") throw new Error("expected stored");

    const detailBefore = await j(
      await worker.fetch(req(`/api/messages/${ingested.messageId}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(detailBefore.calendar).toBeTruthy();
    expect(detailBefore.calendar.uid).toBe("evt-supermail-2026@calendar.example");
    expect(detailBefore.calendar.organizer).toBe("organizer@calendar.example");
    expect(detailBefore.calendar.summary).toBe("Board Architecture Sync");

    // Submit RSVP: ACCEPTED -> sends RFC 6047 METHOD:REPLY .ics attachment to organizer!
    const rsvpRes = await worker.fetch(
      req(`/api/messages/${ingested.messageId}/rsvp`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ status: "ACCEPTED", note: "Looking forward to joining." }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(rsvpRes.status).toBe(200);
    const rsvpBody = await j(rsvpRes);
    expect(rsvpBody.rsvp.status).toBe("ACCEPTED");
    expect(rsvpBody.sentMessageId).toBeTruthy();
    expect(rsvpBody.ics).toContain("METHOD:REPLY");
    expect(rsvpBody.ics).toContain("PARTSTAT=ACCEPTED");
    expect(rsvpBody.ics).toContain("UID:evt-supermail-2026@calendar.example");

    // Wire payload carried `reply.ics` attachment
    const lastSent = sentWire[sentWire.length - 1];
    expect(lastSent.to).toContain("organizer@calendar.example");
    expect(lastSent.attachments.some((a: any) => a.filename === "reply.ics")).toBe(true);

    // Message detail now reflects persisted RSVP status, and `/api/calendar/events` lists the event
    const detailAfter = await j(
      await worker.fetch(req(`/api/messages/${ingested.messageId}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(detailAfter.calendar.rsvpStatus).toBe("ACCEPTED");

    const events = await j(await worker.fetch(req("/api/calendar/events", { headers: H }), TEST_ENV, CTX));
    expect(events.items.some((e: any) => e.eventUid === "evt-supermail-2026@calendar.example" && e.status === "ACCEPTED")).toBe(true);
  });
});
