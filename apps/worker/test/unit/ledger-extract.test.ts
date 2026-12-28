import { describe, expect, it } from "vitest";
import { extractLedger, findDates, findMoney, merchantFromSender } from "../../src/ledger/extract";
import { parseAiReading } from "../../src/ledger/ai";
import { briefingDue, formatMoney, parseBriefingSettings } from "../../src/ledger/briefing";

const AT = "2026-12-28T01:00:00.000Z";
const x = (subject: string, text: string, from = '"Shop" <no-reply@shop.example>', html: string | null = null) =>
  extractLedger({ subject, text, html, from, receivedAt: AT });

describe("ledger money parsing", () => {
  it("reads yen, dong, dollars and euros in their own notation", () => {
    expect(findMoney("合計 ¥1,280（税込）")[0]).toMatchObject({ amountMinor: 1280, currency: "JPY" });
    expect(findMoney("お支払い金額 3,300円")[0]).toMatchObject({ amountMinor: 3300, currency: "JPY" });
    expect(findMoney("Tổng thanh toán: 1.234.000 ₫")[0]).toMatchObject({ amountMinor: 1234000, currency: "VND" });
    expect(findMoney("Thành tiền 259.000đ")[0]).toMatchObject({ amountMinor: 259000, currency: "VND" });
    expect(findMoney("Total: $15.49")[0]).toMatchObject({ amountMinor: 1549, currency: "USD" });
    expect(findMoney("Total EUR 1.299,00")[0]).toMatchObject({ amountMinor: 129900, currency: "EUR" });
    expect(findMoney("USD 1,200")[0]).toMatchObject({ amountMinor: 120000, currency: "USD" });
  });

  it("finds dates in VI, JA and EN, and resolves year-less dates forward", () => {
    expect(findDates("ends on January 4, 2027", AT)[0]!.day).toBe("2027-01-04");
    expect(findDates("2027年1月10日に終了", AT)[0]!.day).toBe("2027-01-10");
    expect(findDates("1月3日に更新", AT)[0]!.day).toBe("2027-01-03");
    expect(findDates("gia hạn vào 05/01/2027", AT)[0]!.day).toBe("2027-01-05");
    expect(findDates("ngày 2 tháng 1 năm 2027", AT)[0]!.day).toBe("2027-01-02");
    expect(findDates("your trial ends in 3 days", AT)[0]!.day).toBe("2026-12-31");
  });
});

describe("ledger merchants", () => {
  it("names known merchants by domain and others by display name", () => {
    expect(merchantFromSender('"楽天市場" <order@rakuten.co.jp>')).toEqual({ merchant: "Rakuten", merchantKey: "rakuten.co.jp" });
    expect(merchantFromSender("info@account.netflix.com").merchant).toBe("Netflix");
    expect(merchantFromSender('"Acme Studio" <billing@acme.io>')).toEqual({ merchant: "Acme Studio", merchantKey: "acme.io" });
    expect(merchantFromSender('"no-reply" <x@mail.bigshop.co.jp>').merchant).toBe("Bigshop");
  });
});

