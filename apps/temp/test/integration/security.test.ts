import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Miniflare } from "miniflare";
import { ADDR_KEY, ADMIN, api, eml, openWs, sendEmail, startMf } from "./_mf";
import { generateAddress } from "../../src/ingest/address";
import { mintToken } from "../../src/token";
import { LIMITS } from "../../src/config";

/** Findings from REVIEW.md, each pinned by a test (H = high, M = medium, L = low). */

async function budget(mf: Miniflare) {
  const j = (await (await api(mf, "/admin/budget", { token: ADMIN })).json()) as { days: { do_req: number }[] };
  return j.days[0] ?? { do_req: 0 };
}

describe("REVIEW.md fixes (workerd via Miniflare)", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf();
  });
  afterAll(async () => {
    await mf.dispose();
  });

  test("H1: a well-formed token for an invented address never reaches a Durable Object", async () => {
    const before = await budget(mf);
    const forged = mintToken("mint.otter.7xk2q9@sunbox.example").token; // bad HMAC
    const ws = await openWs(mf, "", forged);
    expect((await ws.next("error")).code).toBe("unauthorized");
    expect((await ws.waitClose())?.code).toBe(4401);
    expect((await api(mf, "/api/v1/inbox", { token: forged })).status).toBe(401);
    expect((await api(mf, "/api/v1/inbox/messages/1/raw", { token: forged })).status).toBe(401);
    expect((await api(mf, "/api/v1/inbox/extend", { method: "POST", token: forged, body: {} })).status).toBe(401);
    // a token whose address is genuine but older than hard cap + grace → 410 without a DO
    const old = await generateAddress(ADDR_KEY, "sunbox.example", Date.now() - 4 * 3_600_000);
    const stale = await openWs(mf, "", mintToken(old.address).token);
    expect((await stale.next("error")).code).toBe("inbox_expired");
    expect((await stale.waitClose())?.code).toBe(4410);
    const after = await budget(mf);
    expect(after.do_req).toBe(before.do_req);
  });

  test("H1: a genuine address with a wrong secret is still refused by the DO", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");
    const wrong = mintToken(String(hello.address)).token; // right address, fresh random secret
    expect((await api(mf, "/api/v1/inbox", { token: wrong })).status).toBe(401);
    c.ws.close(1000);
  });

  test("M1: addresses carry 2 random chars, so the same words in the same hour differ", async () => {
    const now = Date.now();
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) seen.add((await generateAddress(ADDR_KEY, "sunbox.example", now)).address);
    // 400 draws from 25,600 word pairs alone would collide with ~95 % probability
    expect(seen.size).toBe(400);
  });

  test("M2: replace travels in a subprotocol and purges the old inbox; ?replace= is ignored", async () => {
    const a = await openWs(mf);
    const ha = await a.next("hello");
    const oldToken = String(ha.token);
    a.ws.close(1000);

    const viaQuery = await openWs(mf, `cf=dev&replace=${encodeURIComponent(oldToken)}`);
    await viaQuery.next("hello");
    expect((await api(mf, "/api/v1/inbox", { token: oldToken })).status).toBe(200);
    viaQuery.ws.close(1000);

    const b = await openWs(mf, "cf=dev", undefined, `replace.${oldToken}`);
    const hb = await b.next("hello");
    expect(hb.address).not.toBe(ha.address);
    expect((await api(mf, "/api/v1/inbox", { token: oldToken })).status).toBe(410);
    b.ws.close(1000);
  });

  test("M5: a socket that floods app frames is closed with 4429", async () => {
    const c = await openWs(mf);
    await c.next("hello");
    for (let i = 0; i < LIMITS.wsFrameCap + 5; i++) c.ws.send(JSON.stringify({ t: "ev", e: [["otp_copied", "x"]] }));
    expect((await c.waitClose(4000))?.code).toBe(4429);
  });

  test("M4: the waitlist stops at the daily ceiling with busy + resetAt", async () => {
    const db = await mf.getD1Database("TEMP_DB");
    const day = new Date().toISOString().slice(0, 10);
    await db.prepare("INSERT INTO budget_day (day, waitlist) VALUES (?, 3000) ON CONFLICT(day) DO UPDATE SET waitlist = 3000").bind(day).run();
    const r = await api(mf, "/api/v1/waitlist", { method: "POST", body: { email: "cap@example.com", turnstile: "dev" } });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { resetAt: number } }).error.resetAt).toBeGreaterThan(Date.now());
    await db.prepare("UPDATE budget_day SET waitlist = 0 WHERE day = ?").bind(day).run();
    expect((await api(mf, "/api/v1/waitlist", { method: "POST", body: { email: "cap@example.com", turnstile: "dev" } })).status).toBe(202);
  });

  test("M6: a parked purge (alarm failed) is re-driven by the cron and deletes the inbox", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");
    await sendEmail(mf, String(hello.address), eml({ to: String(hello.address) }));
    await c.next("mail");
    const db = await mf.getD1Database("TEMP_DB");
    await db.prepare("INSERT INTO purge_retry (address, due_at, tries) VALUES (?, 0, 0)").bind(String(hello.address)).run();
    const r = await mf.dispatchFetch("http://temp.test/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*");
    expect(r.status).toBe(200);
    await expect.poll(async () => (await api(mf, "/api/v1/inbox", { token: String(hello.token) })).status, { timeout: 5000 }).toBe(410);
    await expect.poll(async () => (await db.prepare("SELECT count(*) AS n FROM purge_retry").first<{ n: number }>())?.n, { timeout: 5000 }).toBe(0);
  });

  test("L2: raw mail is served as a download that the browser will not sniff or render", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");
    await sendEmail(mf, String(hello.address), eml({ to: String(hello.address), body: "<script>alert(1)</script>" }));
    const m = (await c.next("mail")) as unknown as { m: { id: number } };
    const raw = await api(mf, `/api/v1/inbox/messages/${m.m.id}/raw`, { token: String(hello.token) });
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
    expect(raw.headers.get("content-disposition")).toBe("attachment");
    expect(raw.headers.get("content-security-policy")).toMatch(/sandbox/);
    c.ws.close(1000);
  });
});

describe("L4: production never treats reserved placeholder domains as a pool", () => {
  test("mail to a valid-HMAC address on sunbox.example is refused when ENVIRONMENT=production", async () => {
    const mf = await startMf({
      ENVIRONMENT: "production",
      POOL_DOMAINS: "sunbox.example",
      IP_SALT: "prod-like-ip-salt-0123456789",
      CLAIM_SECRET: "prod-like-claim-secret-012345",
    });
    try {
      const g = await generateAddress(ADDR_KEY, "sunbox.example");
      const res = await sendEmail(mf, g.address, eml({ to: g.address }));
      expect(await res.text()).toMatch(/reject/i);
      // and inbox creation fails closed (no Turnstile secret in production)
      const c = await openWs(mf, "cf=dev");
      expect((await c.next("error")).code).toBe("turnstile_failed");
      const admin = await api(mf, "/admin/domains", { method: "POST", token: ADMIN, body: { domain: "pool.example" } });
      expect(admin.status).toBe(400);
    } finally {
      await mf.dispose();
    }
  });
});
