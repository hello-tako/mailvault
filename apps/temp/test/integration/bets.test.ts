import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Miniflare } from "miniflare";
import { ADMIN, ORIGIN, api, eml, openWs, sendEmail, startMf } from "./_mf";
import { Opener, importInboxPrivate, newInboxKey, type SealedHead } from "../../src/seal";
import { b64urlEncode } from "../../src/crypto";

/**
 * Differentiation bets on the API + email backend (plan/DIFFERENTIATION.md T1, T2, T3, T5),
 * booted in workerd. The UI is the Tempmail card on the MailVault landing (apps/web).
 */

type Day = { rows_written: number; purge_reserve: number; d1_writes: number };
async function budget(mf: Miniflare): Promise<Day> {
  const j = (await (await api(mf, "/admin/budget", { token: ADMIN })).json()) as { days: Day[] };
  return j.days[0] ?? { rows_written: 0, purge_reserve: 0, d1_writes: 0 };
}

async function setMode(mf: Miniflare, mode: string | null) {
  expect((await api(mf, "/admin/settings", { method: "POST", token: ADMIN, body: { mode_override: mode } })).status).toBe(200);
}

/** WS create with explicit headers / cf (ASN) so the network layer can be exercised. */
async function wsCreate(mf: Miniflare, opts: { origin?: string | null; asn?: number; ip?: string; query?: string } = {}) {
  const headers: Record<string, string> = { upgrade: "websocket", "sec-websocket-protocol": "mvtemp.v1" };
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
  if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
  const res = await mf.dispatchFetch(`${ORIGIN}/api/v1/inbox/connect?cf=dev&${opts.query ?? ""}`, {
    headers,
    ...(opts.asn ? { cf: { asn: opts.asn } } : {}),
  } as never);
  const ws = res.webSocket!;
  const frames: { t: string; code?: string; [k: string]: unknown }[] = [];
  let closed: number | null = null;
  ws.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
  ws.addEventListener("close", (e) => (closed = e.code));
  ws.accept();
  const deadline = Date.now() + 4000;
  while (!frames.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  return { first: frames[0]!, close: () => ws.close(1000), closed: () => closed };
}

describe("T1 people-only: CORS allowlist, no keyless create, landing redirect", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf();
  });
  afterAll(() => mf.dispose());

  test("preflight from the landing origin gets CORS headers; a foreign origin gets nothing", async () => {
    const ok = await mf.dispatchFetch(`${ORIGIN}/api/v1/inbox`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "GET" } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(ok.headers.get("access-control-allow-headers")).toMatch(/authorization/);
    const bad = await mf.dispatchFetch(`${ORIGIN}/api/v1/inbox`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    // a real response from the allowlist carries ACAO + Vary
    const st = await api(mf, "/api/v1/status");
    expect(st.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(st.headers.get("vary")).toMatch(/Origin/);
    // any request carrying a foreign Origin is refused
    expect((await mf.dispatchFetch(`${ORIGIN}/api/v1/status`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  test("creating an inbox needs the landing's Origin (no Origin, foreign Origin → 4403)", async () => {
    const none = await wsCreate(mf, { origin: null });
    expect(none.first.code).toBe("forbidden");
    const evil = await wsCreate(mf, { origin: "https://evil.example" });
    expect(evil.first.code).toBe("forbidden");
    const good = await wsCreate(mf);
    expect(good.first.t).toBe("hello");
    good.close();
  });

  test("production: no REST create, apex/root 301 to the landing, /abuse → policy page", async () => {
    const prod = await startMf({ ENVIRONMENT: "production", POOL_DOMAINS: "pool-one.com", IP_SALT: "x".repeat(24), CLAIM_SECRET: "y".repeat(24), MAILVAULT_URL: "https://landing.example" });
    try {
      const r = await prod.dispatchFetch(`${ORIGIN}/api/v1/inboxes`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ turnstile: "dev" }) });
      expect(r.status).toBe(404);
      const root = await prod.dispatchFetch("https://pool-one.com/", { redirect: "manual" });
      expect(root.status).toBe(301);
      expect(root.headers.get("location")).toBe("https://landing.example/");
      const vi = await prod.dispatchFetch("https://pool-one.com/vi/mail-ao-10-phut/", { redirect: "manual" });
      expect(vi.headers.get("location")).toBe("https://landing.example/");
      const abuse = await prod.dispatchFetch("https://pool-one.com/abuse", { redirect: "manual" });
      expect(abuse.headers.get("location")).toBe("https://landing.example/#/temp-policy");
      // /health is the one non-API path that answers itself: 200 JSON, no redirect, no Origin needed.
      for (const path of ["/health", "/api/health"]) {
        const h = await prod.dispatchFetch(`https://pool-one.com${path}`, { redirect: "manual" });
        expect(h.status).toBe(200);
        expect(h.headers.get("content-type")).toMatch(/application\/json/);
        expect(await h.json()).toEqual({ ok: true, service: "mailvault-temp", environment: "production" });
      }
      const post = await prod.dispatchFetch("https://pool-one.com/health", { method: "POST", redirect: "manual" });
      expect(post.status).toBe(405);
    } finally {
      await prod.dispose();
    }
  });
});

describe("T1 network limits: hosting ASNs and /24 prefixes", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf({}, { dcLimit: 2, netLimit: 3 });
  });
  afterAll(() => mf.dispose());

  test("hosting ASN: tight per-ASN budget in GREEN, refused outright once the day leaves GREEN", async () => {
    const a = await wsCreate(mf, { asn: 16509, ip: "203.0.113.10" });
    const b = await wsCreate(mf, { asn: 16509, ip: "198.51.100.20" });
    expect([a.first.t, b.first.t]).toEqual(["hello", "hello"]);
    const c = await wsCreate(mf, { asn: 16509, ip: "192.0.2.30" });
    expect(c.first.code).toBe("network_blocked");
    // a residential ASN is unaffected
    const home = await wsCreate(mf, { asn: 7552, ip: "192.0.2.31" });
    expect(home.first.t).toBe("hello");
    await setMode(mf, "AMBER");
    const d = await wsCreate(mf, { asn: 14061, ip: "192.0.2.32" }); // DigitalOcean, fresh budget
    expect(d.first.code).toBe("network_blocked");
    await setMode(mf, null);
    for (const x of [a, b, home]) x.close();
  });

  test("one /24 can create only a few inboxes a minute, across IPs", async () => {
    const got: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await wsCreate(mf, { asn: 45899, ip: `100.64.7.${i}` });
      got.push(r.first.t === "hello" ? "ok" : String(r.first.code));
      r.close();
    }
    expect(got).toEqual(["ok", "ok", "ok", "rate_limited"]);
  });
});

