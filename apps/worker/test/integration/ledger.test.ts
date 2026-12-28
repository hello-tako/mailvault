import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { composeBriefing, parseBriefingSettings, runBriefingTick, runReminderTick } from "../../src/ledger/briefing";
import { sweepLedgerCandidates } from "../../src/ledger/ai";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`http://localhost${path}`, { ...init, headers: { origin: "http://localhost", ...H, ...(init.headers ?? {}) } });
const call = async (path: string, init: RequestInit = {}) => {
  const res = await worker.fetch(req(path, init), TEST_ENV, CTX);
  return { status: res.status, body: (await res.json()) as any };
};

const ALIAS = "shop@ledger.example";
let aliasId = "";

function raw(subject: string, body: string, from: string, id: string, html?: string): Uint8Array {
  const headers = [
    `From: ${from}`,
    `To: ${ALIAS}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@ledger.test>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ];
  const mime = html
    ? [
        ...headers,
        'Content-Type: multipart/alternative; boundary="b1"',
        "",
        "--b1",
        "Content-Type: text/plain; charset=utf-8",
        "",
        body,
        "--b1",
        "Content-Type: text/html; charset=utf-8",
        "",
        html,
        "--b1--",
        "",
      ]
    : [...headers, "Content-Type: text/plain; charset=utf-8", "", body, ""];
  return new TextEncoder().encode(mime.join("\r\n"));
}

async function deliver(subject: string, body: string, from: string, html?: string) {
  const bytes = raw(subject, body, from, crypto.randomUUID(), html);
  const envelopeFrom = /<([^>]+)>/.exec(from)?.[1] ?? from;
  const message = {
    from: envelopeFrom,
    to: ALIAS,
    headers: new Headers(),
    raw: new Response(bytes).body as ReadableStream<Uint8Array>,
    rawSize: bytes.byteLength,
    setReject() {},
  };
  const out = await ingestEmail(message as any, TEST_ENV, DB, BUCKET);
  expect(out.status).toBe("stored");
  return (out as { messageId: string }).messageId;
}

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
  const domainId = crypto.randomUUID();
  aliasId = crypto.randomUUID();
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status)
     VALUES (?1, ?2, 'ledger.example', 'active', 'full', 'READY')`,
  )
    .bind(domainId, `zone-ledger-${domainId.slice(0, 6)}`)
    .run();
  await DB.prepare(`INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'shop', ?3, 'ACTIVE')`)
    .bind(aliasId, domainId, ALIAS)
    .run();
});

beforeEach(async () => {
  await DB.prepare(`DELETE FROM rate_limit_buckets`).run();
});

