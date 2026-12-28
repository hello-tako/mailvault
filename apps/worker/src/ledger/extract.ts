import { getDomain } from "tldts";

/**
 * Receipts, orders, renewals, trials and deliveries, read from one message.
 *
 * Deterministic and cheap on purpose: it runs inside the ingest commit, so it is a few
 * regular expressions over text the pipeline already holds, no network, no model. The order
 * of trust is schema.org JSON-LD (what the merchant declared), then phrase rules in
 * Vietnamese, Japanese and English. When a message reads like money mail but no amount can
 * be found it is still recorded (amount unknown) and flagged `needsAi`, so the hourly job can
 * ask Workers AI about that one message instead of every message.
 *
 * It never guesses silently: every amount carries the line it was read from (`evidence`), and
 * the UI shows that line beside the number.
 */

export type LedgerKind =
  | "receipt"
  | "order"
  | "subscription"
  | "renewal"
  | "trial"
  | "refund"
  | "shipping";

export type LedgerPeriod = "weekly" | "monthly" | "yearly";

export interface LedgerExtractInput {
  subject: string | null;
  text: string | null;
  /** Raw HTML, read only for JSON-LD blocks. */
  html: string | null;
  /** Header From, e.g. `"Netflix" <info@account.netflix.com>`. */
  from: string | null;
  receivedAt: string;
}

export interface LedgerExtraction {
  kind: LedgerKind;
  merchant: string;
  merchantKey: string;
  amountMinor: number | null;
  currency: string | null;
  period: LedgerPeriod | null;
  nextChargeAt: string | null;
  trialEndsAt: string | null;
  orderRef: string | null;
  trackingRef: string | null;
  source: "jsonld" | "rule";
  confidence: number;
  evidence: string | null;
  needsAi: boolean;
}

/** Currencies with no minor unit: amounts are stored as whole units. */
const ZERO_DECIMAL = new Set(["JPY", "VND", "KRW", "IDR"]);

export function minorUnits(currency: string | null): number {
  return currency && ZERO_DECIMAL.has(currency) ? 0 : 2;
}

/** 12.5 USD -> 1250; 1200 JPY -> 1200. */
export function toMinor(amount: number, currency: string | null): number {
  return Math.round(amount * 10 ** minorUnits(currency));
}

// ---------------------------------------------------------------------------------------
// Merchants

const KNOWN_MERCHANTS: Record<string, string> = {
  "shopee.vn": "Shopee",
  "shopee.co.id": "Shopee",
  "shopee.sg": "Shopee",
  "momo.vn": "MoMo",
  "lazada.vn": "Lazada",
  "tiki.vn": "Tiki",
  "grab.com": "Grab",
  "be.com.vn": "Be",
  "zalopay.vn": "ZaloPay",
  "vnpay.vn": "VNPAY",
  "rakuten.co.jp": "Rakuten",
  "rakuten.com": "Rakuten",
  "mercari.jp": "Mercari",
  "mercari.com": "Mercari",
  "amazon.co.jp": "Amazon JP",
  "amazon.com": "Amazon",
  "yahoo.co.jp": "Yahoo! JAPAN",
  "paypay.ne.jp": "PayPay",
  "line.me": "LINE",
  "netflix.com": "Netflix",
  "spotify.com": "Spotify",
  "apple.com": "Apple",
  "google.com": "Google",
  "youtube.com": "YouTube",
  "microsoft.com": "Microsoft",
  "cloudflare.com": "Cloudflare",
  "github.com": "GitHub",
  "openai.com": "OpenAI",
  "anthropic.com": "Anthropic",
  "notion.so": "Notion",
  "dropbox.com": "Dropbox",
  "adobe.com": "Adobe",
  "temu.com": "Temu",
  "ionos.com": "IONOS",
  "namecheap.com": "Namecheap",
  "paypal.com": "PayPal",
  "stripe.com": "Stripe",
  "uber.com": "Uber",
  "airbnb.com": "Airbnb",
  "booking.com": "Booking.com",
  "agoda.com": "Agoda",
  "yamato-transport.co.jp": "Yamato",
  "kuronekoyamato.co.jp": "Yamato",
  "sagawa-exp.co.jp": "Sagawa",
  "japanpost.jp": "Japan Post",
  "post.japanpost.jp": "Japan Post",
  "ghn.vn": "GHN",
  "ghtk.vn": "GHTK",
  "vnpost.vn": "VNPost",
};