describe("T3 Sealed Inbox: the DO stores ciphertext only; the browser key opens it", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf();
  });
  afterAll(() => mf.dispose());

  test("create with a public key → mail frame carries only envelopes; head + raw open with the private key; same row budget", async () => {
    const key = await newInboxKey();
    const before = await budget(mf);
    const c = await openWs(mf, `cf=dev&seal=${b64urlEncode(key.publicRaw)}`);
    const hello = await c.next("hello");
    expect(hello.sealed).toBe(true);
    const afterCreate = await budget(mf);
    expect(afterCreate.rows_written - before.rows_written).toBe(4); // same as an unsealed inbox
    const address = String(hello.address);
    await sendEmail(mf, address, eml({ to: address }));
    const f = (await c.next("mail")) as unknown as { m: { subject: string; preview: string; otp: unknown; links: unknown[]; from: { addr: string; name: string | null }; sealed: string; raw: string } };
    // nothing readable on the wire / in storage
    expect(f.m.subject).toBe("");
    expect(f.m.preview).toBe("");
    expect(f.m.otp).toBeNull();
    expect(f.m.links).toEqual([]);
    expect(f.m.from).toEqual({ name: null, addr: "@mail.notion.so" });
    expect(atob(f.m.raw)).not.toContain("482913");
    const afterMail = await budget(mf);
    expect(afterMail.rows_written - afterCreate.rows_written).toBe(3); // msg table 2 + INSERT 1, unchanged

    const op = new Opener(await importInboxPrivate(key.privateJwk), address);
    const head = await op.openJson<SealedHead>("head", Uint8Array.from(atob(f.m.sealed), (ch) => ch.charCodeAt(0)));
    expect(head.otp?.code).toBe("482913");
    expect(head.fromAddr).toBe("notify@mail.notion.so");
    expect(head.links[0]!.host).toBe("www.notion.so");
    const raw = new TextDecoder().decode(await op.open("raw", Uint8Array.from(atob(f.m.raw), (ch) => ch.charCodeAt(0))));
    expect(raw).toContain("Your verification code is 482913");

    // REST raw: ciphertext, marked sealed; resume hello: still sealed summaries
    const token = String(hello.token);
    const r = await api(mf, "/api/v1/inbox/messages/1/raw", { token });
    expect(r.headers.get("x-mvt-sealed")).toBe("1");
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    const body = new Uint8Array(await r.arrayBuffer());
    expect(new TextDecoder().decode(await op.open("raw", body))).toContain("482913");
    const list = (await (await api(mf, "/api/v1/inbox", { token })).json()) as { messages: { subject: string; sealed?: string }[] };
    expect(list.messages[0]!.subject).toBe("");
    expect(list.messages[0]!.sealed).toBeTruthy();

    // a ciphertext bound to this address does not open under another address (AAD)
    const wrong = new Opener(await importInboxPrivate(key.privateJwk), "other@sunbox.example");
    await expect(wrong.open("raw", body)).rejects.toThrow();
    c.ws.close(1000);
  });

  test("bank sender in a sealed inbox: metadata only, nothing to decrypt", async () => {
    const key = await newInboxKey();
    const c = await openWs(mf, `cf=dev&seal=${b64urlEncode(key.publicRaw)}`);
    const hello = await c.next("hello");
    const address = String(hello.address);
    await sendEmail(mf, address, eml({ to: address, from: "VCB <otp@vietcombank.com.vn>", subject: "OTP 112233", body: "Ma OTP 112233", headers: "Authentication-Results: x; dkim=pass header.d=vietcombank.com.vn; dmarc=pass" }));
    const f = (await c.next("mail")) as unknown as { m: { hidden: string; sealed?: string; raw?: string } };
    expect(f.m.hidden).toBe("bank");
    expect(f.m.sealed).toBeUndefined();
    expect(f.m.raw).toBeUndefined();
    c.ws.close(1000);
  });

  test("a malformed public key is refused before any Durable Object is touched", async () => {
    const c = await openWs(mf, `cf=dev&seal=${b64urlEncode(new Uint8Array(65).fill(4))}`);
    expect((await c.next("error")).code).toBe("bad_request");
  });
});

