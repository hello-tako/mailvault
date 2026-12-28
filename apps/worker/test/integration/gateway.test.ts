import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { newId } from "../../src/lib/util";
import { signRequest } from "../../src/gateway/signing";
import { generateAppPassword, normalizeAppPassword } from "../../src/gateway/app-passwords";
import { getTestBindings, type TestBindings } from "./_mf";

/*
 * The gateway API end to end, through the Worker's own fetch handler: a signed request is the
 * only way in, an app password opens exactly one alias, UIDs are stable and never reused, and
 * flags/moves write the same columns the web app reads.
 */

const SECRET = "test-gateway-secret-0123456789abcdef0123456789";
const ALIAS = "phone-a1@gw.example";
const OTHER = "other-b2@gw.example";
let bindings: TestBindings;
let ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;
let aliasId = "";
let otherAliasId = "";
const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function gw(path: string, body?: unknown, opts: { raw?: Uint8Array; secret?: string; nonce?: string } = {}) {
  const url = new URL(`http://localhost${path}`);
  const method = body === undefined && !opts.raw ? "GET" : "POST";
  const payload = opts.raw ?? (body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body)));
  const sig = await signRequest(opts.secret ?? SECRET, method, url, payload, undefined, opts.nonce);
  const res = await worker.fetch(
    new Request(url, {
      method,
      body: method === "GET" ? undefined : payload,
      headers: {
        "x-mv-gw-timestamp": sig.timestamp,
        "x-mv-gw-nonce": sig.nonce,
        "x-mv-gw-signature": sig.signature,
        "content-type": opts.raw ? "message/rfc822" : "application/json",
      },
    }),
    ENV,
    CTX,
  );
  return res;
}

function api(path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: {
        origin: "http://localhost",
        "x-mailvault": "1",
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    }),
    ENV,
    CTX,
  );
}

