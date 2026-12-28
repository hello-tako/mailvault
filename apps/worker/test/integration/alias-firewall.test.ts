import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail, stageEmail } from "../../src/mail/ingest";
import { listMessages } from "../../src/db/messages";
import { listScreener, decideSender } from "../../src/db/screener";
import { listLeakLanes } from "../../src/db/alias-firewall";
import { membership, resolveMailbox, resetMailboxSchemaCache } from "../../src/gateway/mailbox";
import { controlledTxtResolver, createDkimKey, signMessage, type DkimKey } from "../compat/dkim-fixtures";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const DOMAIN = "fw.example";
const ALIAS = "shop-a1@fw.example";
let ALIAS_ID = "";
let DOMAIN_ID = "";

// One DKIM key per signing site; the resolver publishes all of them.
const keys: Record<string, DkimKey> = {
  "shop.example": createDkimKey("rsa-sha256", "sel", "shop.example"),
  "leaky.example": createDkimKey("rsa-sha256", "sel", "leaky.example"),
};
const dns = controlledTxtResolver(Object.values(keys));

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
    "alias_senders",
    "alias_firewall",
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
  DOMAIN_ID = crypto.randomUUID();
  ALIAS_ID = crypto.randomUUID();
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status)
     VALUES (?1, ?2, ?3, 'active', 'full', 'READY')`,
  )
    .bind(DOMAIN_ID, `zone-${DOMAIN_ID.slice(0, 8)}`, DOMAIN)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, label, status) VALUES (?1, ?2, 'shop-a1', ?3, 'Shop', 'ACTIVE')`,
  )
    .bind(ALIAS_ID, DOMAIN_ID, ALIAS)
    .run();
  await DB.prepare(`UPDATE screener_settings SET enabled = 1`).run();
});

afterEach(async () => {
  await wipe();
});

let seq = 0;
function mime(opts: { from: string; to: string; subject: string; body?: string; sign?: string }): Uint8Array {
  seq += 1;
  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Message-ID: <fw-${seq}-${Date.now()}@sender.example>`,
    "Date: Mon, 28 Dec 2026 01:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
  ];
  const body = `${opts.body ?? "A normal message without any code."}\r\n`;
  const key = opts.sign ? keys[opts.sign] : undefined;
  const text = key ? signMessage(key, { headers, body }) : `${headers.join("\r\n")}\r\n\r\n${body}`;
  return new TextEncoder().encode(text);
}

interface Delivered {
  id: string;
  screener_state: string | null;
  firewall_hold: string | null;
  trashed_at: string | null;
}

async function deliver(opts: { from: string; subject: string; body?: string; sign?: string; to?: string }): Promise<Delivered> {
  const to = opts.to ?? ALIAS;
  const bytes = mime({ ...opts, to });
  const envelope = /<([^>]+)>/.exec(opts.from)?.[1] ?? opts.from;
  const result = await ingestEmail(
    {
      from: envelope,
      to,
      headers: new Headers(),
      raw: new Response(bytes).body as ReadableStream<Uint8Array>,
      rawSize: bytes.byteLength,
      setReject() {},
    } as never,
    TEST_ENV,
    DB,
    BUCKET,
    { resolveTxt: dns.resolveTxt },
  );
  expect(result.status).toBe("stored");
  const id = (result as { messageId: string }).messageId;
  const row = await DB.prepare(`SELECT screener_state, firewall_hold, trashed_at FROM messages WHERE id = ?1`)
    .bind(id)
    .first<Omit<Delivered, "id">>();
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

/** Arm the alias now: learning is over, `owners` are its rightful senders. */
async function arm(owners: string[] = ["shop.example"]) {
  const now = new Date().toISOString();
  await DB.prepare(`INSERT OR REPLACE INTO alias_firewall (alias_id, enabled, learn_until, updated_at) VALUES (?1, 1, ?2, ?2)`)
    .bind(ALIAS_ID, new Date(Date.now() - 1000).toISOString())
    .run();
  for (const d of owners) {
    await DB.prepare(
      `INSERT INTO alias_senders (id, alias_id, domain, status, source, authenticated, message_count, first_seen_at, last_seen_at)
       VALUES (?1, ?2, ?3, 'owner', 'learned', 1, 1, ?4, ?4)`,
    )
      .bind(crypto.randomUUID(), ALIAS_ID, d, now)
      .run();
  }
}

describe("Alias Firewall: learning", () => {
  it("learns the first authenticated sender and starts a learning window; nothing is held while learning", async () => {
    const first = await deliver({ from: "Shop <hello@shop.example>", subject: "Welcome", sign: "shop.example" });
    expect(first.firewall_hold).toBeNull();
    const owners = await DB.prepare(`SELECT domain, status, source, authenticated FROM alias_senders WHERE alias_id = ?1`)
      .bind(ALIAS_ID)
      .all();
    expect(owners.results).toEqual([{ domain: "shop.example", status: "owner", source: "learned", authenticated: 1 }]);
    const fw = await DB.prepare(`SELECT learn_until FROM alias_firewall WHERE alias_id = ?1`).bind(ALIAS_ID).first<{ learn_until: string }>();
    expect(Date.parse(fw!.learn_until)).toBeGreaterThan(Date.now() + 70 * 3600 * 1000);

    // Unauthenticated mail during learning passes and is not learned.
    const stranger = await deliver({ from: "x@unknown.example", subject: "Hi" });
    expect(stranger.firewall_hold).toBeNull();
    const res = await api(`/api/firewall/aliases/${ALIAS_ID}`);
    const body = (await res.json()) as { state: string; senders: { domain: string }[] };
    expect(body.state).toBe("learning");
    expect(body.senders.map((s) => s.domain)).toEqual(["shop.example"]);
  });

  it("an alias that never heard from an authenticated site stays learning and holds nothing", async () => {
    const m = await deliver({ from: "x@unknown.example", subject: "Hi" });
    expect(m.firewall_hold).toBeNull();
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM alias_senders`).first("n")).toBe(0);
  });
});