/** Senders that are payment processors: the merchant is whoever they are billing for. */
const PROCESSORS = new Set(["paypal.com", "stripe.com", "paddle.com", "fastspring.com", "2checkout.com"]);

const GENERIC_NAMES = /^(?:no[-_. ]?reply|do[-_. ]?not[-_. ]?reply|notifications?|info|support|billing|receipts?|orders?|mailer|news|team|hello|service|account|accounts)$/i;

function parseFrom(from: string | null): { name: string; address: string } {
  const raw = (from ?? "").trim();
  const angle = /^(.*?)<([^>]+)>\s*$/.exec(raw);
  if (angle) {
    return {
      name: angle[1]!.replace(/^["'\s]+|["'\s]+$/g, "").trim(),
      address: angle[2]!.trim().toLowerCase(),
    };
  }
  return { name: "", address: raw.toLowerCase() };
}

export function merchantFromSender(from: string | null): { merchant: string; merchantKey: string } {
  const { name, address } = parseFrom(from);
  const host = address.includes("@") ? address.split("@").pop()! : address;
  const registrable = (host && getDomain(host)) || host || "unknown";
  const known = KNOWN_MERCHANTS[registrable] ?? KNOWN_MERCHANTS[host];
  if (known) return { merchant: known, merchantKey: registrable };
  const cleanName = name
    .replace(/\s*(?:via|from|by)\s+.*$/i, "")
    .replace(/\s*[|·•-]\s*(?:receipts?|billing|orders?|notifications?)$/i, "")
    .trim();
  if (cleanName && !GENERIC_NAMES.test(cleanName) && !cleanName.includes("@") && cleanName.length <= 60) {
    return { merchant: cleanName, merchantKey: registrable };
  }
  const label = registrable.split(".")[0] ?? registrable;
  return {
    merchant: label ? label.charAt(0).toUpperCase() + label.slice(1) : "Unknown",
    merchantKey: registrable,
  };
}

// ---------------------------------------------------------------------------------------
// Money

const SYMBOL_CURRENCY: Record<string, string> = {
  "us$": "USD",
  $: "USD",
  usd: "USD",
  "€": "EUR",
  eur: "EUR",
  "£": "GBP",
  gbp: "GBP",
  "¥": "JPY",
  "￥": "JPY",
  jpy: "JPY",
  円: "JPY",
  yen: "JPY",
  "₫": "VND",
  đ: "VND",
  vnd: "VND",
  vnđ: "VND",
  đồng: "VND",
  "s$": "SGD",
  sgd: "SGD",
  "a$": "AUD",
  aud: "AUD",
  "c$": "CAD",
  cad: "CAD",
  krw: "KRW",
  "₩": "KRW",
};

const NUM = String.raw`\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const PREFIX_RE = new RegExp(
  String.raw`(US\$|S\$|A\$|C\$|\$|€|£|¥|￥|₫|₩|\b(?:USD|EUR|GBP|JPY|VND|SGD|AUD|CAD|KRW)\b)\s?(${NUM})`,
  "giu",
);
const SUFFIX_RE = new RegExp(
  String.raw`(${NUM})\s?(円|₫|VNĐ|VND|vnđ|vnd|đồng|đ(?![a-zà-ỹ])|\b(?:USD|EUR|GBP|JPY|SGD|AUD|CAD|KRW|yen)\b)`,
  "giu",
);

export interface Money {
  amountMinor: number;
  currency: string;
  index: number;
}

function parseNumber(raw: string, currency: string): number | null {
  let s = raw.replace(/\s/g, "");
  if (ZERO_DECIMAL.has(currency)) {
    // 1.234.567 ₫ / 1,200円 — separators are only ever thousands here. A trailing ",00"
    // or ".00" (some VN invoices print it) is dropped first.
    s = s.replace(/[.,]0{1,2}$/, "").replace(/[.,]/g, "");
  } else {
    const lastSep = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
    if (lastSep >= 0 && s.length - lastSep - 1 <= 2) {
      const intPart = s.slice(0, lastSep).replace(/[.,]/g, "");
      s = `${intPart}.${s.slice(lastSep + 1)}`;
    } else {
      s = s.replace(/[.,]/g, "");
    }
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 && n < 1e12 ? n : null;
}

export function findMoney(text: string): Money[] {
  const out: Money[] = [];
  for (const m of text.matchAll(PREFIX_RE)) {
    const currency = SYMBOL_CURRENCY[m[1]!.toLowerCase()];
    if (!currency) continue;
    const n = parseNumber(m[2]!, currency);
    if (n !== null) out.push({ amountMinor: toMinor(n, currency), currency, index: m.index ?? 0 });
  }
  for (const m of text.matchAll(SUFFIX_RE)) {
    const currency = SYMBOL_CURRENCY[m[2]!.toLowerCase()];
    if (!currency) continue;
    const n = parseNumber(m[1]!, currency);
    if (n !== null) out.push({ amountMinor: toMinor(n, currency), currency, index: m.index ?? 0 });
  }
  return out.sort((a, b) => a.index - b.index);
}

const TOTAL_LINE =
  /(grand total|order total|total charged|total paid|amount paid|amount charged|amount due|you paid|total|tổng cộng|tổng tiền|tổng thanh toán|thành tiền|số tiền|thanh toán|合計|お支払(?:い)?金額|ご請求(?:金)?額|請求金額|決済金額|総額|お支払い総額)/i;

/** The amount the mail calls the total; else the only amount it names. */
function pickAmount(lines: string[]): { money: Money; evidence: string; strong: boolean } | null {
  let best: { money: Money; evidence: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!TOTAL_LINE.test(line)) continue;
    // "Total" on one line and the figure on the next is common in table layouts.
    const scope = findMoney(line).length > 0 ? line : `${line} ${lines[i + 1] ?? ""}`;
    const found = findMoney(scope);
    if (found.length === 0) continue;
    const money = found.reduce((a, b) => (b.amountMinor > a.amountMinor ? b : a));
    // Prefer the last total-ish line (grand totals come after subtotals), but never let a
    // later, smaller "tax total" replace a bigger grand total in the same currency.
    if (!best || best.money.currency !== money.currency || money.amountMinor >= best.money.amountMinor) {
      best = { money, evidence: scope.trim() };
    }
  }
  if (best) return { ...best, strong: true };
  const all = lines.flatMap((line) => findMoney(line).map((money) => ({ money, line })));
  const distinct = new Set(all.map((a) => `${a.money.currency}:${a.money.amountMinor}`));
  if (all.length > 0 && distinct.size === 1) {
    return { money: all[0]!.money, evidence: all[0]!.line.trim(), strong: false };
  }
  return null;
}

// ---------------------------------------------------------------------------------------
// Dates

const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function isoDay(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  if (dt.getUTCMonth() !== m - 1) return null;
  return dt.toISOString().slice(0, 10);
}

/** Every calendar date in `text`, as YYYY-MM-DD, in order of appearance. */
export function findDates(text: string, receivedAt: string): Array<{ day: string; index: number }> {
  const base = new Date(receivedAt);
  const baseYear = Number.isFinite(base.getTime()) ? base.getUTCFullYear() : new Date().getUTCFullYear();
  const out: Array<{ day: string; index: number }> = [];
  const push = (day: string | null, index: number) => {
    if (day) out.push({ day, index });
  };
  // A year-less date is the next occurrence on or after the day the mail arrived.
  const withYear = (m: number, d: number): string | null => {
    const same = isoDay(baseYear, m, d);
    if (same && Number.isFinite(base.getTime()) && Date.parse(`${same}T23:59:59Z`) < base.getTime() - 86_400_000) {
      return isoDay(baseYear + 1, m, d);
    }
    return same;
  };
  for (const m of text.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g))
    push(isoDay(+m[1]!, +m[2]!, +m[3]!), m.index ?? 0);
  for (const m of text.matchAll(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g))
    push(isoDay(+m[1]!, +m[2]!, +m[3]!), m.index ?? 0);
  for (const m of text.matchAll(/(?<![年\d])(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) push(withYear(+m[1]!, +m[2]!), m.index ?? 0);
  // Vietnamese and most of the world: day first.
  for (const m of text.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](20\d{2})\b/g))
    push(isoDay(+m[3]!, +m[2]!, +m[1]!), m.index ?? 0);
  for (const m of text.matchAll(/\b(\d{1,2})\s+tháng\s+(\d{1,2})(?:\s*(?:năm|,)\s*(20\d{2}))?/gi))
    push(m[3] ? isoDay(+m[3], +m[2]!, +m[1]!) : withYear(+m[2]!, +m[1]!), m.index ?? 0);
  // English: "January 15, 2027", "Jan 15", "15 January 2027".
  for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?/gi)) {
    const mon = EN_MONTHS.indexOf(m[1]!.toLowerCase().slice(0, 3)) + 1;
    push(m[3] ? isoDay(+m[3], mon, +m[2]!) : withYear(mon, +m[2]!), m.index ?? 0);
  }
  for (const m of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:,?\s+(20\d{2}))?/gi)) {
    const mon = EN_MONTHS.indexOf(m[2]!.toLowerCase().slice(0, 3)) + 1;
    push(m[3] ? isoDay(+m[3], mon, +m[1]!) : withYear(mon, +m[1]!), m.index ?? 0);
  }
  // Relative: "in 3 days", "trong 3 ngày", "3日後".
  const rel = (n: number, index: number) => {
    if (!Number.isFinite(base.getTime()) || n < 0 || n > 400) return;
    push(new Date(base.getTime() + n * 86_400_000).toISOString().slice(0, 10), index);
  };
  for (const m of text.matchAll(/\bin\s+(\d{1,3})\s+days?\b/gi)) rel(+m[1]!, m.index ?? 0);
  for (const m of text.matchAll(/\b(?:trong|sau|còn)\s+(\d{1,3})\s+ngày/gi)) rel(+m[1]!, m.index ?? 0);
  for (const m of text.matchAll(/(\d{1,3})\s*日(?:後|以内)/g)) rel(+m[1]!, m.index ?? 0);
  if (/\btomorrow\b|\bngày mai\b|明日/i.test(text)) rel(1, text.search(/\btomorrow\b|\bngày mai\b|明日/i));
  return out.sort((a, b) => a.index - b.index);
}

/** The first date on or after arrival that sits near one of `near` (within ~120 chars). */
function dateNear(text: string, receivedAt: string, near: RegExp): string | null {
  const arrival = receivedAt.slice(0, 10);
  const anchors = [...text.matchAll(new RegExp(near.source, near.flags.includes("g") ? near.flags : `${near.flags}g`))].map(
    (m) => m.index ?? 0,
  );
  if (anchors.length === 0) return null;
  const dates = findDates(text, receivedAt).filter((d) => d.day >= arrival);
  let best: { day: string; dist: number } | null = null;
  for (const d of dates) {
    for (const a of anchors) {
      const dist = Math.abs(d.index - a);
      if (dist <= 160 && (!best || dist < best.dist)) best = { day: d.day, dist };
    }
  }
  return best?.day ?? null;
}

// ---------------------------------------------------------------------------------------
// Classification

const RX = {
  trial:
    /free trial|trial (?:ends|ending|expires|will end|period)|your trial|dùng thử|bản dùng thử|thời gian dùng thử|無料体験|無料トライアル|トライアル(?:期間)?(?:が|の)?(?:終了|まもなく)|お試し期間/i,
  renewal:
    /renew(?:al|s|ed)?\b|auto-?renew|will be charged|upcoming (?:payment|charge)|next (?:payment|billing|charge)|gia hạn|tự động gia hạn|sắp hết hạn|kỳ thanh toán tiếp theo|更新(?:のお知らせ|されました|日)|自動更新|次回(?:の)?(?:請求|お支払い)/i,
  subscription:
    /subscription|membership|your plan|monthly plan|annual plan|gói (?:đăng ký|thành viên|cước)|thuê bao|サブスク|定期購入|会員(?:登録|費)|月額|年額/i,
  refund: /\brefund(?:ed)?\b|hoàn tiền|đã hoàn|返金/i,
  shipping:
    /\bshipped\b|has shipped|out for delivery|on (?:its|the) way|delivered\b|tracking number|đang giao|đang được giao|đã giao|đã được giao|giao thành công|giao hàng|đang vận chuyển|mã vận đơn|発送(?:しました|完了|のお知らせ)|配達(?:予定|完了)|お届け(?:予定)?|追跡番号/i,
  order:
    /order (?:confirmation|confirmed|#|number|placed|received)|your order|thanks for your order|đơn hàng|đặt hàng thành công|xác nhận đơn|ご注文(?:の確認|ありがとう|内容)|注文(?:確認|内容|番号)|ご購入/i,
  receipt:
    /\breceipt\b|\binvoice\b|payment (?:received|confirmation|successful|confirmed)|thanks for your payment|biên lai|hóa đơn|hoá đơn|thanh toán thành công|giao dịch thành công|領収書|請求書|お支払い(?:完了|確認)|決済(?:完了|のお知らせ)|ご利用明細/i,
};

const PROMO =
  /\b\d{1,2}\s?% off\b|\bsale\b|flash sale|\bdeal(?:s)?\b|coupon|voucher|giảm\s*\d{1,2}\s?%|khuyến mãi|mã giảm giá|セール|クーポン|ポイント\s*\d+\s*倍/i;
const MARKETING_SIGNOFF = /unsubscribe|hủy đăng ký nhận|配信停止/i;

const PERIOD: Array<[LedgerPeriod, RegExp]> = [
  ["yearly", /\/\s?(?:yr|year)\b|per year|annual(?:ly)?|yearly|hằng năm|mỗi năm|\/năm|年額|毎年|1年/i],
  ["monthly", /\/\s?mo(?:nth)?\b|per month|monthly|hằng tháng|mỗi tháng|\/tháng|月額|毎月|1ヶ月|1か月/i],
  ["weekly", /\/\s?(?:wk|week)\b|per week|weekly|hằng tuần|毎週/i],
];

const ORDER_REF =
  /(?:order|đơn hàng|mã đơn|注文番号|ご注文番号|受付番号|invoice|hóa đơn số|請求書番号)\s*(?:#|no\.?|number|số|id|:|：)?\s*[:：#]?\s*((?=[A-Z-]*\d)[A-Z0-9][A-Z0-9-]{4,30})/i;
const TRACKING_REF =
  /(?:tracking (?:number|no\.?|#)|mã vận đơn|追跡番号|お問い合わせ(?:伝票)?番号|伝票番号)\s*[:：#]?\s*((?=[A-Z-]*\d)[A-Z0-9][A-Z0-9-]{7,30})/i;

function detectPeriod(text: string): LedgerPeriod | null {
  for (const [p, re] of PERIOD) if (re.test(text)) return p;
  return null;
}

export function addPeriod(day: string, period: LedgerPeriod): string {
  const d = new Date(`${day.slice(0, 10)}T12:00:00Z`);
  if (period === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else if (period === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

function evidenceLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 180);
}

// ---------------------------------------------------------------------------------------
// JSON-LD (schema.org Order / Invoice / ParcelDelivery — the Gmail markup vocabulary)

type Json = Record<string, unknown>;

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}

function typeOf(node: Json): string {
  const t = node["@type"];
  return String(Array.isArray(t) ? t[0] : (t ?? "")).replace(/^https?:\/\/schema\.org\//, "");
}

function nameOf(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (v && typeof v === "object" && typeof (v as Json).name === "string") return ((v as Json).name as string).trim() || null;
  return null;
}

function priceOf(v: unknown, fallbackCurrency: unknown): { amount: number; currency: string } | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "number" || typeof v === "string") {
    const currency = typeof fallbackCurrency === "string" ? fallbackCurrency.toUpperCase() : null;
    const n = typeof v === "number" ? v : Number(String(v).replace(/[^\d.]/g, ""));
    return currency && Number.isFinite(n) && n > 0 ? { amount: n, currency } : null;
  }
  if (typeof v === "object") {
    const o = v as Json;
    return priceOf(o.price ?? o.value, o.priceCurrency ?? o.currency ?? fallbackCurrency);
  }
  return null;
}

function jsonLdNodes(html: string): Json[] {
  const nodes: Json[] = [];
  const re = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    try {
      const parsed = JSON.parse(m[1]!.trim()) as unknown;
      for (const item of asArray(parsed)) {
        if (item && typeof item === "object") {
          const o = item as Json;
          nodes.push(o);
          for (const g of asArray(o["@graph"])) if (g && typeof g === "object") nodes.push(g as Json);
        }
      }
    } catch {
      /* a malformed block is ignored; the rules still run */
    }
    if (nodes.length > 20) break;
  }
  return nodes;
}

function fromJsonLd(input: LedgerExtractInput, sender: { merchant: string; merchantKey: string }): LedgerExtraction | null {
  if (!input.html || !/application\/ld\+json/i.test(input.html)) return null;
  for (const node of jsonLdNodes(input.html)) {
    const type = typeOf(node);
    if (type === "Order") {
      const price =
        priceOf(node.price, node.priceCurrency) ??
        priceOf(node.totalPrice ?? node.totalPaymentDue, node.priceCurrency) ??
        asArray(node.acceptedOffer)
          .map((o) => priceOf(o, (o as Json)?.priceCurrency ?? node.priceCurrency))
          .find(Boolean) ??
        null;
      const seller = nameOf(node.seller) ?? nameOf(node.merchant);
      return {
        kind: "order",
        merchant: seller ?? sender.merchant,
        merchantKey: sender.merchantKey,
        amountMinor: price ? toMinor(price.amount, price.currency) : null,
        currency: price?.currency ?? null,
        period: null,
        nextChargeAt: null,
        trialEndsAt: null,
        orderRef: typeof node.orderNumber === "string" ? node.orderNumber.slice(0, 40) : null,
        trackingRef: null,
        source: "jsonld",
        confidence: price ? 0.95 : 0.7,
        evidence: price ? `schema.org Order${seller ? ` · ${seller}` : ""}` : null,
        needsAi: !price,
      };
    }
    if (type === "Invoice") {
      const price = priceOf(node.totalPaymentDue ?? node.minimumPaymentDue ?? node.price, node.priceCurrency);
      const due = typeof node.paymentDueDate === "string" ? node.paymentDueDate.slice(0, 10) : null;
      const provider = nameOf(node.provider) ?? nameOf(node.broker);
      return {
        kind: "receipt",
        merchant: provider ?? sender.merchant,
        merchantKey: sender.merchantKey,
        amountMinor: price ? toMinor(price.amount, price.currency) : null,
        currency: price?.currency ?? null,
        period: null,
        nextChargeAt: due && /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null,
        trialEndsAt: null,
        orderRef: typeof node.confirmationNumber === "string" ? node.confirmationNumber.slice(0, 40) : null,
        trackingRef: null,
        source: "jsonld",
        confidence: price ? 0.95 : 0.7,
        evidence: price ? `schema.org Invoice${provider ? ` · ${provider}` : ""}` : null,
        needsAi: !price,
      };
    }
    if (type === "ParcelDelivery") {
      const carrier = nameOf(node.carrier) ?? nameOf(node.provider);
      const order = node.partOfOrder as Json | undefined;
      return {
        kind: "shipping",
        merchant: nameOf(order?.merchant) ?? nameOf(order?.seller) ?? carrier ?? sender.merchant,
        merchantKey: sender.merchantKey,
        amountMinor: null,
        currency: null,
        period: null,
        nextChargeAt:
          typeof node.expectedArrivalUntil === "string" ? node.expectedArrivalUntil.slice(0, 10) : null,
        trialEndsAt: null,
        orderRef: typeof order?.orderNumber === "string" ? order.orderNumber.slice(0, 40) : null,
        trackingRef: typeof node.trackingNumber === "string" ? node.trackingNumber.slice(0, 40) : null,
        source: "jsonld",
        confidence: 0.9,
        evidence: carrier ? `schema.org ParcelDelivery · ${carrier}` : "schema.org ParcelDelivery",
        needsAi: false,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------

/**
 * One reading of one message, or null when it is not money or delivery mail.
 *
 * `text` should already be plain text (the caller strips HTML); `html` is only scanned for
 * JSON-LD. Inputs are capped so a pathological message cannot cost more than a few ms.
 */
export function extractLedger(input: LedgerExtractInput): LedgerExtraction | null {
  const subject = (input.subject ?? "").slice(0, 300);
  const body = (input.text ?? "").slice(0, 12_000);
  const sender = merchantFromSender(input.from);
  if (PROCESSORS.has(sender.merchantKey)) {
    // "Receipt for your payment to Acme" — the merchant is in the subject/body, not the From.
    const to = /(?:payment to|paid to|thanh toán cho|へのお支払い)\s+([^\n.,]{2,40})/i.exec(`${subject}\n${body}`);
    if (to) sender.merchant = to[1]!.trim();
  }

  const declared = fromJsonLd(input, sender);
  if (declared) return declared;

  const all = `${subject}\n${body}`;
  const has = (k: keyof typeof RX, where: string) => RX[k].test(where);

  // Subject decides; the body can only confirm. A newsletter that mentions "order" once at the
  // bottom is not an order.
  let kind: LedgerKind | null = null;
  let fromBody = false;
  if (has("refund", subject)) kind = "refund";
  else if (has("trial", subject)) kind = "trial";
  else if (has("renewal", subject)) kind = "renewal";
  else if (has("shipping", subject)) kind = "shipping";
  else if (has("receipt", subject))
    kind = has("subscription", all) || has("renewal", body) || detectPeriod(all) ? "subscription" : "receipt";
  else if (has("order", subject)) kind = "order";
  else if (has("subscription", subject) && (has("receipt", body) || has("renewal", body))) kind = "subscription";
  else if (has("trial", body) && has("subscription", all)) {
    kind = "trial";
    fromBody = true;
  }
  if (!kind) return null;

  const promo = PROMO.test(subject) && MARKETING_SIGNOFF.test(body);
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 400);
  const orderRef = ORDER_REF.exec(all)?.[1]?.slice(0, 40) ?? null;
  const trackingRef = TRACKING_REF.exec(all)?.[1]?.slice(0, 40) ?? null;

  if (kind === "shipping") {
    if (promo && !trackingRef && !orderRef) return null;
    const eta = dateNear(body, input.receivedAt, /deliver|arriv|giao|お届け|配達/i);
    return {
      kind,
      ...sender,
      amountMinor: null,
      currency: null,
      period: null,
      nextChargeAt: eta,
      trialEndsAt: null,
      orderRef,
      trackingRef,
      source: "rule",
      confidence: trackingRef ? 0.85 : 0.65,
      evidence: evidenceLine(subject),
      needsAi: false,
    };
  }

  const picked = pickAmount([subject, ...lines]);
  if (promo && !orderRef && !picked?.strong) return null;
  const period = detectPeriod(all);

  let trialEndsAt: string | null = null;
  let nextChargeAt: string | null = null;
  if (kind === "trial") {
    trialEndsAt = dateNear(all, input.receivedAt, RX.trial) ?? dateNear(all, input.receivedAt, /end|hết|終了|charge|trừ|請求/i);
  }
  if (kind === "renewal" || kind === "subscription" || kind === "trial") {
    nextChargeAt =
      dateNear(all, input.receivedAt, /renew|next (?:payment|billing|charge)|will be charged|gia hạn|kỳ tiếp theo|trừ tiền|次回|更新日|請求日/i) ??
      (kind === "trial" ? trialEndsAt : null);
    if (!nextChargeAt && period && kind !== "trial") nextChargeAt = addPeriod(input.receivedAt, period);
  }

  const amountMinor = picked?.money.amountMinor ?? null;
  const currency = picked?.money.currency ?? null;
  // A trial needs no price; everything that moves money does, or it goes to the AI queue.
  const needsAi = kind !== "trial" && amountMinor === null;
  if (needsAi && fromBody && !orderRef) return null;

  return {
    kind,
    ...sender,
    amountMinor,
    currency,
    period,
    nextChargeAt,
    trialEndsAt,
    orderRef,
    trackingRef,
    source: "rule",
    confidence: picked ? (picked.strong ? 0.8 : 0.6) : kind === "trial" ? 0.7 : 0.4,
    evidence: picked ? evidenceLine(picked.evidence) : evidenceLine(subject),
    needsAi,
  };
}