async function deliver(to: string, subject: string, at = new Date()) {
  const raw = new TextEncoder().encode(
    [
      `From: Shop <news@shop.example>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${at.toUTCString()}`,
      `Message-ID: <${newId()}@shop.example>`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Body of ${subject}`,
      "",
    ].join("\r\n"),
  );
  const res = await ingestEmail(
    {
      from: "news@shop.example",
      to,
      headers: new Headers(),
      raw: new Response(raw).body as ReadableStream<Uint8Array>,
      rawSize: raw.byteLength,
      setReject: () => {},
    },
    ENV,
    DB,
    BUCKET,
  );
  expect(res.status).toBe("stored");
  return (res as { messageId: string }).messageId;
}

async function createPassword(forAlias = aliasId, scopes?: string[]) {
  const res = await api("/api/gateway/app-passwords", {
    method: "POST",
    body: JSON.stringify({ aliasId: forAlias, label: "iPhone", ...(scopes ? { scopes } : {}) }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { password: { id: string; hint: string }; secret: string };
}

async function login(username: string, password: string, proto: "imap" | "smtp" = "imap", ip = "198.51.100.7") {
  return gw("/gw/v1/auth", { username, password, proto, remoteIp: ip, client: "test" });
}

beforeAll(async () => {
  bindings = await getTestBindings();
  ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
  ENV.GATEWAY_SHARED_SECRET = SECRET;
  ENV.EMAIL = {
    send: async () => ({ messageId: `<wire-${newId()}@gw.example>` }),
  } as unknown as SendEmail;
});

afterAll(async () => {
  await bindings?.dispose();
});

beforeEach(async () => {
  for (const t of [
    "imap_uids",
    "imap_mailboxes",
    "imap_message_flags",
    "gateway_app_passwords",
    "gateway_auth_events",
    "gateway_nonces",
    "message_labels",
    "labels",
    "outbound_jobs",
    "messages",
    "messages_fts",
    "aliases",
    "domains",
  ]) {
    await DB.prepare(`DELETE FROM ${t}`).run();
  }
  const domainId = newId();
  aliasId = newId();
  otherAliasId = newId();
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'gw.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'phone-a1', ?3, 'ACTIVE'), (?4, ?2, 'other-b2', ?5, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, ALIAS, otherAliasId, OTHER)
    .run();
});

describe("signing", () => {
  it("refuses unsigned, mis-signed and replayed requests", async () => {
    const unsigned = await worker.fetch(new Request("http://localhost/gw/v1/health"), ENV, CTX);
    expect(unsigned.status).toBe(401);
    expect((await gw("/gw/v1/health", undefined, { secret: "x".repeat(40) })).status).toBe(401);
    expect((await gw("/gw/v1/health")).status).toBe(200);

    const { password } = await createPassword();
    const body = { aliasId, passwordId: password.id, mailbox: "INBOX", uids: [1], mode: "add", flags: 1 };
    const nonce = "replay-nonce-0123456789";
    expect((await gw("/gw/v1/messages/store", body, { nonce })).status).toBe(200);
    expect((await gw("/gw/v1/messages/store", body, { nonce })).status).toBe(409);
  });

  it("answers 503 when no secret is configured", async () => {
    const saved = ENV.GATEWAY_SHARED_SECRET;
    ENV.GATEWAY_SHARED_SECRET = undefined;
    try {
      expect((await gw("/gw/v1/health")).status).toBe(503);
    } finally {
      ENV.GATEWAY_SHARED_SECRET = saved;
    }
  });

  it("serves /gw/ only on the gateway host once GATEWAY_ORIGIN is set", async () => {
    ENV.GATEWAY_ORIGIN = "https://mvgw.example";
    try {
      expect((await gw("/gw/v1/health")).status).toBe(404);
    } finally {
      ENV.GATEWAY_ORIGIN = undefined;
    }
  });
});

describe("app passwords", () => {
  it("are shown once, hashed at rest, and open only their own alias", async () => {
    const created = await createPassword();
    expect(created.secret).toMatch(/^[a-z]{4} [a-z]{4} [a-z]{4} [a-z]{4}$/);
    const stored = await DB.prepare(`SELECT secret_hash, hint FROM gateway_app_passwords`).first<{
      secret_hash: string;
      hint: string;
    }>();
    expect(stored!.secret_hash).not.toContain(normalizeAppPassword(created.secret));
    expect(stored!.hint).toBe(normalizeAppPassword(created.secret).slice(-4));

    const list = (await (await api("/api/gateway/app-passwords")).json()) as { passwords: unknown[] };
    expect(JSON.stringify(list)).not.toContain(normalizeAppPassword(created.secret));

    const ok = await login(ALIAS, created.secret.toUpperCase());
    expect(ok.status).toBe(200);
    const id = ((await ok.json()) as { identity: { aliasId: string } }).identity;
    expect(id.aliasId).toBe(aliasId);

    expect((await login(OTHER, created.secret)).status).toBe(401);
    expect((await login(ALIAS, generateAppPassword())).status).toBe(401);
  });

  it("stop working the moment they are revoked, including for a live session", async () => {
    const created = await createPassword();
    const sess = { aliasId, passwordId: created.password.id };
    expect((await gw("/gw/v1/mailboxes", sess)).status).toBe(200);
    expect((await api(`/api/gateway/app-passwords/${created.password.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await gw("/gw/v1/mailboxes", sess)).status).toBe(401);
    expect((await login(ALIAS, created.secret)).status).toBe(401);
  });

  it("respect their scopes", async () => {
    const created = await createPassword(aliasId, ["imap"]);
    expect((await login(ALIAS, created.secret, "imap")).status).toBe(200);
    expect((await login(ALIAS, created.secret, "smtp")).status).toBe(401);
  });

  it("lock a username out after repeated failures and audit every attempt", async () => {
    const created = await createPassword();
    for (let i = 0; i < 10; i += 1) await login(ALIAS, "wrongwrongwrongw", "imap", `203.0.113.${i}`);
    const locked = await login(ALIAS, created.secret);
    expect(locked.status).toBe(401);
    expect(((await locked.json()) as { outcome: string }).outcome).toBe("locked");
    const audit = (await (await api("/api/gateway/audit")).json()) as { events: Array<{ outcome: string }> };
    expect(audit.events.filter((e) => e.outcome === "bad_password")).toHaveLength(10);
    expect(audit.events[0]!.outcome).toBe("locked");
  });
});