describe("Alias Firewall: holding strangers", () => {
  it("holds a stranger's mail in the alias lane, out of the inbox, the sender cards and the IMAP gateway", async () => {
    await arm();
    const leak = await deliver({ from: "Deals <promo@leaky.example>", subject: "50% off", sign: "leaky.example" });
    expect(leak).toMatchObject({ screener_state: "pending", firewall_hold: "held", trashed_at: null });
    expect(await inboxIds()).not.toContain(leak.id);

    const scr = await listScreener(DB);
    expect(scr.senders.map((s) => s.sender)).not.toContain("promo@leaky.example");
    const lanes = await listLeakLanes(DB);
    expect(lanes.totalHeld).toBe(1);
    expect(lanes.lanes[0]).toMatchObject({
      aliasId: ALIAS_ID,
      address: ALIAS,
      owners: ["shop.example"],
      held: 1,
      senders: [expect.objectContaining({ domain: "leaky.example", sender: "promo@leaky.example", name: "Deals", count: 1 })],
    });

    // The Screener API carries the lanes too (one fetch for the tab).
    const api1 = (await (await api("/api/screener")).json()) as { leaks: unknown[]; leakHeld: number };
    expect(api1.leakHeld).toBe(1);
    expect(api1.leaks).toHaveLength(1);

    // IMAP gateway: INBOX for this alias does not list held mail.
    resetMailboxSchemaCache();
    const inbox = (await resolveMailbox(DB, "INBOX"))!;
    const frag = await membership(DB, ALIAS_ID, inbox);
    const ids = await DB.prepare(`SELECT m.id FROM messages m WHERE ${frag.sql}`).bind(...frag.params).all<{ id: string }>();
    expect((ids.results ?? []).map((r) => r.id)).not.toContain(leak.id);

    // The stranger is recorded as a possible leak; the score drops.
    const fw = (await (await api(`/api/firewall/aliases/${ALIAS_ID}`)).json()) as {
      state: string;
      score: { score: number; level: string; leaks: number; held: number };
    };
    expect(fw.state).toBe("armed");
    expect(fw.score).toEqual({ score: 75, level: "watch", leaks: 1, held: 1 });
  });

  it("lets rightful senders (and their subdomains) straight in, signed or not", async () => {
    await arm();
    const a = await deliver({ from: "orders@mail.shop.example", subject: "Order shipped" });
    const b = await deliver({ from: "Shop <hello@shop.example>", subject: "Sale", sign: "shop.example" });
    expect(a.firewall_hold).toBeNull();
    expect(b.firewall_hold).toBeNull();
    expect(await inboxIds()).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("never holds a one-time code; a signed one teaches the alias that site, an unsigned one does not", async () => {
    await arm();
    const otp = await deliver({ from: "no-reply@newsite.example", subject: "Your code", body: "Your verification code is 482913." });
    expect(otp.firewall_hold).toBeNull();
    expect(otp.screener_state).toBeNull();
    // Unsigned: delivered, but anyone can write "code 123456" — nothing is learned.
    expect(
      await DB.prepare(`SELECT COUNT(*) AS n FROM alias_senders WHERE alias_id = ?1 AND domain = 'newsite.example'`).bind(ALIAS_ID).first("n"),
    ).toBe(0);
    expect((await deliver({ from: "news@newsite.example", subject: "Welcome aboard" })).firewall_hold).toBe("held");

    // Signed by the site itself: learned as a sign-up, and its later mail comes straight in.
    const signed = await deliver({ from: "auth@leaky.example", subject: "Code", body: "Your verification code is 120934.", sign: "leaky.example" });
    expect(signed.firewall_hold).toBeNull();
    const row = await DB.prepare(`SELECT status, source FROM alias_senders WHERE alias_id = ?1 AND domain = 'leaky.example'`)
      .bind(ALIAS_ID)
      .first();
    expect(row).toEqual({ status: "owner", source: "otp" });
    expect((await deliver({ from: "news@leaky.example", subject: "Welcome" })).firewall_hold).toBeNull();
  });

  it("lets people the owner already knows through: their own allow, contacts, people they wrote to", async () => {
    await arm();
    await decideSender(DB, { scope: "address", value: "friend@pal.example", decision: "allow" });
    await DB.prepare(`INSERT INTO contacts (id, address, name, created_at, updated_at) VALUES ('c1', 'mom@family.example', 'Mom', '2026-01-01', '2026-01-01')`).run();
    const f = await deliver({ from: "friend@pal.example", subject: "hey" });
    const m = await deliver({ from: "mom@family.example", subject: "dinner" });
    expect(f.firewall_hold).toBeNull();
    expect(m.firewall_hold).toBeNull();
  });

  it("a sender the owner blocked stays blocked (the owner's block outranks the firewall)", async () => {
    await arm();
    await decideSender(DB, { scope: "address", value: "spam@leaky.example", decision: "block" });
    const m = await deliver({ from: "spam@leaky.example", subject: "buy" });
    expect(m).toMatchObject({ screener_state: "blocked", firewall_hold: null });
    expect(m.trashed_at).not.toBeNull();
  });

  it("keeps holding with the Screener switched off, and turning the Screener off does not release the lane", async () => {
    await arm();
    await DB.prepare(`UPDATE screener_settings SET enabled = 0`).run();
    const m = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    expect(m.firewall_hold).toBe("held");
    const res = await api("/api/screener/settings", { method: "PUT", body: { enabled: false } });
    expect(res.status).toBe(200);
    const after = await DB.prepare(`SELECT screener_state, firewall_hold FROM messages WHERE id = ?1`).bind(m.id).first();
    expect(after).toEqual({ screener_state: "pending", firewall_hold: "held" });
  });

  it("switching the firewall off for the alias releases its lane to the inbox", async () => {
    await arm();
    const m = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    const res = await api(`/api/firewall/aliases/${ALIAS_ID}`, { method: "PUT", body: { enabled: false } });
    expect(((await res.json()) as { state: string }).state).toBe("off");
    expect(await inboxIds()).toContain(m.id);
    const next = await deliver({ from: "promo@leaky.example", subject: "again" });
    expect(next.firewall_hold).toBeNull();
  });
});

describe("Alias Firewall: lane decisions", () => {
  it("allow on this alias moves the mail in and lets the site in from now on; undo puts it back", async () => {
    await arm();
    const m = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    const res = await api(`/api/firewall/aliases/${ALIAS_ID}/senders`, { method: "POST", body: { domain: "leaky.example", decision: "allow" } });
    expect(await res.json()).toEqual({ domain: "leaky.example", moved: 1 });
    expect(await inboxIds()).toContain(m.id);
    const next = await deliver({ from: "other@news.leaky.example", subject: "again" });
    expect(next.firewall_hold).toBeNull();

    const undo = await api(`/api/firewall/aliases/${ALIAS_ID}/senders/undo`, { method: "POST", body: { domain: "leaky.example" } });
    expect(((await undo.json()) as { moved: number }).moved).toBe(1);
    expect(await inboxIds()).not.toContain(m.id);
    expect((await listLeakLanes(DB)).totalHeld).toBe(1);
  });

  it("block on this alias sends the mail to Trash (never deletes); a code from that site still comes in", async () => {
    await arm();
    const m = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    await api(`/api/firewall/aliases/${ALIAS_ID}/senders`, { method: "POST", body: { domain: "leaky.example", decision: "block" } });
    const row = await DB.prepare(`SELECT firewall_hold, trashed_at FROM messages WHERE id = ?1`).bind(m.id).first<{ firewall_hold: string; trashed_at: string | null }>();
    expect(row!.firewall_hold).toBe("blocked");
    expect(row!.trashed_at).not.toBeNull();
    const next = await deliver({ from: "promo@leaky.example", subject: "again" });
    expect(next.firewall_hold).toBe("blocked");
    expect(next.trashed_at).not.toBeNull();
    const otp = await deliver({ from: "auth@leaky.example", subject: "Code", body: "Your one-time code is 771204." });
    expect(otp.firewall_hold).toBeNull();
    expect(otp.trashed_at).toBeNull();
    // Undo brings both trashed messages back to the lane.
    await api(`/api/firewall/aliases/${ALIAS_ID}/senders/undo`, { method: "POST", body: { domain: "leaky.example" } });
    expect((await listLeakLanes(DB)).totalHeld).toBe(2);
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM messages`).first("n")).toBe(3);
  });

  it("replying to a held stranger lets their mail in (they are a correspondent now)", async () => {
    await arm();
    const m = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    const { releaseHeldFrom } = await import("../../src/db/screener");
    await releaseHeldFrom(DB, ["promo@leaky.example"]);
    const row = await DB.prepare(`SELECT screener_state, firewall_hold FROM messages WHERE id = ?1`).bind(m.id).first();
    expect(row).toEqual({ screener_state: null, firewall_hold: "released" });
  });
});

describe("Alias Firewall: burn & replace", () => {
  it("burns the alias (SMTP reject), creates a replacement that knows its owners, lists the sites to update", async () => {
    await arm();
    await api(`/api/firewall/aliases/${ALIAS_ID}`, { method: "PUT", body: { madeFor: "https://www.shop.example/account" } });
    const held = await deliver({ from: "promo@leaky.example", subject: "50% off" });
    const res = await api(`/api/firewall/aliases/${ALIAS_ID}/burn`, { method: "POST", body: {} });
    expect(res.status).toBe(200);
    const burn = (await res.json()) as {
      burned: { id: string; address: string };
      replacement: { id: string; address: string };
      sitesToUpdate: string[];
      held: number;
    };
    expect(burn.burned.address).toBe(ALIAS);
    expect(burn.replacement.address).toMatch(/^shop-[a-z0-9]{6}@fw\.example$/);
    expect(burn.sitesToUpdate).toEqual(["shop.example"]);
    expect(burn.held).toBe(1);

    // The old alias is refused at SMTP; nothing is stored. Its mail (held included) is kept.
    const status = await DB.prepare(`SELECT status FROM aliases WHERE id = ?1`).bind(ALIAS_ID).first("status");
    expect(status).toBe("DISABLED");
    let rejected = "";
    const bytes = mime({ from: "promo@leaky.example", to: ALIAS, subject: "after burn" });
    const staged = await stageEmail(
      {
        from: "promo@leaky.example",
        to: ALIAS,
        headers: new Headers(),
        raw: new Response(bytes).body as ReadableStream<Uint8Array>,
        rawSize: bytes.byteLength,
        setReject(reason: string) {
          rejected = reason;
        },
      },
      TEST_ENV,
      DB,
      BUCKET,
    );
    expect(staged.status).toBe("rejected");
    expect(rejected).toBe("no mailbox for this address");
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE id = ?1`).bind(held.id).first("n")).toBe(1);

    // The replacement is armed with the rightful senders and carries the label.
    const fresh = (await (await api(`/api/firewall/aliases/${burn.replacement.id}`)).json()) as {
      state: string;
      madeFor: string | null;
      replaces: { address: string } | null;
      senders: { domain: string; status: string }[];
    };
    expect(fresh.state).toBe("armed");
    expect(fresh.madeFor).toBe("shop.example");
    expect(fresh.replaces?.address).toBe(ALIAS);
    expect(fresh.senders.every((s) => s.status === "owner")).toBe(true);
    const label = await DB.prepare(`SELECT label FROM aliases WHERE id = ?1`).bind(burn.replacement.id).first("label");
    expect(label).toBe("Shop");
    const ok = await deliver({ from: "hello@shop.example", subject: "Welcome back", to: burn.replacement.address });
    const leak = await deliver({ from: "promo@leaky.example", subject: "again", to: burn.replacement.address });
    expect(ok.firewall_hold).toBeNull();
    expect(leak.firewall_hold).toBe("held");

    // Burning twice is refused; unburn restores receiving.
    expect((await api(`/api/firewall/aliases/${ALIAS_ID}/burn`, { method: "POST", body: {} })).status).toBe(409);
    const un = await api(`/api/firewall/aliases/${ALIAS_ID}/unburn`, { method: "POST", body: {} });
    expect(await un.json()).toEqual({ restored: true });
    expect(await DB.prepare(`SELECT status FROM aliases WHERE id = ?1`).bind(ALIAS_ID).first("status")).toBe("ACTIVE");
  });

  it("the alias summaries list scores for the alias list", async () => {
    await arm();
    await deliver({ from: "promo@leaky.example", subject: "50% off" });
    const res = (await (await api("/api/firewall/aliases")).json()) as { items: { aliasId: string; state: string; score: { leaks: number } }[] };
    expect(res.items).toEqual([expect.objectContaining({ aliasId: ALIAS_ID, state: "armed", score: expect.objectContaining({ leaks: 1, held: 1 }) })]);
  });

  it("refuses a made-for that is not a site, and the HIBP check is a stub", async () => {
    const bad = await api(`/api/firewall/aliases/${ALIAS_ID}`, { method: "PUT", body: { madeFor: "not a domain" } });
    expect(bad.status).toBe(400);
    const hibp = await api(`/api/firewall/aliases/${ALIAS_ID}/breaches`);
    expect(await hibp.json()).toEqual({ status: "not_configured", provider: "hibp", breaches: [] });
  });

  it("every /api/firewall route requires the signed-in owner, and mutations the CSRF header", async () => {
    const prodEnv = { ...TEST_ENV, DEV_AUTH_BYPASS: "false", ENVIRONMENT: "production" } as unknown as Env;
    for (const [method, path] of [
      ["GET", "/api/firewall/aliases"],
      ["GET", "/api/firewall/lanes"],
      ["GET", `/api/firewall/aliases/${ALIAS_ID}`],
      ["POST", `/api/firewall/aliases/${ALIAS_ID}/burn`],
    ] as const) {
      const res = await worker.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: { origin: "http://localhost", "content-type": "application/json", "x-mailvault": "1" },
          body: method === "GET" ? undefined : "{}",
        }),
        prodEnv,
        CTX,
      );
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
    const noCsrf = await worker.fetch(
      new Request(`http://localhost/api/firewall/aliases/${ALIAS_ID}/burn`, {
        method: "POST",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: "{}",
      }),
      TEST_ENV,
      CTX,
    );
    expect(noCsrf.status).toBe(403);
    expect(await DB.prepare(`SELECT status FROM aliases WHERE id = ?1`).bind(ALIAS_ID).first("status")).toBe("ACTIVE");
  });
});