describe("T2 Acceptance Map + T5 way-out signal", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf({ POOL_DOMAINS: "sunbox.example" });
  });
  afterAll(() => mf.dispose());

  test("authenticated deliveries are counted per (site, pool domain); forged ones are not; lookup needs a token", async () => {
    const before = await budget(mf);
    const inboxes = [];
    for (let i = 0; i < 2; i++) {
      const c = await openWs(mf);
      const h = await c.next("hello");
      inboxes.push({ c, address: String(h.address), token: String(h.token) });
    }
    for (const x of inboxes) {
      await sendEmail(mf, x.address, eml({ to: x.address }));
      await x.c.next("mail");
    }
    // second mail from the same sender to the same inbox: a mail, not a new inbox
    await sendEmail(mf, inboxes[0]!.address, eml({ to: inboxes[0]!.address, subject: "again" }));
    await inboxes[0]!.c.next("mail");
    // forged Discord mail (no DKIM/DMARC pass) must not paint the map
    await sendEmail(mf, inboxes[1]!.address, eml({ to: inboxes[1]!.address, from: "Discord <noreply@discord.com>", headers: "Authentication-Results: x; spf=none; dkim=none; dmarc=none" }));
    await inboxes[1]!.c.next("mail");
    // DKIM pass but d= is an unrelated domain and no DMARC: not counted either
    await sendEmail(mf, inboxes[1]!.address, eml({ to: inboxes[1]!.address, from: "Shop <hi@shopee.vn>", headers: "Authentication-Results: x; dkim=pass header.d=sendgrid.net; dmarc=none" }));
    await inboxes[1]!.c.next("mail");

    const tok = inboxes[0]!.token;
    expect((await api(mf, "/api/v1/acceptance?q=notion")).status).toBe(401);
    const j = (await (await api(mf, "/api/v1/acceptance?q=Notion", { token: tok })).json()) as { q: string; sites: { site: string; recommend: string; domains: { domain: string; inboxes: number; mails: number; recency: string }[] }[] };
    expect(j.q).toBe("notion");
    expect(j.sites).toHaveLength(1);
    expect(j.sites[0]!.site).toBe("notion.so");
    expect(j.sites[0]!.recommend).toBe("sunbox.example");
    expect(j.sites[0]!.domains[0]).toMatchObject({ domain: "sunbox.example", inboxes: 2, mails: 3, recency: "6h" });
    // prefix search from 3 chars, and typed URLs normalise to the registrable domain
    expect(((await (await api(mf, "/api/v1/acceptance?q=not", { token: tok })).json()) as { sites: unknown[] }).sites).toHaveLength(1);
    expect(((await (await api(mf, "/api/v1/acceptance?q=https://www.notion.so/signup", { token: tok })).json()) as { q: string }).q).toBe("notion.so");
    for (const q of ["discord", "shopee"]) expect(((await (await api(mf, `/api/v1/acceptance?q=${q}`, { token: tok })).json()) as { sites: unknown[] }).sites).toEqual([]);

    // the writes were metered from D1's own rows_written
    const after = await budget(mf);
    expect(after.d1_writes - before.d1_writes).toBeGreaterThanOrEqual(1);

    // T5: "this site refused my address" is one negative signal, deduplicated per inbox+site
    for (let i = 0; i < 3; i++) expect((await api(mf, "/api/v1/rejected", { method: "POST", token: inboxes[1]!.token, body: { site: "https://notion.so/login" } })).status).toBe(202);
    expect((await api(mf, "/api/v1/rejected", { method: "POST", token: inboxes[1]!.token, body: { site: "not a site" } })).status).toBe(400);
    await api(mf, "/api/v1/status"); // a request → dev flush
    await new Promise((res) => setTimeout(res, 300));
    const k = (await (await api(mf, "/api/v1/acceptance?q=notion.so", { token: tok })).json()) as { sites: { domains: { rejected: number }[] }[] };
    expect(k.sites[0]!.domains[0]!.rejected).toBe(1);
    for (const x of inboxes) x.c.ws.close(1000);
  });

  test("cron retention deletes acceptance rows older than 8 days", async () => {
    const db = await mf.getD1Database("TEMP_DB");
    await db.prepare("INSERT INTO acceptance (label, site, domain, day, inboxes, mails, rejected, last_at) VALUES ('old','old.com','sunbox.example','2020-01-01',1,1,0,0)").run();
    const r = await mf.dispatchFetch("http://temp.test/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*");
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 300));
    const left = await db.prepare("SELECT count(*) AS n FROM acceptance WHERE day = '2020-01-01'").first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});
