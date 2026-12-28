import { readFileSync, readdirSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { listMessages, messageCounters } from "../../src/db/messages";
import { applyScreenOutcome, listScreener, releaseHeldFrom } from "../../src/db/screener";
import { aliasStats, listAliases } from "../../src/db/aliases";
import { getDashboardStats } from "../../src/db/dashboard";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const ALIAS = "work@screener.example";

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
});

afterAll(async () => {
  await bindings?.dispose();
});

async function wipe() {
  for (const table of [
    "rate_limit_buckets",
    "attachments",
    "message_recipients",
    "messages",
    "aliases",
    "domains",
    "contacts",
    "sender_decisions",
  ]) {
    await DB.prepare(`DELETE FROM ${table}`).run();
  }
  await DB.prepare(`UPDATE screener_settings SET enabled = 0`).run();
}

beforeEach(async () => {
  await wipe();
  const domainId = crypto.randomUUID();
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status)
     VALUES (?1, ?2, 'screener.example', 'active', 'full', 'READY')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'work', ?3, 'ACTIVE')`,
  )
    .bind(crypto.randomUUID(), domainId, ALIAS)
    .run();
  // Turned on the way migration 0041 does it for a real mailbox.
  await DB.prepare(`UPDATE screener_settings SET enabled = 1`).run();
});

afterEach(async () => {
  // Leave the shared database the way every other suite expects it: Screener off.
  await wipe();
});

let seq = 0;
function raw(opts: { from: string; subject: string; body?: string; inReplyTo?: string }): Uint8Array {
  seq += 1;
  const mime = [
    `From: ${opts.from}`,
    `To: ${ALIAS}`,
    `Subject: ${opts.subject}`,
    `Message-ID: <scr-${seq}-${Date.now()}@sender.example>`,
    ...(opts.inReplyTo ? [`In-Reply-To: <${opts.inReplyTo}>`] : []),
    "Date: Mon, 28 Dec 2026 01:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.body ?? "Hello there, a normal message without any code.",
    "",
  ].join("\r\n");
  return new TextEncoder().encode(mime);
}

async function deliver(opts: { from: string; subject: string; body?: string; inReplyTo?: string }) {
  const bytes = raw(opts);
  const envelope = /<([^>]+)>/.exec(opts.from)?.[1] ?? opts.from;
  const message = {
    from: envelope,
    to: ALIAS,
    headers: new Headers(),
    raw: new Response(bytes).body as ReadableStream<Uint8Array>,
    rawSize: bytes.byteLength,
    setReject() {},
  };
  const result = await ingestEmail(message as never, TEST_ENV, DB, BUCKET);
  expect(result.status).toBe("stored");
  const id = (result as { messageId: string }).messageId;
  const row = await DB.prepare(`SELECT screener_state, sender_key, trashed_at FROM messages WHERE id = ?1`)
    .bind(id)
    .first<{ screener_state: string | null; sender_key: string | null; trashed_at: string | null }>();
  return { id, ...row! };
}

function api(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { origin: "http://localhost" };
  if (init.method && init.method !== "GET") {
    headers["x-mailvault"] = "1";
    headers["content-type"] = "application/json";
  }
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    TEST_ENV,
    CTX,
  );
}

async function inboxIds(): Promise<string[]> {
  const { items } = await listMessages(DB, {
    filter: "all",
    archived: "active",
    direction: "in",
    threaded: false,
    limit: 50,
    offset: 0,
  } as never);
  return items.map((m) => m.id);
}

describe("Screener: who is held", () => {
  it("holds mail from a first-time sender out of the inbox and counts it", async () => {
    const m = await deliver({ from: "New Shop <Hello@NewShop.example>", subject: "Welcome!" });
    expect(m.sender_key).toBe("hello@newshop.example");
    expect(m.screener_state).toBe("pending");
    expect(await inboxIds()).not.toContain(m.id);

    const counters = await messageCounters(DB);
    expect(counters.inbox.total).toBe(0);
    expect(counters.screener).toEqual({ total: 1, unread: 1 });

    const list = await listScreener(DB);
    expect(list.enabled).toBe(true);
    expect(list.totalSenders).toBe(1);
    expect(list.senders[0]).toMatchObject({
      sender: "hello@newshop.example",
      name: "New Shop",
      domain: "newshop.example",
      count: 1,
      unread: 1,
      domainDecisionAllowed: true,
    });
    expect(list.senders[0]!.messages[0]!.subject).toBe("Welcome!");
  });

  it("groups several messages from one sender into one card", async () => {
    await deliver({ from: "a@one.example", subject: "1" });
    await deliver({ from: "a@one.example", subject: "2" });
    await deliver({ from: "b@two.example", subject: "3" });
    const list = await listScreener(DB);
    expect(list.totalSenders).toBe(2);
    expect(list.totalMessages).toBe(3);
    expect(list.senders.find((s) => s.sender === "a@one.example")?.count).toBe(2);
  });

  it("never holds one-time codes (the OTP tab keeps working)", async () => {
    const m = await deliver({
      from: "noreply@newservice.example",
      subject: "Your code",
      body: "Your verification code is 482913.",
    });
    expect(m.screener_state).toBeNull();
    expect(await inboxIds()).toContain(m.id);
  });

  it("lets known senders through: history, contacts, people the owner wrote to, own domain", async () => {
    await DB.prepare(
      `INSERT INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
       VALUES ('h1', 'address', 'old@friend.example', 'allow', 'history', 'x', 'x')`,
    ).run();
    await DB.prepare(
      `INSERT INTO contacts (id, address, name, created_at, updated_at) VALUES ('c1', 'Saved@Contact.example', 'S', 'x', 'x')`,
    ).run();
    const out = crypto.randomUUID();
    const aliasId = (await DB.prepare(`SELECT id, domain_id FROM aliases`).first<{ id: string; domain_id: string }>())!;
    await DB.prepare(
      `INSERT INTO messages (id, domain_id, alias_id, dedupe_key, direction, received_at, raw_r2_key, created_at)
       VALUES (?1, ?2, ?3, ?4, 'OUT', '2026-12-01T00:00:00Z', 'raw/out', '2026-12-01T00:00:00Z')`,
    )
      .bind(out, aliasId.domain_id, aliasId.id, `out-${out}`)
      .run();
    await DB.prepare(
      `INSERT INTO message_recipients (id, message_id, address, list, status, updated_at)
       VALUES ('r1', ?1, 'wrote@to.example', 'to', 'SENT', 'x')`,
    )
      .bind(out)
      .run();

    for (const from of [
      "Old Friend <old@friend.example>",
      "saved@contact.example",
      "wrote@to.example",
      "Me <me@screener.example>",
    ]) {
      const m = await deliver({ from, subject: `hi from ${from}` });
      expect({ from, state: m.screener_state }).toEqual({ from, state: null });
    }
    expect((await listScreener(DB)).totalSenders).toBe(0);
  });

  it("holds nothing while the Screener is off, and keeps nothing held after turning it off", async () => {
    const held = await deliver({ from: "x@stranger.example", subject: "held" });
    expect(held.screener_state).toBe("pending");
    const off = await api("/api/screener/settings", { method: "PUT", body: { enabled: false } });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ enabled: false, released: 1 });
    expect(await inboxIds()).toContain(held.id);

    const later = await deliver({ from: "y@another.example", subject: "not held" });
    expect(later.screener_state).toBeNull();

    // Back on: everyone delivered meanwhile is known, a brand-new sender is held.
    await api("/api/screener/settings", { method: "PUT", body: { enabled: true } });
    expect((await deliver({ from: "y@another.example", subject: "again" })).screener_state).toBeNull();
    expect((await deliver({ from: "z@brand-new.example", subject: "new" })).screener_state).toBe("pending");
  });
});

describe("Screener: badges count only mail the owner can open", () => {
  it("held mail is not an unread badge on the alias, its stats, or the dashboard until allowed", async () => {
    await deliver({ from: "New Shop <hello@newshop.example>", subject: "Welcome!" });
    await deliver({ from: "New Shop <hello@newshop.example>", subject: "Again" });

    const [alias] = await listAliases(DB, undefined, "all");
    expect(alias!.unreadCount).toBe(0);
    expect((await aliasStats(DB, alias!.id)).unread).toBe(0);
    const dash = await getDashboardStats(DB);
    expect(dash.unreadMessages).toBe(0);
    expect(dash.mailboxes.find((mb) => mb.name === "screener.example")?.unread).toBe(0);

    const res = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "hello@newshop.example", decision: "allow" },
    });
    expect(res.status).toBe(200);
    const [after] = await listAliases(DB, undefined, "all");
    expect(after!.unreadCount).toBe(2);
    expect((await aliasStats(DB, after!.id)).unread).toBe(2);
    expect((await getDashboardStats(DB)).unreadMessages).toBe(2);
  });

  it("trashed unread mail no longer counts on the alias badge", async () => {
    await DB.prepare(`UPDATE screener_settings SET enabled = 0`).run();
    const m = await deliver({ from: "someone@else.example", subject: "hi" });
    expect((await listAliases(DB, undefined, "all"))[0]!.unreadCount).toBe(1);
    await DB.prepare(`UPDATE messages SET trashed_at = 'x' WHERE id = ?1`).bind(m.id).run();
    expect((await listAliases(DB, undefined, "all"))[0]!.unreadCount).toBe(0);
  });
});

describe("Screener: decisions", () => {
  it("allow releases the waiting mail to the inbox and lets future mail straight in", async () => {
    const a = await deliver({ from: "Linh <linh@atelier.example>", subject: "rev.3" });
    const res = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "Linh@Atelier.example", decision: "allow" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { moved: number; decision: { scope: string; value: string } };
    expect(body.moved).toBe(1);
    expect(body.decision).toMatchObject({ scope: "address", value: "linh@atelier.example" });
    expect(await inboxIds()).toContain(a.id);

    const b = await deliver({ from: "linh@atelier.example", subject: "rev.4" });
    expect(b.screener_state).toBe("allowed");
    expect(await inboxIds()).toContain(b.id);
    expect((await listScreener(DB)).totalSenders).toBe(0);
  });

  it("block moves the waiting mail to Trash and sends future mail there; undo brings it back", async () => {
    const a = await deliver({ from: "spammy@promo.example", subject: "SALE" });
    const res = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "spammy@promo.example", decision: "block" },
    });
    expect(((await res.json()) as { moved: number }).moved).toBe(1);
    const trashed = await DB.prepare(`SELECT trashed_at, screener_state FROM messages WHERE id = ?1`)
      .bind(a.id)
      .first<{ trashed_at: string | null; screener_state: string }>();
    expect(trashed?.trashed_at).toBeTruthy();
    expect(trashed?.screener_state).toBe("blocked");

    const b = await deliver({ from: "spammy@promo.example", subject: "SALE again" });
    expect(b.screener_state).toBe("blocked");
    expect(b.trashed_at).toBeTruthy();
    expect(await inboxIds()).not.toContain(b.id);

    const undo = await api("/api/screener/undo", {
      method: "POST",
      body: { sender: "spammy@promo.example" },
    });
    expect(await undo.json()).toEqual({ removed: true, returned: 2 });
    const back = await listScreener(DB);
    expect(back.senders[0]).toMatchObject({ sender: "spammy@promo.example", count: 2 });
  });

  it("undo of an allow puts the sender back in the Screener", async () => {
    const a = await deliver({ from: "maybe@vendor.example", subject: "quote" });
    await api("/api/screener/decide", { method: "POST", body: { sender: a.sender_key, decision: "allow" } });
    const decisions = (await (await api("/api/screener/decisions")).json()) as {
      enabled: boolean;
      items: Array<{ id: string; value: string; decision: string }>;
    };
    expect(decisions.enabled).toBe(true);
    expect(decisions.items).toHaveLength(1);
    const undo = await api("/api/screener/undo", { method: "POST", body: { id: decisions.items[0]!.id } });
    expect(await undo.json()).toEqual({ removed: true, returned: 1 });
    expect(await inboxIds()).not.toContain(a.id);
    expect((await listScreener(DB)).totalSenders).toBe(1);
  });

  it("a domain decision covers every address and subdomain; public providers are refused", async () => {
    await deliver({ from: "a@corp.example", subject: "a" });
    await deliver({ from: "b@mail.corp.example", subject: "b" });
    const res = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "a@corp.example", decision: "allow", scope: "domain" },
    });
    expect(((await res.json()) as { moved: number }).moved).toBe(2);
    expect((await deliver({ from: "c@corp.example", subject: "c" })).screener_state).toBe("allowed");

    const refused = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "someone@gmail.com", decision: "block", scope: "domain" },
    });
    expect(refused.status).toBe(400);
  });

  it("an address decision outranks a domain decision", async () => {
    await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "news.example", decision: "block", scope: "domain" },
    });
    await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "ceo@news.example", decision: "allow" },
    });
    expect((await deliver({ from: "ceo@news.example", subject: "hi" })).screener_state).toBe("allowed");
    expect((await deliver({ from: "promo@news.example", subject: "buy" })).screener_state).toBe("blocked");
  });

  it("a text search still finds held mail; the GET list is the API shape", async () => {
    const a = await deliver({ from: "findme@hidden.example", subject: "Quarterly zebra report" });
    const { items } = await listMessages(DB, {
      filter: "all",
      archived: "active",
      direction: "in",
      threaded: false,
      limit: 50,
      offset: 0,
      q: "zebra",
    } as never);
    expect(items.map((m) => m.id)).toContain(a.id);
    expect(items.find((m) => m.id === a.id)?.screenerState).toBe("pending");

    const res = await api("/api/screener");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { enabled: boolean; totalSenders: number };
    expect(body).toMatchObject({ enabled: true, totalSenders: 1 });
  });

  it("rejects a malformed sender", async () => {
    const res = await api("/api/screener/decide", {
      method: "POST",
      body: { sender: "not an address", decision: "allow" },
    });
    expect(res.status).toBe(400);
  });
});

async function decide(sender: string, decision: "allow" | "block", scope: "address" | "domain" = "address") {
  const res = await api("/api/screener/decide", { method: "POST", body: { sender, decision, scope } });
  expect(res.status).toBe(200);
  return (await res.json()) as { moved: number; decision: { id: string } };
}

async function stateOf(id: string) {
  return DB.prepare(`SELECT screener_state, trashed_at FROM messages WHERE id = ?1`)
    .bind(id)
    .first<{ screener_state: string | null; trashed_at: string | null }>();
}

describe("Screener: hardening (review of PR #53)", () => {
  it("blocking a domain leaves an address the owner allowed on its own in the inbox", async () => {
    const ceo = await deliver({ from: "ceo@acme.example", subject: "hello" });
    const promo = await deliver({ from: "promo@acme.example", subject: "buy" });
    await decide("ceo@acme.example", "allow");
    const res = await decide("acme.example", "block", "domain");
    expect(res.moved).toBe(1);
    expect(await stateOf(ceo.id)).toMatchObject({ screener_state: "allowed", trashed_at: null });
    expect((await stateOf(promo.id))?.screener_state).toBe("blocked");
  });

  it("a domain block the owner made outranks an old history allow", async () => {
    await DB.prepare(
      `INSERT INTO sender_decisions (id, scope, value, decision, source, created_at, updated_at)
       VALUES ('h-news', 'address', 'news@spammy.example', 'allow', 'history', 'x', 'x')`,
    ).run();
    expect((await deliver({ from: "news@spammy.example", subject: "old friend" })).screener_state).toBeNull();
    await decide("spammy.example", "block", "domain");
    const after = await deliver({ from: "news@spammy.example", subject: "still sending" });
    expect(after.screener_state).toBe("blocked");
    expect(after.trashed_at).toBeTruthy();
  });

  it("a block holds even when the mail carries a one-time code", async () => {
    await decide("noreply@blocked-otp.example", "block");
    const m = await deliver({
      from: "noreply@blocked-otp.example",
      subject: "Your code",
      body: "Your verification code is 482913.",
    });
    expect(m.screener_state).toBe("blocked");
    expect(m.trashed_at).toBeTruthy();
  });

  it("mail screened while the owner decides lands on the right side of the decision", async () => {
    const m = await deliver({ from: "racer@race.example", subject: "first" });
    // Rewind to the moment between the Screener's read ("nobody decided") and its write.
    await DB.prepare(
      `UPDATE messages SET screener_state = NULL, ingest_status = 'RULES_PENDING' WHERE id = ?1`,
    )
      .bind(m.id)
      .run();
    await decide("racer@race.example", "allow");
    await applyScreenOutcome(DB, m.id, "pending", {
      senderKey: "racer@race.example",
      threadRootId: null,
      hasCode: false,
      spoofed: false,
      filedByRule: false,
    });
    expect((await stateOf(m.id))?.screener_state).toBe("allowed");
    await DB.prepare(`UPDATE messages SET ingest_status = 'COMMITTED' WHERE id = ?1`).bind(m.id).run();
  });

  it("undo hands mail to the decision that still covers it, not blindly to the Screener", async () => {
    const a = await deliver({ from: "x@mail.layer.example", subject: "a" });
    await decide("layer.example", "allow", "domain");
    expect((await stateOf(a.id))?.screener_state).toBe("allowed");
    // A more specific block on the subdomain, then undone: the parent allow takes over again.
    await decide("mail.layer.example", "block", "domain");
    expect((await stateOf(a.id))?.screener_state).toBe("blocked");
    const undo = await api("/api/screener/undo", {
      method: "POST",
      body: { sender: "mail.layer.example", scope: "domain" },
    });
    expect(await undo.json()).toEqual({ removed: true, returned: 0 });
    expect(await stateOf(a.id)).toMatchObject({ screener_state: "allowed", trashed_at: null });

    // Undoing an address allow under a domain block sends that mail to Trash, not the Screener.
    const b = await deliver({ from: "vip@walled.example", subject: "b" });
    await decide("vip@walled.example", "allow");
    await decide("walled.example", "block", "domain");
    const undo2 = await api("/api/screener/undo", { method: "POST", body: { sender: "vip@walled.example" } });
    expect(await undo2.json()).toEqual({ removed: true, returned: 0 });
    const s = await stateOf(b.id);
    expect(s?.screener_state).toBe("blocked");
    expect(s?.trashed_at).toBeTruthy();
  });

  it("a second undo of the same decision changes nothing", async () => {
    await deliver({ from: "twice@undo.example", subject: "x" });
    const { decision } = await decide("twice@undo.example", "block");
    const first = await api("/api/screener/undo", { method: "POST", body: { id: decision.id } });
    expect(await first.json()).toEqual({ removed: true, returned: 1 });
    const second = await api("/api/screener/undo", { method: "POST", body: { id: decision.id } });
    expect(await second.json()).toEqual({ removed: false, returned: 0 });
  });

  it("every listed sender shows their own newest messages, however busy another sender is", async () => {
    const alias = (await DB.prepare(`SELECT id, domain_id FROM aliases`).first<{ id: string; domain_id: string }>())!;
    const rows: D1PreparedStatement[] = [];
    const add = (sender: string, at: string, subject: string) => {
      const id = crypto.randomUUID();
      rows.push(
        DB.prepare(
          `INSERT INTO messages (id, domain_id, alias_id, dedupe_key, direction, header_from, subject, received_at,
                                 raw_r2_key, created_at, sender_key, screener_state, ingest_status)
           VALUES (?1, ?2, ?3, ?4, 'IN', ?5, ?6, ?7, 'raw/x', ?7, ?5, 'pending', 'COMMITTED')`,
        ).bind(id, alias.domain_id, alias.id, `d-${id}`, sender, subject, at),
      );
    };
    add("quiet@older.example", "2026-12-01T00:00:00.000Z", "the only one");
    for (let i = 0; i < 20; i += 1) add("loud@flood.example", `2026-12-02T00:00:${String(i).padStart(2, "0")}.000Z`, `flood ${i}`);
    await DB.batch(rows);
    const list = await listScreener(DB, 2);
    expect(list.senders.map((s) => s.sender)).toEqual(["loud@flood.example", "quiet@older.example"]);
    expect(list.senders[0]!.messages).toHaveLength(3);
    expect(list.senders[0]!.messages[0]!.subject).toBe("flood 19");
    expect(list.senders[1]!.messages.map((m) => m.subject)).toEqual(["the only one"]);
    expect(list.senders[1]!.count).toBe(1);
  });

  it("writing to a held sender lets what they already sent into the inbox", async () => {
    const m = await deliver({ from: "Stranger <Stranger@New.example>", subject: "hi" });
    expect(m.screener_state).toBe("pending");
    const released = await releaseHeldFrom(DB, ["Stranger <stranger@NEW.example>", "nobody@else.example"]);
    expect(released).toEqual([m.id]);
    expect(await inboxIds()).toContain(m.id);
  });

  it("an IDN sender has one key in either spelling, and its domain can be decided", async () => {
    const m = await deliver({ from: "Shop <info@Bücher.example>", subject: "neu" });
    expect(m.sender_key).toBe("info@xn--bcher-kva.example");
    const res = await decide("bücher.example", "block", "domain");
    expect(res.moved).toBe(1);
    expect((await deliver({ from: "info@xn--bcher-kva.example", subject: "again" })).screener_state).toBe("blocked");
  });

  it("every /api/screener route requires the signed-in owner and the CSRF header", async () => {
    const prodEnv = { ...TEST_ENV, DEV_AUTH_BYPASS: "false", ENVIRONMENT: "production" } as unknown as Env;
    const routes: Array<[string, string]> = [
      ["GET", "/api/screener"],
      ["GET", "/api/screener/decisions"],
      ["POST", "/api/screener/decide"],
      ["POST", "/api/screener/undo"],
      ["PUT", "/api/screener/settings"],
    ];
    for (const [method, path] of routes) {
      const res = await worker.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: { origin: "http://localhost", "content-type": "application/json", "x-mailvault": "1" },
          body: method === "GET" ? undefined : JSON.stringify({ sender: "a@b.example", decision: "block", enabled: false }),
        }),
        prodEnv,
        CTX,
      );
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
    const noCsrf = await worker.fetch(
      new Request("http://localhost/api/screener/decide", {
        method: "POST",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: JSON.stringify({ sender: "a@b.example", decision: "block" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(noCsrf.status).toBe(403);
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM sender_decisions`).first("n")).toBe(0);
  });
});

