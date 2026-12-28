/*
 * A corpus of realistic mail for the reader: every kind of message the reading pane has to
 * render well — a GitHub notification, a Stripe receipt, a 640px newsletter, plain text with a
 * code, quoted replies (HTML and text), a forward, an inline image, a stack of attachments,
 * RTL, CJK, Vietnamese, a very wide table, a bare HTML note and a stack trace.
 *
 * The HTML goes through the Worker's real sanitizer (the same function the API runs), so the
 * reader is tested on exactly what it receives in production — not on the raw source.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, Route } from "@playwright/test";
import { sanitizeEmailHtml } from "../../../worker/src/security/sanitize-html.ts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(here, name), "utf8");

export interface ReaderFixture {
  key: string;
  id: string;
  subject: string;
  from: string;
  to?: string;
  cc?: string | null;
  alias?: string;
  html?: string;
  text?: string;
  attachments?: Array<{ filename: string; contentType: string; size: number }>;
  codes?: Array<{ value: string; kind: string; length: number; confidence: number }>;
  aiDecision?: Record<string, unknown> | null;
  auth?: "TRUSTED" | "UNVERIFIED";
  listUnsubscribe?: string | null;
}

const ai = (category: string, phishing: number, needsReply: number, urgency = "normal") => ({
  engine: "typesafe-jev",
  model: "jev-1.14.0",
  category,
  categoryProbabilities: {},
  categoryConfidence: 0.8,
  phishingProb: phishing,
  urgencyScore: urgency === "high" ? 2 : 1,
  urgencyLabel: urgency,
  needsReplyProb: needsReply,
  needsReply: needsReply >= 0.5,
  safeForAutomationProb: 0.2,
  safeForAutomation: false,
  evaluatedAt: "2026-12-28T10:11:00.000Z",
});

const fid = (n: number) => `00000000-0000-4000-8000-0000000f${String(n).padStart(4, "0")}`;

export const READER_FIXTURES: ReaderFixture[] = [
  {
    key: "github",
    id: fid(1),
    subject: "Deployment review in hello-tako/mailvault",
    from: "GitHub <notifications@github.com>",
    to: "hello-tako/mailvault <mailvault@noreply.github.com>",
    cc: "Review requested <review_requested@noreply.github.com>",
    alias: "42emfh@tungjp.store",
    html: read("github-deploy.html"),
    text: read("github-deploy.txt"),
    aiDecision: ai("updates", 0.33, 0.5),
    listUnsubscribe: "<https://github.com/notifications/unsubscribe/AABBCC>",
  },
  {
    key: "stripe",
    id: fid(2),
    subject: "Your receipt from Acme Cloud #2291-4410",
    from: "Acme Cloud <receipts+acct_1Nx@stripe.com>",
    to: "billing@tungjp.store",
    html: read("stripe-receipt.html"),
    aiDecision: ai("finance", 0.04, 0.05),
  },
  {
    key: "newsletter",
    id: fid(3),
    subject: "Year in review: the 10 tools that changed how we ship",
    from: "The Weekly Byte <hello@weeklybyte.example>",
    to: "news-7k2@tungjp.store",
    alias: "news-7k2@tungjp.store",
    html: read("newsletter.html"),
    aiDecision: ai("newsletter", 0.08, 0.02),
    listUnsubscribe: "<https://news.example.com/unsub?u=abc>",
  },
  {
    key: "otp",
    id: fid(4),
    subject: "Mã xác minh đăng nhập Digibank",
    from: "Vietcombank <no-reply@vietcombank.com.vn>",
    text: read("otp-plain.txt"),
    codes: [{ value: "482913", kind: "numeric", length: 6, confidence: 0.95 }],
    aiDecision: ai("security", 0.12, 0.02, "high"),
  },
  {
    key: "reply-html",
    id: fid(5),
    subject: "Re: Proposal thiết kế website – bản nháp",
    from: "Tung Nguyen <tung@tungjp.store>",
    to: "Minh Anh <minhanh@studio.example>",
    html: read("reply-thread.html"),
    text: "Chốt luôn nhé anh, em gửi bản cuối trước 5h chiều mai.",
    aiDecision: ai("personal", 0.02, 0.72),
  },
  {
    key: "reply-text",
    id: fid(6),
    subject: "Re: Datacenter walkthrough",
    from: "Tung Nguyen <tung@tungjp.store>",
    to: "Ken Watanabe <ken@hosting.example>",
    cc: "ops@hosting.example, Hana Sato <hana@hosting.example>",
    text: read("reply-plain.txt"),
  },
  {
    key: "forwarded",
    id: fid(7),
    subject: "Fwd: Xác nhận đặt chỗ / Booking confirmation – Mã đặt chỗ K7XQ2P",
    from: "Tung Nguyen <tung@tungjp.store>",
    html: read("forwarded.html"),
  },
  {
    key: "inline-image",
    id: fid(8),
    subject: "Doanh thu tuần 52",
    from: "Lan Pham <lan@shop.example>",
    html: read("inline-image.html"),
    attachments: [
      {
        filename: "doanh-thu-tuan-52.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size: 48211,
      },
    ],
  },
  {
    key: "attachments",
    id: fid(9),
    subject: "Hồ sơ quyết toán Q4/2026",
    from: "Thu Hà <thuha.ketoan@company.example>",
    text: read("attachments.txt"),
    attachments: [
      {
        filename: "Bao-cao-tai-chinh-Q4-2026-ban-chinh-thuc-da-ky-dong-dau.pdf",
        contentType: "application/pdf",
        size: 2_481_224,
      },
      {
        filename: "Bang-ke-chi-tiet.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size: 182_400,
      },
      { filename: "hoa-don-01.jpg", contentType: "image/jpeg", size: 834_112 },
      { filename: "hoa-don-02.jpg", contentType: "image/jpeg", size: 790_008 },
      {
        filename: "Hop-dong.docx",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        size: 61_440,
      },
    ],
  },
  {
    key: "rtl",
    id: fid(10),
    subject: "تم شحن طلبك #AE-58213",
    from: "متجر الإمارات <orders@shop.example.ae>",
    html: read("rtl.html"),
  },
  {
    key: "cjk",
    id: fid(11),
    subject: "【楽天市場】注文内容ご確認（自動配信メール）",
    from: "楽天市場 <order@rakuten.co.jp>",
    html: read("cjk.html"),
  },
  {
    key: "vn-bank",
    id: fid(12),
    subject: "Thông báo biến động số dư tài khoản",
    from: "Vietcombank <VCBDigibank@info.vietcombank.com.vn>",
    html: read("vn-bank.html"),
  },
  {
    key: "wide-table",
    id: fid(13),
    subject: "Báo cáo đơn hàng 28/12/2026",
    from: "Shop Dashboard <reports@shop.example>",
    html: read("wide-table.html"),
  },
  {
    key: "simple-html",
    id: fid(14),
    subject: "Your domain renews soon",
    from: "Cloudflare <noreply@notify.cloudflare.com>",
    html: read("simple-html.html"),
  },
  {
    key: "code-alert",
    id: fid(15),
    subject: "TypeError: Cannot read properties of undefined (reading 'attachments')",
    from: "Sentry <noreply@md.getsentry.com>",
    html: read("code-alert.html"),
    aiDecision: ai("alerts", 0.05, 0.3, "high"),
  },
];

const ALIAS = "42emfh@tungjp.store";
const addr = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim();

/** The MessageDetail payload the API would return for one fixture. */
export function fixtureDetail(f: ReaderFixture, remoteImages = false): Record<string, unknown> {
  const html = f.html
    ? sanitizeEmailHtml(f.html, { allowRemoteImages: remoteImages, keepCidImages: true })
    : null;
  const alias = f.alias ?? ALIAS;
  return {
    id: f.id,
    aliasId: "00000000-0000-4000-8000-00000000al01",
    aliasAddress: alias,
    aliasLabel: null,
    domainName: alias.split("@")[1],
    envelopeFrom: addr(f.from),
    headerFrom: f.from,
    headerTo: f.to ?? alias,
    subject: f.subject,
    preview: (f.text ?? "").slice(0, 120),
    receivedAt: "2026-12-28T10:11:00.000Z",
    headerDate: null,
    isRead: true,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: (f.attachments?.length ?? 0) > 0,
    attachmentCount: f.attachments?.length ?? 0,
    primaryCode: f.codes?.[0]?.value ?? null,
    codeCount: f.codes?.length ?? 0,
    linkCount: 0,
    authVerdict: f.auth ?? "TRUSTED",
    direction: "IN",
    threadRootId: f.id,
    sendStatus: null,
    cc: f.cc ?? null,
    recipients: [],
    appliedRuleNote: null,
    providerMessageId: `fixture-${f.key}`,
    rawSize: (f.html?.length ?? 0) + (f.text?.length ?? 0),
    extractedCodes: f.codes ?? [],
    verificationLinks: [],
    attachments: (f.attachments ?? []).map((a, i) => ({ id: `${f.id}-a${i}`, ...a })),
    htmlBody: html,
    textBody: f.text ?? null,
    parseDegraded: false,
    auth:
      (f.auth ?? "TRUSTED") === "TRUSTED"
        ? {
            verdict: "TRUSTED",
            spf: "pass",
            dkim: "pass",
            dmarc: "pass",
            alignedPass: { spf: true, dkim: true, dmarc: true },
            envelopeMismatch: false,
            observed: true,
            reasons: ["dmarc pass, aligned"],
            evidence: [],
          }
        : null,
    inReplyTo: null,
    references: [],
    replyTo: null,
    sendError: null,
    listUnsubscribe: f.listUnsubscribe ?? null,
    oneClickUnsubscribe: false,
    calendar: null,
    vcard: null,
    aiDecision: f.aiDecision ?? null,
  };
}