describe("ledger: ingest → entries → API", () => {
  it("records receipts, orders, subscriptions and trials as mail arrives, and prices nothing it cannot read", async () => {
    const order = await deliver(
      "Xác nhận đơn hàng #241228ABCD",
      "Áo thun 129.000đ\nPhí vận chuyển 30.000đ\nTổng thanh toán: 159.000đ",
      '"Shopee" <info@mail.shopee.vn>',
    );
    await deliver("【領収書】ご利用ありがとうございます", "ご請求額：¥1,490\n月額プラン", '"Netflix" <info@account.netflix.com>');
    await deliver("Your free trial ends in 2 days", "After the trial you will be charged $9.99/month.", '"Spotify" <no-reply@spotify.com>');
    const unpriced = await deliver("Your receipt from Acme", "Thanks! The receipt is attached.", '"Acme" <billing@acme.io>');
    await deliver("Lunch tomorrow?", "Are you free at noon?", '"Linh" <linh@friend.example>');

    const e = await DB.prepare(`SELECT kind, merchant, amount_minor, currency, source FROM ledger_entries WHERE message_id = ?1`)
      .bind(order)
      .first<any>();
    expect(e).toMatchObject({ kind: "order", merchant: "Shopee", amount_minor: 159000, currency: "VND", source: "rule" });
    const n = await DB.prepare(`SELECT COUNT(*) AS c FROM ledger_entries`).first<{ c: number }>();
    expect(Number(n?.c)).toBe(4);
    const cand = await DB.prepare(`SELECT message_id FROM ledger_candidates`).all<{ message_id: string }>();
    expect(cand.results.map((r) => r.message_id)).toEqual([unpriced]);

    const { status, body } = await call("/api/ledger?tz=540");
    expect(status).toBe(200);
    expect(body.totals).toEqual(
      expect.arrayContaining([
        { currency: "VND", amountMinor: 159000 },
        { currency: "JPY", amountMinor: 1490 },
      ]),
    );
    expect(body.merchants.find((m: any) => m.merchant === "Netflix")).toMatchObject({ amountMinor: 1490, count: 1 });
    expect(body.pendingAi).toBe(1);
    const subs = body.subscriptions as any[];
    expect(subs.find((s) => s.merchant === "Spotify")).toMatchObject({ status: "trial", aliasId, aliasAddress: ALIAS });
    expect(subs.find((s) => s.merchant === "Netflix")).toMatchObject({ status: "active", period: "monthly", amountMinor: 1490 });
    expect(body.series).toHaveLength(6);
    expect(body.entries.every((x: any) => typeof x.evidence === "string")).toBe(true);
  });

  it("counts an order confirmation and its receipt for the same order once", async () => {
    await deliver("Order confirmation", "Order #ZX99887\nOrder total: $40.00", '"Gadget Co" <orders@gadget.example>');
    await deliver("Your receipt", "Order #ZX99887\nAmount paid: $40.00", '"Gadget Co" <orders@gadget.example>');
    const { body } = await call("/api/ledger?tz=0");
    expect(body.merchants.find((m: any) => m.merchantKey === "gadget.example")).toMatchObject({ amountMinor: 4000, currency: "USD" });
  });

  it("is idempotent when the same commit runs twice", async () => {
    const before = await DB.prepare(`SELECT COUNT(*) AS c FROM ledger_entries`).first<{ c: number }>();
    const row = await DB.prepare(`SELECT message_id FROM ledger_entries LIMIT 1`).first<{ message_id: string }>();
    const { recordLedger } = await import("../../src/ledger/store");
    const again = await recordLedger(DB, {
      messageId: row!.message_id,
      aliasId,
      receivedAt: new Date().toISOString(),
      extraction: {
        kind: "receipt",
        merchant: "X",
        merchantKey: "x.example",
        amountMinor: 1,
        currency: "USD",
        period: null,
        nextChargeAt: null,
        trialEndsAt: null,
        orderRef: null,
        trackingRef: null,
        source: "rule",
        confidence: 0.8,
        evidence: null,
        needsAi: false,
      },
    });
    expect(again).toBeNull();
    const after = await DB.prepare(`SELECT COUNT(*) AS c FROM ledger_entries`).first<{ c: number }>();
    expect(after?.c).toBe(before?.c);
  });

  it("lets the owner correct or dismiss an entry", async () => {
    const row = await DB.prepare(`SELECT id FROM ledger_entries WHERE merchant = 'Acme'`).first<{ id: string }>();
    const fix = await call(`/api/ledger/entries/${row!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ amountMinor: 2500, currency: "USD" }),
    });
    expect(fix.status).toBe(200);
    const fixed = await DB.prepare(`SELECT amount_minor, source FROM ledger_entries WHERE id = ?1`).bind(row!.id).first<any>();
    expect(fixed).toMatchObject({ amount_minor: 2500, source: "user" });
    // A user correction takes it off the AI queue.
    expect((await DB.prepare(`SELECT COUNT(*) AS c FROM ledger_candidates`).first<{ c: number }>())?.c).toBe(0);
    const bad = await call(`/api/ledger/entries/${row!.id}`, { method: "PATCH", body: JSON.stringify({ amountMinor: -5 }) });
    expect(bad.status).toBe(400);
    const gone = await call(`/api/ledger/entries/${row!.id}`, { method: "PATCH", body: JSON.stringify({ dismiss: true }) });
    expect(gone.status).toBe(200);
    const again = await call(`/api/ledger/entries/${row!.id}`, { method: "PATCH", body: JSON.stringify({ dismiss: true }) });
    expect(again.status).toBe(404);
  });

});

describe("ledger: subscriptions, reminders and cancel & burn", () => {
  it("reminds once per upcoming trial end, as a notice the service worker can take", async () => {
    // Noon JST, inside the daytime window.
    await DB.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('briefing', ?1, ?2)`)
      .bind(JSON.stringify({ enabled: true, time: "07:30", tzOffsetMin: 540, lang: "ja", push: true, email: false }), new Date().toISOString())
      .run();
    const now = new Date();
    const noonJst = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 3, 0, 0));
    const first = await runReminderTick(TEST_ENV, noonJst);
    expect(first).toBeGreaterThanOrEqual(1);
    expect(await runReminderTick(TEST_ENV, noonJst)).toBe(0);
    // 03:00 JST: no reminders at night.
    expect(await runReminderTick(TEST_ENV, new Date(noonJst.getTime() - 9 * 3_600_000))).toBe(0);

    const take = await call("/api/notices/take", { method: "POST", body: "{}" });
    expect(take.status).toBe(200);
    expect(take.body.notice).toMatchObject({ kind: expect.stringMatching(/trial|renewal/) });
    expect(take.body.notice.title).toMatch(/無料期間|請求/);
    const empty = await call("/api/notices/take", { method: "POST", body: "{}" });
    expect(empty.body.notice).toBeNull();
  });

  it("cancels a subscription and burns its alias on request", async () => {
    const { body } = await call("/api/ledger?tz=540");
    const spotify = (body.subscriptions as any[]).find((s) => s.merchant === "Spotify");
    const res = await call(`/api/ledger/subscriptions/${spotify.id}/cancel`, {
      method: "POST",
      body: JSON.stringify({ burnAlias: true }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ aliasBurned: true, subscription: { status: "cancelled" } });
    expect(res.body.sharedWith).toBeGreaterThanOrEqual(1); // Netflix is on the same alias
    const alias = await DB.prepare(`SELECT status FROM aliases WHERE id = ?1`).bind(aliasId).first<{ status: string }>();
    expect(alias?.status).toBe("DISABLED");
    await DB.prepare(`UPDATE aliases SET status = 'ACTIVE' WHERE id = ?1`).bind(aliasId).run();

    const undo = await call(`/api/ledger/subscriptions/${spotify.id}`, { method: "PATCH", body: JSON.stringify({ status: "trial" }) });
    expect(undo.body).toMatchObject({ status: "trial", cancelledAt: null });
    expect((await call(`/api/ledger/subscriptions/nope/cancel`, { method: "POST", body: "{}" })).status).toBe(404);
  });
});