describe("migration 0041 backfill", () => {
  const dir = new URL("../../migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => /^\d.*\.sql$/.test(f))
    .sort();

  function statementsFrom(sql: string): string[] {
    const out: string[] = [];
    let pending = "";
    for (const line of sql.split("\n")) {
      if (line.trim().startsWith("--")) continue;
      pending += `${line}\n`;
      const pieces = pending.split(";");
      pending = pieces.pop() ?? "";
      out.push(...pieces.map((s) => s.trim()).filter(Boolean));
    }
    if (pending.trim()) out.push(pending.trim());
    return out.filter((s) => !/^PRAGMA/i.test(s) && !/TRIGGER/i.test(s));
  }

  it("records every existing sender, recipient and contact as already allowed", async () => {
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: ["DB"],
    });
    try {
      const db = (await mf.getD1Database("DB")) as unknown as D1Database;
      // Everything up to 0040 the way production has it, via the shared harness parser for
      // trigger-bearing files; 0041 is applied after the fixture rows exist.
      const before = files.filter((f) => f < "0041");
      for (const name of before) {
        const sql = readFileSync(new URL(name, dir), "utf8");
        const stmts: string[] = [];
        let pending = "";
        let inTrigger = false;
        for (const line of sql.split("\n")) {
          if (line.trim().startsWith("--")) continue;
          if (!pending.trim() && /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(line)) inTrigger = true;
          pending += `${line}\n`;
          if (inTrigger) {
            if (/^\s*END\s*;\s*$/.test(line)) {
              stmts.push(pending.trim().replace(/;$/, ""));
              pending = "";
              inTrigger = false;
            }
            continue;
          }
          const pieces = pending.split(";");
          pending = pieces.pop() ?? "";
          stmts.push(...pieces.map((s) => s.trim()).filter(Boolean));
        }
        if (pending.trim()) stmts.push(pending.trim());
        await db.batch(stmts.filter((s) => !/^PRAGMA/i.test(s)).map((s) => db.prepare(s)));
      }
      await db.batch([
        db.prepare(
          "INSERT INTO domains(id,cloudflare_zone_id,name,zone_status,zone_type) VALUES('d','zone','m.example','active','full')",
        ),
        db.prepare("INSERT INTO aliases(id,domain_id,local_part,address) VALUES('a','d','me','me@m.example')"),
        db.prepare(
          `INSERT INTO messages(id,domain_id,alias_id,dedupe_key,header_from,envelope_from,received_at,raw_r2_key,created_at)
           VALUES('m1','d','a','k1','"Linh Pham" <Linh@Atelier.example>','bounce@esp.example','2026-12-01','r1','2026-12-01')`,
        ),
        db.prepare(
          `INSERT INTO messages(id,domain_id,alias_id,dedupe_key,header_from,envelope_from,received_at,raw_r2_key,created_at)
           VALUES('m2','d','a','k2',NULL,'Plain@Bare.example','2026-12-01','r2','2026-12-01')`,
        ),
        db.prepare(
          `INSERT INTO messages(id,domain_id,alias_id,dedupe_key,header_from,envelope_from,received_at,raw_r2_key,created_at,is_spam)
           VALUES('m3','d','a','k3','spam@bad.example','spam@bad.example','2026-12-01','r3','2026-12-01',1)`,
        ),
        db.prepare(
          `INSERT INTO messages(id,domain_id,alias_id,dedupe_key,direction,received_at,raw_r2_key,created_at)
           VALUES('o1','d','a','k4','OUT','2026-12-01','r4','2026-12-01')`,
        ),
        db.prepare(
          `INSERT INTO message_recipients(id,message_id,address,list,status,updated_at)
           VALUES('r','o1','client@co.example','to','SENT','x')`,
        ),
        db.prepare(
          `INSERT INTO contacts(id,address,name,created_at,updated_at) VALUES('c','Mom@Family.example','Mẹ','x','x')`,
        ),
      ]);
      const mig = statementsFrom(readFileSync(new URL("0041_sender_screener.sql", dir), "utf8"));
      await db.batch(mig.map((s) => db.prepare(s)));

      const { results } = await db
        .prepare(`SELECT value, decision, source FROM sender_decisions ORDER BY value`)
        .all<{ value: string; decision: string; source: string }>();
      expect(results.map((r) => r.value)).toEqual([
        "client@co.example",
        "linh@atelier.example",
        "mom@family.example",
        "plain@bare.example",
      ]);
      expect(new Set(results.map((r) => `${r.decision}/${r.source}`))).toEqual(new Set(["allow/history"]));
      expect(await db.prepare(`SELECT enabled FROM screener_settings WHERE id = 1`).first("enabled")).toBe(1);
      // Nothing already in the mailbox is held.
      expect(
        await db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE screener_state IS NOT NULL`).first("n"),
      ).toBe(0);
    } finally {
      await mf.dispose();
    }
  });
});