describe("extractLedger", () => {
  it("prefers schema.org JSON-LD over the text", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": "http://schema.org",
      "@type": "Order",
      merchant: { "@type": "Organization", name: "Amazon JP" },
      orderNumber: "250-1234567-7654321",
      priceCurrency: "JPY",
      price: "4980",
    })}</script>`;
    const r = x("ご注文の確認", "合計 ¥9,999", '"Amazon.co.jp" <auto-confirm@amazon.co.jp>', html)!;
    expect(r).toMatchObject({ kind: "order", source: "jsonld", amountMinor: 4980, currency: "JPY", orderRef: "250-1234567-7654321" });
    expect(r.merchant).toBe("Amazon JP");
  });

  it("reads a Vietnamese Shopee order with the grand total, not a line item", () => {
    const r = x(
      "Xác nhận đơn hàng #241228ABCD",
      "Sản phẩm: Áo thun 129.000đ\nPhí vận chuyển 30.000đ\nTổng thanh toán: 159.000đ",
      '"Shopee" <info@mail.shopee.vn>',
    )!;
    expect(r).toMatchObject({ kind: "order", merchant: "Shopee", amountMinor: 159000, currency: "VND", source: "rule" });
    expect(r.orderRef).toBe("241228ABCD");
    expect(r.evidence).toContain("159.000");
  });

  it("reads a Japanese receipt and a monthly subscription renewal", () => {
    const r = x("【領収書】ご利用ありがとうございます", "ご請求額：¥1,490\n月額プラン", '"Netflix" <info@account.netflix.com>')!;
    expect(r).toMatchObject({ kind: "subscription", merchant: "Netflix", amountMinor: 1490, currency: "JPY", period: "monthly" });
    expect(r.nextChargeAt).toBe("2027-01-28");
  });

  it("reads an English renewal notice with its date", () => {
    const r = x(
      "Your subscription will renew soon",
      "Your annual plan renews on January 15, 2027. You will be charged $96.00.",
      '"Notion" <team@makenotion.com>',
    )!;
    expect(r).toMatchObject({ kind: "renewal", amountMinor: 9600, currency: "USD", period: "yearly", nextChargeAt: "2027-01-15" });
  });

  it("reads a trial ending, with or without a price", () => {
    const r = x("Your free trial ends in 3 days", "After your trial you will be charged $9.99/month.", '"Spotify" <no-reply@spotify.com>')!;
    expect(r).toMatchObject({ kind: "trial", merchant: "Spotify", trialEndsAt: "2026-12-31", needsAi: false });
    const vi = x("Thời gian dùng thử sắp kết thúc", "Bản dùng thử của bạn kết thúc vào 02/01/2027.")!;
    expect(vi).toMatchObject({ kind: "trial", trialEndsAt: "2027-01-02" });
  });

  it("reads shipping notices and their tracking number", () => {
    const r = x("ご注文の商品を発送しました", "お問い合わせ伝票番号: 4567-8901-2345\nお届け予定日 12月30日", '"Yamato" <info@kuronekoyamato.co.jp>')!;
    expect(r).toMatchObject({ kind: "shipping", merchant: "Yamato", trackingRef: "4567-8901-2345", nextChargeAt: "2026-12-30" });
  });

  it("flags money mail it cannot price for the AI queue", () => {
    const r = x("Your receipt from Acme", "Thanks! See the attached PDF.", '"Acme" <billing@acme.io>')!;
    expect(r).toMatchObject({ kind: "receipt", amountMinor: null, needsAi: true });
  });

  it("ignores newsletters, promotions and ordinary mail", () => {
    expect(x("Weekly digest", "Here is what happened this week. Unsubscribe")).toBeNull();
    expect(x("Flash sale: 50% off your next order", "Shop now. Unsubscribe here.")).toBeNull();
    expect(x("Lunch tomorrow?", "Are you free at noon?")).toBeNull();
    expect(x("Khuyến mãi cuối năm — giảm 30%", "Mua ngay. Hủy đăng ký nhận tin")).toBeNull();
  });

  it("treats refunds as refunds", () => {
    const r = x("Refund processed", "We refunded $12.00 to your card.", '"Uber" <noreply@uber.com>')!;
    expect(r).toMatchObject({ kind: "refund", amountMinor: 1200, merchant: "Uber" });
  });
});

describe("AI reading parser", () => {
  it("accepts a well-formed answer and rejects anything else", () => {
    expect(parseAiReading('{"amount": 12.5, "currency": "usd", "merchant": "Acme", "period": "monthly"}')).toEqual({
      amountMinor: 1250,
      currency: "USD",
      merchant: "Acme",
      period: "monthly",
    });
    expect(parseAiReading('Sure! {"amount":"1,200","currency":"JPY"}')).toMatchObject({ amountMinor: 1200, currency: "JPY" });
    expect(parseAiReading('{"amount": null, "currency": null}')).toBeNull();
    expect(parseAiReading("no json here")).toBeNull();
    expect(parseAiReading('{"amount": 5, "currency": "XXX"}')).toBeNull();
  });
});

describe("briefing settings and schedule", () => {
  it("falls back to defaults for missing or bad values", () => {
    expect(parseBriefingSettings(null)).toMatchObject({ enabled: true, time: "07:30", lang: "vi", push: false, email: false });
    expect(parseBriefingSettings('{"time":"25:00","lang":"de","tzOffsetMin":9999}')).toMatchObject({ time: "07:30", lang: "vi", tzOffsetMin: 420 });
    expect(parseBriefingSettings('{"time":"06:45","lang":"ja","tzOffsetMin":540,"push":true}')).toMatchObject({ time: "06:45", lang: "ja", tzOffsetMin: 540, push: true });
  });

  it("is due once a day, after the chosen local time, within a grace window", () => {
    const s = parseBriefingSettings('{"time":"07:30","tzOffsetMin":540}');
    // 22:35 UTC = 07:35 JST next day
    const at = new Date("2026-12-28T22:35:00Z");
    expect(briefingDue(s, at, null)).toBe(true);
    expect(briefingDue(s, at, "2026-12-29")).toBe(false);
    expect(briefingDue(s, new Date("2026-12-28T22:00:00Z"), null)).toBe(false); // 07:00 JST
    expect(briefingDue(s, new Date("2026-12-29T03:00:00Z"), null)).toBe(false); // 12:00 JST: too late
    expect(briefingDue({ ...s, enabled: false }, at, null)).toBe(false);
  });

  it("formats money per language", () => {
    expect(formatMoney(1280, "JPY", "ja")).toMatch(/1,280/);
    expect(formatMoney(159000, "VND", "vi")).toMatch(/159\.000/);
    expect(formatMoney(1549, "USD", "en")).toBe("$15.49");
  });
});

describe("extractLedger — regressions from the demo mailbox", () => {
  it("a Shopee 'being delivered' mail is a delivery, not an unpriced order", () => {
    const r = x("Đơn hàng #241228XK9P đang được giao", "Mã vận đơn: SPXVN0428812391\nDự kiến giao 30/12/2026", '"Shopee" <info@mail.shopee.vn>')!;
    expect(r).toMatchObject({ kind: "shipping", trackingRef: "SPXVN0428812391", nextChargeAt: "2026-12-30", needsAi: false });
  });

  it("a monthly invoice is a subscription", () => {
    const r = x("Your Cloudflare invoice is available", "Invoice IN-48213-2026\nAmount paid: $5.00\nWorkers Paid — monthly", '"Cloudflare" <noreply@notify.cloudflare.com>')!;
    expect(r).toMatchObject({ kind: "subscription", period: "monthly", amountMinor: 500, nextChargeAt: "2027-01-28" });
  });
});

describe("briefing day format", () => {
  it("writes short dates the way each language does", async () => {
    const { shortDay } = await import("../../src/ledger/briefing");
    expect(shortDay("2026-12-30", "vi")).toBe("30/12");
    expect(shortDay("2026-12-30", "ja")).toBe("12月30日");
    expect(shortDay("2026-12-30", "en")).toBe("Dec 30");
  });
});