describe("mailboxes and UIDs", () => {
  it("lists the special-use mailboxes and labels, and keeps the other alias's mail out", async () => {
    const { password } = await createPassword();
    await deliver(ALIAS, "One");
    await deliver(OTHER, "Not yours");
    await DB.prepare(`INSERT INTO labels (id, name, slug, color, created_at, updated_at) VALUES ('lab1', 'Hóa đơn', 'hoa-don', '#000000', 'x', 'x')`).run();
    const res = (await (await gw("/gw/v1/mailboxes", { aliasId, passwordId: password.id })).json()) as {
      mailboxes: Array<{ key: string; name: string; specialUse: string | null; messages: number; unseen: number }>;
    };
    const byKey = Object.fromEntries(res.mailboxes.map((m) => [m.key, m]));
    expect(Object.keys(byKey)).toEqual(["INBOX", "Sent", "Archive", "Trash", "Junk", "label:lab1"]);
    expect(byKey["Sent"]!.specialUse).toBe("\\Sent");
    expect(byKey["label:lab1"]!.name).toBe("Labels/Hóa đơn");
    expect(byKey["INBOX"]!.messages).toBe(1);
    expect(byKey["INBOX"]!.unseen).toBe(1);
  });

  it("assigns increasing UIDs, never reuses one, and keeps uidvalidity fixed", async () => {
    const { password } = await createPassword();
    const sess = { aliasId, passwordId: password.id };
    const m1 = await deliver(ALIAS, "First", new Date(Date.now() - 60_000));
    await deliver(ALIAS, "Second");
    const sel1 = (await (await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX" })).json()) as {
      uidvalidity: number;
      uidnext: number;
      entries: Array<[number, number]>;
    };
    expect(sel1.entries.map((e) => e[0])).toEqual([1, 2]);
    expect(sel1.uidnext).toBe(3);

    // Archive the first in the web app, bring it back: it returns with a fresh UID.
    await DB.prepare(`UPDATE messages SET archived = 1 WHERE id = ?`).bind(m1).run();
    const sel2 = (await (await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX", force: true })).json()) as typeof sel1;
    expect(sel2.entries.map((e) => e[0])).toEqual([2]);
    await DB.prepare(`UPDATE messages SET archived = 0 WHERE id = ?`).bind(m1).run();
    const sel3 = (await (await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX", force: true })).json()) as typeof sel1;
    expect(sel3.entries.map((e) => e[0])).toEqual([2, 3]);
    expect(sel3.uidvalidity).toBe(sel1.uidvalidity);
    expect(sel3.uidnext).toBe(4);
  });

  it("serves the raw message only for a UID in this alias's mailbox", async () => {
    const { password } = await createPassword();
    await deliver(ALIAS, "Raw me");
    const sess = { aliasId, passwordId: password.id };
    await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX" });
    const raw = await gw("/gw/v1/messages/raw", { ...sess, mailbox: "INBOX", uid: 1 });
    expect(raw.status).toBe(200);
    expect(await raw.text()).toContain("Subject: Raw me");
    expect((await gw("/gw/v1/messages/raw", { ...sess, mailbox: "INBOX", uid: 99 })).status).toBe(404);
  });
});

describe("flags, moves and expunge write MailVault's own state", () => {
  async function setup() {
    const { password } = await createPassword();
    const sess = { aliasId, passwordId: password.id };
    const id = await deliver(ALIAS, "Flag me");
    await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX" });
    return { sess, id };
  }

  it("\\Seen and \\Flagged are is_read and starred; \\Answered persists for every device", async () => {
    const { sess, id } = await setup();
    const res = (await (
      await gw("/gw/v1/messages/store", { ...sess, mailbox: "INBOX", uids: [1], mode: "add", flags: 1 | 2 | 4 })
    ).json()) as { flags: Array<[number, number]> };
    expect(res.flags).toEqual([[1, 7]]);
    const row = await DB.prepare(`SELECT is_read, starred FROM messages WHERE id = ?`).bind(id).first<{ is_read: number; starred: number }>();
    expect(row).toEqual({ is_read: 1, starred: 1 });
    await gw("/gw/v1/messages/store", { ...sess, mailbox: "INBOX", uids: [1], mode: "remove", flags: 1 });
    const after = (await (await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX" })).json()) as {
      entries: Array<[number, number]>;
    };
    expect(after.entries).toEqual([[1, 6]]);
  });

  it("MOVE to Archive archives; MOVE to Trash trashes; COPY to a label labels", async () => {
    const { sess, id } = await setup();
    const moved = (await (
      await gw("/gw/v1/messages/copy", { ...sess, mailbox: "INBOX", target: "Archive", uids: [1], move: true })
    ).json()) as { mapping: Array<[number, number]> };
    expect(moved.mapping).toEqual([[1, 1]]);
    expect((await DB.prepare(`SELECT archived FROM messages WHERE id = ?`).bind(id).first<{ archived: number }>())!.archived).toBe(1);

    await DB.prepare(`INSERT INTO labels (id, name, slug, color, created_at, updated_at) VALUES ('lab2', 'Work', 'work', '#000000', 'x', 'x')`).run();
    await gw("/gw/v1/messages/copy", { ...sess, mailbox: "Archive", target: "label:lab2", uids: [1], move: false });
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM message_labels WHERE message_id = ?`).bind(id).first<{ n: number }>()).toEqual({ n: 1 });

    await gw("/gw/v1/messages/copy", { ...sess, mailbox: "Archive", target: "Trash", uids: [1], move: true });
    const trashed = await DB.prepare(`SELECT trashed_at FROM messages WHERE id = ?`).bind(id).first<{ trashed_at: string | null }>();
    expect(trashed!.trashed_at).not.toBeNull();
  });

  it("refuses to put received mail in Sent", async () => {
    const { sess } = await setup();
    const res = await gw("/gw/v1/messages/copy", { ...sess, mailbox: "INBOX", target: "Sent", uids: [1], move: true });
    expect(res.status).toBe(409);
  });

  it("EXPUNGE moves \\Deleted mail to Trash, and Trash refuses permanent deletion by default", async () => {
    const { sess, id } = await setup();
    await gw("/gw/v1/messages/store", { ...sess, mailbox: "INBOX", uids: [1], mode: "add", flags: 32 });
    const ex = (await (await gw("/gw/v1/messages/expunge", { ...sess, mailbox: "INBOX", uids: null })).json()) as {
      moved: number;
    };
    expect(ex.moved).toBe(1);
    const sel = (await (await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "Trash" })).json()) as {
      entries: Array<[number, number]>;
    };
    expect(sel.entries).toHaveLength(1);
    const uid = sel.entries[0]![0];
    await gw("/gw/v1/messages/store", { ...sess, mailbox: "Trash", uids: [uid], mode: "add", flags: 32 });
    const refused = await gw("/gw/v1/messages/expunge", { ...sess, mailbox: "Trash", uids: null });
    expect(refused.status).toBe(409);
    expect(await DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE id = ?`).bind(id).first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("SEARCH evaluates flags, text and uid ranges", async () => {
    const { sess } = await setup();
    await deliver(ALIAS, "Invoice 2026");
    await gw("/gw/v1/mailbox/select", { ...sess, mailbox: "INBOX" });
    const s = async (query: unknown) =>
      ((await (await gw("/gw/v1/messages/search", { ...sess, mailbox: "INBOX", query })).json()) as { uids: number[] }).uids;
    expect(await s({ op: "all" })).toEqual([1, 2]);
    expect(await s({ op: "text", field: "subject", value: "invoice" })).toEqual([2]);
    expect(await s({ op: "flag", flag: "seen", not: true })).toEqual([1, 2]);
    expect(await s({ op: "uid", ranges: [[2, 2]] })).toEqual([2]);
    expect(await s({ op: "not", node: { op: "text", field: "from", value: "shop.example" } })).toEqual([]);
  });
});

describe("submission", () => {
  function message(from: string, to: string, extra = "") {
    return new TextEncoder().encode(
      [`From: Me <${from}>`, `To: ${to}`, `Subject: Hello from my phone`, extra, "Content-Type: text/plain; charset=utf-8", "", "Hi!", ""]
        .filter((l, i) => l !== "" || i > 3)
        .join("\r\n"),
    );
  }

  it("sends as the alias and files the copy in Sent", async () => {
    const { password } = await createPassword();
    const q = new URLSearchParams({ aliasId, passwordId: password.id, mailFrom: ALIAS });
    q.append("rcpt", "friend@example.net");
    q.append("rcpt", "hidden@example.net");
    const res = await gw(`/gw/v1/submit?${q}`, undefined, { raw: message(ALIAS, "friend@example.net") });
    expect(res.status).toBe(200);
    const sent = await DB.prepare(`SELECT direction, alias_id FROM messages WHERE direction = 'OUT'`).first<{ alias_id: string }>();
    expect(sent!.alias_id).toBe(aliasId);
    const sel = (await (await gw("/gw/v1/mailbox/select", { aliasId, passwordId: password.id, mailbox: "Sent" })).json()) as {
      entries: unknown[];
    };
    expect(sel.entries).toHaveLength(1);
  });

  it("refuses a From that is not the authenticated alias", async () => {
    const { password } = await createPassword();
    const q = new URLSearchParams({ aliasId, passwordId: password.id, mailFrom: ALIAS });
    q.append("rcpt", "friend@example.net");
    const res = await gw(`/gw/v1/submit?${q}`, undefined, { raw: message(OTHER, "friend@example.net") });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { smtpCode: number }).smtpCode).toBe(550);
    const q2 = new URLSearchParams({ aliasId, passwordId: password.id, mailFrom: OTHER });
    q2.append("rcpt", "friend@example.net");
    expect((await gw(`/gw/v1/submit?${q2}`, undefined, { raw: message(ALIAS, "friend@example.net") })).status).toBe(422);
  });
});