describe("migration 0051 backfill", () => {
  it("records every domain that already wrote to an alias as rightful and arms that alias", async () => {
    const insert = (id: string, from: string | null, envelope: string, extra = "") =>
      DB.prepare(
        `INSERT INTO messages(id,domain_id,alias_id,dedupe_key,header_from,envelope_from,received_at,raw_r2_key,created_at${extra ? "," + extra.split("=")[0] : ""})
         VALUES(?1,?2,?3,?4,?5,?6,'2026-12-01','r-'||?1,'2026-12-01'${extra ? "," + extra.split("=")[1] : ""})`,
      )
        .bind(id, DOMAIN_ID, ALIAS_ID, `k-${id}`, from, envelope)
        .run();
    await insert("h1", '"Shop" <News@Mail.Shop.example>', "bounce@esp.example");
    await insert("h2", null, "Orders@Shop.example");
    await insert("h3", "spam@junk.example", "spam@junk.example", "is_spam=1");
    await insert("h4", "ceo@fake.example", "x@x.example", "auth_verdict='SPOOFED'");
    const sql = readFileSync(new URL("../../migrations/0051_alias_firewall.sql", import.meta.url), "utf8");
    const statements = sql
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => /^INSERT/i.test(s));
    expect(statements).toHaveLength(2);
    for (const s of statements) await DB.prepare(s).run();
    const rows = await DB.prepare(`SELECT domain, status, source FROM alias_senders WHERE alias_id = ?1 ORDER BY domain`).bind(ALIAS_ID).all();
    expect(rows.results).toEqual([
      { domain: "mail.shop.example", status: "owner", source: "history" },
      { domain: "shop.example", status: "owner", source: "history" },
    ]);
    const fw = await DB.prepare(`SELECT learn_until FROM alias_firewall WHERE alias_id = ?1`).bind(ALIAS_ID).first<{ learn_until: string }>();
    expect(Date.parse(fw!.learn_until)).toBeLessThanOrEqual(Date.now());
    // Armed with that history: the shop's own subdomain is not a leak, a stranger is.
    const ok = await deliver({ from: "deals@shop.example", subject: "x" });
    const leak = await deliver({ from: "promo@leaky.example", subject: "y" });
    expect(ok.firewall_hold).toBeNull();
    expect(leak.firewall_hold).toBe("held");
  });
});
