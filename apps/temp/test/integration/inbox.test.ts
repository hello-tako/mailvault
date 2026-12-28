import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Miniflare } from "miniflare";
import { ADMIN, api, eml, openWs, sendEmail, startMf } from "./_mf";

type Budget = { days: { rows_written: number; do_req: number; inboxes: number; mails: number; purge_reserve: number }[] };

async function budget(mf: Miniflare) {
  const r = await api(mf, "/admin/budget", { token: ADMIN });
  const j = (await r.json()) as Budget;
  return j.days[0] ?? { rows_written: 0, do_req: 0, inboxes: 0, mails: 0, purge_reserve: 0 };
}

async function setMode(mf: Miniflare, mode: string | null) {
  const r = await api(mf, "/admin/settings", { method: "POST", token: ADMIN, body: { mode_override: mode } });
  expect(r.status).toBe(200);
}

describe("TempInbox end to end (workerd via Miniflare)", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = await startMf();
  });
  afterAll(async () => {
    await mf.dispose();
  });

  test("create-on-connect → hello, then deliver → live mail frame with OTP + raw; honest row budget + purge reserve", async () => {
    const before = await budget(mf);
    const c = await openWs(mf, "cf=dev&ttl=600&lang=vi");
    const hello = await c.next("hello");
    expect(hello.address).toMatch(/^[a-z]+\.[a-z]+\.[0-9a-z]{6}@(sunbox\.example|mailpop\.test)$/);
    expect(String(hello.token)).toMatch(/^mvt1\./);
    expect(hello.messages).toEqual([]);
    const afterCreate = await budget(mf);
    // workerd bills CREATE TABLE as 2 rows: inbox schema 2 + INSERT 1 + setAlarm 1 (REVIEW.md H2)
    expect(afterCreate.rows_written - before.rows_written).toBe(4);
    expect(afterCreate.purge_reserve - before.purge_reserve).toBe(4);

    const res = await sendEmail(mf, String(hello.address), eml({ to: String(hello.address) }));
    expect(res.status).toBe(200);
    const mail = (await c.next("mail")) as unknown as { m: { otp: { code: string }; raw: string; links: { host: string }[]; auth: { dkim: string } } };
    expect(mail.m.otp.code).toBe("482913");
    expect(mail.m.links[0]!.host).toBe("www.notion.so");
    expect(mail.m.auth.dkim).toBe("pass");
    expect(atob(mail.m.raw)).toContain("Your verification code is 482913");
    const afterMail = await budget(mf);
    // first mail creates the msg table lazily (2) + one INSERT, no index
    expect(afterMail.rows_written - afterCreate.rows_written).toBe(3);
    expect(afterMail.purge_reserve - afterCreate.purge_reserve).toBe(3);
    await sendEmail(mf, String(hello.address), eml({ to: String(hello.address), subject: "second" }));
    await c.next("mail");
    const afterSecond = await budget(mf);
    expect(afterSecond.rows_written - afterMail.rows_written).toBe(1);
    expect(afterSecond.purge_reserve - afterMail.purge_reserve).toBe(1);

    // resume with bearer subprotocol: hello carries the stored summary
    const r2 = await openWs(mf, "", String(hello.token));
    const h2 = await r2.next("hello");
    expect(h2.token).toBeUndefined();
    expect((h2.messages as unknown[]).length).toBe(2);

    // pong is an auto-response
    c.ws.send("ping");
    await c.next("pong");
    c.ws.close(1000);
    r2.ws.close(1000);
  });

  test("REST: list + ETag 304, raw, extend → 409 at cap, claim, delete → 410", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");
    const token = String(hello.token);
    await sendEmail(mf, String(hello.address), eml({ to: String(hello.address), subject: "認証コード 731904" }));
    await c.next("mail");

    const list = await api(mf, "/api/v1/inbox", { token });
    expect(list.status).toBe(200);
    const etag = list.headers.get("etag")!;
    const body = (await list.json()) as { messages: { id: number; otp: { code: string } }[] };
    expect(body.messages[0]!.otp.code).toBe("731904");
    const again = await api(mf, "/api/v1/inbox", { token, headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);

    const raw = await api(mf, `/api/v1/inbox/messages/${body.messages[0]!.id}/raw`, { token });
    expect(raw.headers.get("content-type")).toBe("message/rfc822");
    expect(await raw.text()).toContain("Subject:");

    const bad = await api(mf, "/api/v1/inbox", { token: token.slice(0, -4) + "AAAA" });
    expect(bad.status).toBe(401);

    let status = 200;
    let n = 0;
    while (status === 200 && n < 20) {
      status = (await api(mf, "/api/v1/inbox/extend", { method: "POST", token, body: {} })).status;
      n++;
    }
    expect(status).toBe(409);
    expect(n).toBe(12); // 11 × +10 min fits under the 2 h hard cap from a 10 min start

    const claim = await api(mf, "/api/v1/claim", { method: "POST", token, body: {} });
    const cj = (await claim.json()) as { url: string; path: string };
    // the card is on the MailVault landing: `path` is same-origin there, `url` absolute
    expect(cj.path).toMatch(/^\/register\?src=temp&w=keep&claim=/);
    expect(cj.url).toBe(`https://mailvault.example${cj.path}`);

    expect((await api(mf, "/api/v1/inbox", { method: "DELETE", token })).status).toBe(204);
    expect((await api(mf, "/api/v1/inbox", { token })).status).toBe(410);
    c.ws.close(1000);
  });

  test("alarm expiry: expired frame + close 4410, API 410, later mail rejected", async () => {
    const c = await openWs(mf, "cf=dev&ttl=3");
    const hello = await c.next("hello");
    await c.next("expired", 8000);
    // Miniflare does not surface close frames sent from a hibernated socket to the Node
    // test client; the `expired` frame is what the app acts on. Verify 4410 on staging.
    const closed = await c.waitClose(1000);
    if (closed) expect(closed.code).toBe(4410);
    expect((await api(mf, "/api/v1/inbox", { token: String(hello.token) })).status).toBe(410);
    const res = await sendEmail(mf, String(hello.address), eml({ to: String(hello.address) }));
    expect(await res.text()).toMatch(/reject|No such mailbox/i);
  });

  test("invented / foreign addresses are rejected without any DO request", async () => {
    const before = await budget(mf);
    for (const to of ["mint.otter.7k2q@sunbox.example", "random@sunbox.example", "hi@tungjp.store", "mint.otter.7k2q@unknown.example"]) {
      const res = await sendEmail(mf, to, eml({ to }));
      expect(await res.text()).toMatch(/reject/i);
    }
    const after = await budget(mf);
    expect(after.do_req).toBe(before.do_req);
  });

  // > 2 MiB is covered in test/unit/email-handler.test.ts (Miniflare caps local email at 1 MiB).
  test("bank sender is hidden (no raw, no OTP)", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");

    await sendEmail(
      mf,
      String(hello.address),
      eml({ to: String(hello.address), from: "Vietcombank <otp@info.vietcombank.com.vn>", subject: "Ma OTP 123456", body: "Ma xac thuc cua ban la 123456" }),
    );
    const f = (await c.next("mail")) as unknown as { m: { id: number; hidden: string; otp: unknown; subject: string; raw?: string } };
    expect(f.m.hidden).toBe("bank");
    expect(f.m.otp).toBeNull();
    expect(f.m.subject).toBe("");
    expect(f.m.raw).toBeUndefined();
    expect((await api(mf, `/api/v1/inbox/messages/${f.m.id}/raw`, { token: String(hello.token) })).status).toBe(404);
    c.ws.close(1000);
  });

  test("spoofed mail (dmarc=fail) never shows an OTP", async () => {
    const c = await openWs(mf);
    const hello = await c.next("hello");
    await sendEmail(mf, String(hello.address), eml({ to: String(hello.address), headers: "Authentication-Results: mx.cloudflare.net; spf=fail; dkim=fail; dmarc=fail" }));
    const f = (await c.next("mail")) as unknown as { m: { otp: unknown; spoof: boolean } };
    expect(f.m.spoof).toBe(true);
    expect(f.m.otp).toBeNull();
    c.ws.close(1000);
  });

  test("Turnstile is fail-closed and bad bearer is refused", async () => {
    const c = await openWs(mf, "ttl=600");
    expect((await c.next("error")).code).toBe("turnstile_failed");
    expect((await c.waitClose())?.code).toBe(4403);
    const r = await openWs(mf, "", "mvt1.bm9wZUBzdW5ib3guY2xpY2s.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(["error"]).toContain((await r.next("error")).t);
  });

  test("modes: AMBER caps TTL + extends, RED → busy close 4503, BLACK rejects mail", async () => {
    await setMode(mf, "AMBER");
    const a = await openWs(mf, "cf=dev&ttl=3600");
    const ha = await a.next("hello");
    expect(Number(ha.expiresAt) - Number(ha.createdAt)).toBe(600_000);
    expect(ha.extendsLeft).toBe(1);
    expect((await api(mf, "/api/v1/inbox/extend", { method: "POST", token: String(ha.token), body: {} })).status).toBe(200);
    expect((await api(mf, "/api/v1/inbox/extend", { method: "POST", token: String(ha.token), body: {} })).status).toBe(409);

    await setMode(mf, "RED");
    const r = await openWs(mf);
    const e = await r.next("error");
    expect(e.code).toBe("busy");
    expect(Number(e.resetAt)).toBeGreaterThan(Date.now());
    expect((await r.waitClose())?.code).toBe(4503);
    // live inbox still receives in RED
    await sendEmail(mf, String(ha.address), eml({ to: String(ha.address) }));
    await a.next("mail");

    await setMode(mf, "BLACK");
    const res = await sendEmail(mf, String(ha.address), eml({ to: String(ha.address) }));
    expect(await res.text()).toMatch(/reject/i);
    const st = await api(mf, "/api/v1/status");
    expect(((await st.json()) as { mode: string }).mode).toBe("BLACK");
    await setMode(mf, null);
    a.ws.close(1000);
  });

  test("waitlist: bad email 400, proof-of-work accepted (no Turnstile needed on busy page)", async () => {
    expect((await api(mf, "/api/v1/waitlist", { method: "POST", body: { email: "nope" } })).status).toBe(400);
    const email = "lead@example.com";
    let nonce = 0;
    const enc = new TextEncoder();
    const day = new Date().toISOString().slice(0, 10);
    // an undated (old-format) solution is refused: PoW is bound to the UTC day
    let stale = 0;
    while (!Buffer.from(await crypto.subtle.digest("SHA-256", enc.encode(`${email}|${stale}`))).toString("hex").startsWith("0000")) stale++;
    const staleOk = Buffer.from(await crypto.subtle.digest("SHA-256", enc.encode(`${day}|${email}|${stale}`))).toString("hex").startsWith("0000");
    if (!staleOk) expect((await api(mf, "/api/v1/waitlist", { method: "POST", body: { email, pow: String(stale) } })).status).toBe(403);
    for (;;) {
      const h = Buffer.from(await crypto.subtle.digest("SHA-256", enc.encode(`${day}|${email}|${nonce}`))).toString("hex");
      if (h.startsWith("0000")) break;
      nonce++;
    }
    const ok = await api(mf, "/api/v1/waitlist", { method: "POST", body: { email, lang: "vi", source: "busy", marketing: false, pow: String(nonce) } });
    expect(ok.status).toBe(202);
    const list = await api(mf, "/admin/waitlist", { token: ADMIN });
    const rows = (await list.json()) as { email: string; marketing: number }[];
    expect(rows.find((r) => r.email === email)?.marketing).toBe(0);
  });

  test("admin refuses the owner's real domains for the pool; cron computes mode from usage", async () => {
    for (const d of ["tungjp.store", "mail.tungjp.store", "tung.codes", "x.omnipos.tech"]) {
      const r = await api(mf, "/admin/domains", { method: "POST", token: ADMIN, body: { domain: d } });
      expect(r.status).toBe(403);
    }
    expect((await api(mf, "/admin/domains", { method: "POST", token: ADMIN, body: { domain: "sunbox.example" } })).status).toBe(201);
    expect((await api(mf, "/admin/budget")).status).toBe(401);

    const db = await mf.getD1Database("TEMP_DB");
    const day = new Date().toISOString().slice(0, 10);
    await db.prepare("UPDATE budget_day SET rows_written = 85000 WHERE day = ?").bind(day).run();
    const r = await mf.dispatchFetch("http://temp.test/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*");
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 300));
    const mode = await db.prepare("SELECT v FROM settings WHERE k = 'mode'").first<{ v: string }>();
    expect(mode?.v).toBe("RED");
    await db.prepare("UPDATE budget_day SET rows_written = 0 WHERE day = ?").bind(day).run();
    await db.prepare("DELETE FROM settings WHERE k = 'mode'").run();
  });
});

describe("per-inbox caps", () => {
  test("31st message is rejected (30 per anonymous inbox)", async () => {
    const mf = await startMf({}, { mailLimit: 1000 });
    try {
      const c = await openWs(mf);
      const hello = await c.next("hello");
      for (let i = 0; i < 30; i++) {
        const r = await sendEmail(mf, String(hello.address), eml({ to: String(hello.address), body: `hello ${i}` }));
        expect(await r.text()).not.toMatch(/reject/i);
      }
      const r = await sendEmail(mf, String(hello.address), eml({ to: String(hello.address) }));
      expect(await r.text()).toMatch(/reject/i);
      c.ws.close(1000);
    } finally {
      await mf.dispose();
    }
  });
});