/** 1×1 PNG for any remote image the frame asks for once the owner allows them. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Serve the corpus from the page's own network layer: the message, its one-item thread,
 * and quiet answers for the side calls the reader makes, so nothing else is in the frame.
 */
export async function mockReaderFixtures(page: Page) {
  const byId = new Map(READER_FIXTURES.map((f) => [f.id, f]));
  await page.route(
    /\/api\/(messages|threads)\/0{8}-0{4}-4000-8000-0000000f\d{4}/,
    async (route: Route) => {
      const url = new URL(route.request().url());
      const m = url.pathname.match(/\/api\/(messages|threads)\/([^/]+)(\/.*)?$/);
      const f = m ? byId.get(m[2] ?? "") : undefined;
      if (!m || !f) return route.fallback();
      const kind = m[1];
      const rest = m[3] ?? "";
      if (route.request().method() !== "GET") return route.fulfill({ json: { ok: true } });
      if (kind === "threads") {
        return route.fulfill({ json: { id: f.id, items: [fixtureDetail(f)] } });
      }
      if (rest === "") {
        const remote = ["1", "true"].includes(url.searchParams.get("remoteImages") ?? "");
        return route.fulfill({ json: fixtureDetail(f, remote) });
      }
      if (rest === "/collaboration") {
        return route.fulfill({ json: { assignment: null, notes: [], viewers: [] } });
      }
      return route.fulfill({ status: 404, json: { error: "not found" } });
    },
  );
  await page.route(/\/api\/agent-inbox\/safety\/0{8}-0{4}-4000-8000-0000000f\d{4}/, (route) =>
    route.fulfill({ json: { verdict: null } }),
  );
  await page.route(/^https:\/\/(?!localhost)[^/]+\/.*\.(png|jpe?g|gif)(\?.*)?$/i, (route) =>
    route.fulfill({ body: PIXEL, contentType: "image/png" }),
  );
}