describe("briefing", () => {
  it("writes VI/JA/EN digests from what the mailbox holds and never repeats a code", async () => {
    await deliver("Your verification code", "Your code is 482913", '"GitHub" <noreply@github.com>');
    await deliver("ご注文の商品を発送しました", "お問い合わせ伝票番号: 4567-8901-2345", '"ヤマト運輸" <info@kuronekoyamato.co.jp>');

    for (const lang of ["vi", "ja", "en"] as const) {
      const d = await composeBriefing(DB, parseBriefingSettings(JSON.stringify({ lang, tzOffsetMin: 540 })));
      expect(d.lang).toBe(lang);
      expect(d.sections.map((s) => s.id)).toEqual(["needs", "codes", "deliveries", "bills"]);
      const codes = d.sections.find((s) => s.id === "codes")!;
      expect(codes.items.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(d)).not.toContain("482913");
      expect(d.sections.find((s) => s.id === "deliveries")!.items[0]!.title).toBe("Yamato");
      expect(d.sections.find((s) => s.id === "needs")!.items.some((i) => i.title === "Linh")).toBe(true);
    }
    const vi = await composeBriefing(DB, parseBriefingSettings('{"lang":"vi","tzOffsetMin":540}'));
    expect(vi.headline).toMatch(/mã/);
    const ja = await composeBriefing(DB, parseBriefingSettings('{"lang":"ja","tzOffsetMin":540}'));
    expect(ja.headline).toMatch(/コード/);
  });

  it("serves settings, generates on demand and marks the card seen", async () => {
    const put = await call("/api/briefing/settings", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, time: "06:45", tzOffsetMin: 540, lang: "en", push: false, email: false }),
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ time: "06:45", lang: "en" });
    expect((await call("/api/briefing/settings", { method: "PUT", body: JSON.stringify({ time: "6am" }) })).status).toBe(400);

    const gen = await call("/api/briefing/generate", { method: "POST", body: "{}" });
    expect(gen.status).toBe(200);
    expect(gen.body.digest.lang).toBe("en");
    const today = await call("/api/briefing");
    expect(today.body.digest).toMatchObject({ day: gen.body.digest.day, seen: false });
    await call("/api/briefing/seen", { method: "POST", body: "{}" });
    expect((await call("/api/briefing")).body.digest.seen).toBe(true);
  });

  it("writes the scheduled digest once per local day", async () => {
    await DB.prepare(`DELETE FROM app_settings WHERE key = 'briefingLastRun'`).run();
    await call("/api/briefing/settings", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, time: "07:30", tzOffsetMin: 540, lang: "vi", push: false, email: false }),
    });
    const at = new Date(Date.UTC(2030, 0, 1, 22, 40)); // 07:40 JST, 2 Jan 2030
    expect(await runBriefingTick(TEST_ENV, at)).toBe("written");
    expect(await runBriefingTick(TEST_ENV, new Date(at.getTime() + 5 * 60_000))).toBe("skipped");
    const row = await DB.prepare(`SELECT lang FROM briefing_digests WHERE day = '2030-01-02'`).first<{ lang: string }>();
    expect(row?.lang).toBe("vi");
  });

  it("AI fallback is skipped without a binding and prices a candidate with one", async () => {
    expect(await sweepLedgerCandidates(TEST_ENV)).toMatchObject({ skipped: "no-binding" });
    const id = await deliver("Your invoice is ready", "See attachment.", '"Cloud Host" <billing@cloudhost.example>');
    const fakeEnv = {
      ...TEST_ENV,
      AI: { run: async () => ({ response: '{"amount": 12.5, "currency": "EUR", "merchant": "Cloud Host", "period": "monthly"}' }) },
    } as unknown as Env;
    const out = await sweepLedgerCandidates(fakeEnv);
    expect(out.priced).toBeGreaterThanOrEqual(1);
    const e = await DB.prepare(`SELECT amount_minor, currency, source FROM ledger_entries WHERE message_id = ?1`).bind(id).first<any>();
    expect(e).toMatchObject({ amount_minor: 1250, currency: "EUR", source: "ai" });
  });
});
