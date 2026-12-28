import type {
  BriefingDigest,
  BriefingItem,
  BriefingLang,
  BriefingSection,
  BriefingSettings,
  LedgerSubscriptionView,
} from "@mailvault/shared";
import type { Env } from "../env";
import { allowedEmails } from "../env";
import { getSetting, setSetting } from "../db/settings";
import { visibleMessageSql } from "../db/visibility";
import { log } from "../lib/logging";
import { alertSender } from "../lib/ops-alert";
import { localDay, localMinutes } from "../lib/quiet-hours";
import { nowIso } from "../lib/util";
import { pushToAll } from "../push";
import { claimDueReminders, createNotice, listSubscriptions, spendByMerchant, totalsByCurrency } from "./store";

/**
 * The morning briefing: what needs the owner, the codes that arrived, what is on its way and
 * what is about to be charged — in Vietnamese, Japanese or English, written by the server
 * from data the mailbox already holds (no model call). It lands as a card in the app; a
 * payload-free push and a plain-text email are opt-in at the owner's chosen time.
 */

export const BRIEFING_DEFAULTS: BriefingSettings = {
  enabled: true,
  time: "07:30",
  tzOffsetMin: 420,
  lang: "vi",
  push: false,
  email: false,
};

export function parseBriefingSettings(raw: string | null): BriefingSettings {
  if (!raw) return { ...BRIEFING_DEFAULTS };
  try {
    const p = JSON.parse(raw) as Partial<BriefingSettings>;
    const time = typeof p.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.time) ? p.time : BRIEFING_DEFAULTS.time;
    const tz = Number(p.tzOffsetMin);
    return {
      enabled: p.enabled !== false,
      time,
      tzOffsetMin: Number.isInteger(tz) && Math.abs(tz) <= 840 ? tz : BRIEFING_DEFAULTS.tzOffsetMin,
      lang: p.lang === "ja" || p.lang === "en" || p.lang === "vi" ? p.lang : BRIEFING_DEFAULTS.lang,
      push: p.push === true,
      email: p.email === true,
    };
  } catch {
    return { ...BRIEFING_DEFAULTS };
  }
}

export async function getBriefingSettings(db: D1Database): Promise<BriefingSettings> {
  return parseBriefingSettings(await getSetting(db, "briefing"));
}

export async function saveBriefingSettings(db: D1Database, s: BriefingSettings): Promise<void> {
  await setSetting(db, "briefing", JSON.stringify(s));
}

// ---------------------------------------------------------------------------------------
// Words

type Copy = {
  needs: string;
  codes: string;
  deliveries: string;
  bills: string;
  quiet: string;
  head: (p: { needs: number; codes: number; deliveries: number; bills: number }) => string;
  trialEnds: (d: number) => string;
  charges: (d: number) => string;
  spentYesterday: (amount: string, n: number) => string;
  eta: (day: string) => string;
  tracking: string;
  codeFrom: string;
  pushTitle: string;
  trialPushTitle: (merchant: string, d: number) => string;
  renewPushTitle: (merchant: string, d: number) => string;
  pushBody: string;
  emailSubject: (day: string) => string;
  more: (n: number) => string;
};

function inDaysVi(d: number): string {
  return d <= 0 ? "hôm nay" : d === 1 ? "ngày mai" : `sau ${d} ngày`;
}
function inDaysJa(d: number): string {
  return d <= 0 ? "今日" : d === 1 ? "明日" : `${d}日後`;
}
function inDaysEn(d: number): string {
  return d <= 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`;
}

function joinParts(parts: string[], sep: string): string {
  return parts.filter(Boolean).join(sep);
}

export const COPY: Record<BriefingLang, Copy> = {
  vi: {
    needs: "Cần bạn",
    codes: "Mã xác nhận",
    deliveries: "Đang giao",
    bills: "Tiền sắp trừ",
    quiet: "Hôm nay yên ắng: không có gì cần bạn.",
    head: (p) =>
      joinParts(
        [
          p.needs ? `${p.needs} việc cần bạn` : "",
          p.codes ? `${p.codes} mã` : "",
          p.deliveries ? `${p.deliveries} đơn đang giao` : "",
          p.bills ? `${p.bills} khoản sắp trừ` : "",
        ],
        " · ",
      ),
    trialEnds: (d) => `Hết dùng thử ${inDaysVi(d)}`,
    charges: (d) => `Trừ tiền ${inDaysVi(d)}`,
    spentYesterday: (a, n) => `Hôm qua đã chi ${a} · ${n} hoá đơn`,
    eta: (day) => `dự kiến ${day}`,
    tracking: "mã vận đơn",
    codeFrom: "Mã từ",
    pushTitle: "Bản tin sáng nay",
    trialPushTitle: (m, d) => `${m}: hết dùng thử ${inDaysVi(d)}`,
    renewPushTitle: (m, d) => `${m}: trừ tiền ${inDaysVi(d)}`,
    pushBody: "Mở để xem và huỷ nếu không dùng nữa.",
    emailSubject: (day) => `[MailVault] Bản tin ${day}`,
    more: (n) => `và ${n} mục khác`,
  },
  ja: {
    needs: "対応が必要",
    codes: "確認コード",
    deliveries: "配達中",
    bills: "まもなく請求",
    quiet: "今日は静かです。対応が必要なものはありません。",
    head: (p) =>
      joinParts(
        [
          p.needs ? `対応 ${p.needs}件` : "",
          p.codes ? `コード ${p.codes}件` : "",
          p.deliveries ? `配達中 ${p.deliveries}件` : "",
          p.bills ? `請求予定 ${p.bills}件` : "",
        ],
        " · ",
      ),
    trialEnds: (d) => `無料期間の終了：${inDaysJa(d)}`,
    charges: (d) => `請求：${inDaysJa(d)}`,
    spentYesterday: (a, n) => `昨日の支出 ${a}（${n}件）`,
    eta: (day) => `お届け予定 ${day}`,
    tracking: "追跡番号",
    codeFrom: "コード：",
    pushTitle: "今朝のブリーフィング",
    trialPushTitle: (m, d) => `${m}：無料期間が${inDaysJa(d)}終了`,
    renewPushTitle: (m, d) => `${m}：${inDaysJa(d)}請求`,
    pushBody: "開いて確認し、不要なら解約しましょう。",
    emailSubject: (day) => `[MailVault] ブリーフィング ${day}`,
    more: (n) => `ほか${n}件`,
  },
  en: {
    needs: "Needs you",
    codes: "Codes",
    deliveries: "On the way",
    bills: "Charges coming",
    quiet: "A quiet day: nothing needs you.",
    head: (p) =>
      joinParts(
        [
          p.needs ? `${p.needs} need${p.needs === 1 ? "s" : ""} you` : "",
          p.codes ? `${p.codes} code${p.codes === 1 ? "" : "s"}` : "",
          p.deliveries ? `${p.deliveries} on the way` : "",
          p.bills ? `${p.bills} charge${p.bills === 1 ? "" : "s"} coming` : "",
        ],
        " · ",
      ),
    trialEnds: (d) => `Trial ends ${inDaysEn(d)}`,
    charges: (d) => `Charges ${inDaysEn(d)}`,
    spentYesterday: (a, n) => `Spent yesterday ${a} · ${n} receipt${n === 1 ? "" : "s"}`,
    eta: (day) => `due ${day}`,
    tracking: "tracking",
    codeFrom: "Code from",
    pushTitle: "Your morning briefing",
    trialPushTitle: (m, d) => `${m}: trial ends ${inDaysEn(d)}`,
    renewPushTitle: (m, d) => `${m}: charges ${inDaysEn(d)}`,
    pushBody: "Open to review, and cancel if you no longer use it.",
    emailSubject: (day) => `[MailVault] Briefing ${day}`,
    more: (n) => `and ${n} more`,
  },
};

const LOCALE: Record<BriefingLang, string> = { vi: "vi-VN", ja: "ja-JP", en: "en-US" };

export function formatMoney(amountMinor: number, currency: string, lang: BriefingLang): string {
  const digits = ["JPY", "VND", "KRW", "IDR"].includes(currency) ? 0 : 2;
  try {
    return new Intl.NumberFormat(LOCALE[lang], {
      style: "currency",
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amountMinor / 10 ** digits);
  } catch {
    return `${(amountMinor / 10 ** digits).toFixed(digits)} ${currency}`;
  }
}

/** 2026-12-30 → "30/12" (vi), "12月30日" (ja), "Dec 30" (en). */
export function shortDay(day: string, lang: BriefingLang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
  if (!m) return day;
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (lang === "vi") return `${d}/${mo}`;
  if (lang === "ja") return `${mo}月${d}日`;
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mo - 1]} ${d}`;
}

function senderName(from: string | null): string {
  const raw = (from ?? "").trim();
  const m = /^\s*"?([^"<]*?)"?\s*</.exec(raw);
  const name = m?.[1]?.trim();
  if (name) return name.slice(0, 60);
  return (raw.replace(/[<>]/g, "").split("@")[0] || "—").slice(0, 60);
}

// ---------------------------------------------------------------------------------------
// Compose

const SECTION_LIMIT = 5;

interface MsgRow {
  id: string;
  header_from: string | null;
  envelope_from: string | null;
  subject: string | null;
  extracted_codes_json: string | null;
}

export async function composeBriefing(
  db: D1Database,
  settings: BriefingSettings,
  now = new Date(),
): Promise<BriefingDigest> {
  const lang = settings.lang;
  const c = COPY[lang];
  const day = localDay(now, settings.tzOffsetMin);
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const visible = visibleMessageSql("m");
  const baseWhere = `m.direction = 'IN' AND m.trashed_at IS NULL AND COALESCE(m.is_spam, 0) = 0
    AND COALESCE(m.auth_verdict, '') <> 'SPOOFED' AND ${visible}
    AND (m.screener_state IS NULL OR m.screener_state <> 'pending')`;

  // Needs you: unread, still in the inbox, written to the owner rather than broadcast —
  // the AI flagged a reply, or it is neither a list mail, a code, nor a receipt.
  const needsRows = await db
    .prepare(
      `SELECT m.id, m.header_from, m.envelope_from, m.subject, m.extracted_codes_json
         FROM messages m
        WHERE ${baseWhere} AND m.is_read = 0 AND COALESCE(m.archived, 0) = 0
          AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?2)
          AND m.received_at >= ?1
          AND (COALESCE(m.ai_needs_reply, 0) = 1 OR (
                m.list_unsubscribe IS NULL
            AND (m.extracted_codes_json IS NULL OR m.extracted_codes_json = '[]')
            AND NOT EXISTS (SELECT 1 FROM ledger_entries le WHERE le.message_id = m.id)))
        ORDER BY COALESCE(m.ai_needs_reply, 0) DESC, m.received_at DESC
        LIMIT 20`,
    )
    .bind(since, now.toISOString())
    .all<MsgRow>();
  const needsAll = needsRows.results ?? [];

  const codeRows = await db
    .prepare(
      `SELECT m.id, m.header_from, m.envelope_from, m.subject, m.extracted_codes_json
         FROM messages m
        WHERE ${baseWhere} AND m.received_at >= ?1
          AND m.extracted_codes_json IS NOT NULL AND m.extracted_codes_json <> '[]'
          -- An order number is not a sign-in code: money mail is the ledger's, not this list's.
          AND NOT EXISTS (SELECT 1 FROM ledger_entries le WHERE le.message_id = m.id)
        ORDER BY m.is_read ASC, m.received_at DESC
        LIMIT 20`,
    )
    .bind(since)
    .all<MsgRow>();
  const codesAll = codeRows.results ?? [];

  const shipRows = await db
    .prepare(
      `SELECT e.message_id, e.merchant, e.next_charge_at AS eta, e.tracking_ref, m.subject
         FROM ledger_entries e JOIN messages m ON m.id = e.message_id
        WHERE e.kind = 'shipping' AND e.status = 'active' AND e.occurred_at >= ?1 AND m.trashed_at IS NULL
        ORDER BY e.occurred_at DESC LIMIT 20`,
    )
    .bind(new Date(now.getTime() - 72 * 3_600_000).toISOString())
    .all<{ message_id: string; merchant: string; eta: string | null; tracking_ref: string | null; subject: string | null }>();
  // One line per merchant: "shipped" and "out for delivery" for the same parcel are one thing.
  const seen = new Set<string>();
  const shipAll = (shipRows.results ?? []).filter((r) => {
    const k = `${r.merchant}|${r.tracking_ref ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const subs = (await listSubscriptions(db, day)).filter(
    (s) => s.status !== "cancelled" && s.dueInDays !== null && s.dueInDays >= 0 && s.dueInDays <= 7,
  );

  const yStart = new Date(Date.parse(`${day}T00:00:00Z`) - settings.tzOffsetMin * 60_000 - 86_400_000).toISOString();
  const yEnd = new Date(Date.parse(yStart) + 86_400_000).toISOString();
  const yesterday = await spendByMerchant(db, yStart, yEnd);

  const sections: BriefingSection[] = [];
  const cut = <T>(rows: T[]) => ({ shown: rows.slice(0, SECTION_LIMIT), more: Math.max(0, rows.length - SECTION_LIMIT) });

  const needs = cut(needsAll);
  sections.push({
    id: "needs",
    title: c.needs,
    items: needs.shown.map((r) => ({
      messageId: r.id,
      title: senderName(r.header_from ?? r.envelope_from),
      detail: (r.subject ?? "").slice(0, 120),
    })),
    more: needs.more,
  });

  const codes = cut(codesAll);
  sections.push({
    id: "codes",
    title: c.codes,
    items: codes.shown.map((r) => ({
      messageId: r.id,
      title: `${c.codeFrom} ${senderName(r.header_from ?? r.envelope_from)}`,
      // The briefing is a summary that may be emailed: never the code itself.
      badge: "••••••",
    })),
    more: codes.more,
  });

  const ships = cut(shipAll);
  sections.push({
    id: "deliveries",
    title: c.deliveries,
    items: ships.shown.map((r) => ({
      messageId: r.message_id,
      title: r.merchant,
      detail: joinParts(
        [r.eta ? c.eta(shortDay(r.eta, lang)) : "", r.tracking_ref ? `${c.tracking} ${r.tracking_ref}` : "", r.eta || r.tracking_ref ? "" : (r.subject ?? "").slice(0, 80)],
        " · ",
      ),
    })),
    more: ships.more,
  });

  const billItems: BriefingItem[] = subs.slice(0, SECTION_LIMIT).map((s) => billItem(s, lang));
  if (yesterday.length > 0) {
    const totals = totalsByCurrency(yesterday)
      .map((t) => formatMoney(t.amountMinor, t.currency, lang))
      .join(" + ");
    billItems.push({ href: "/ledger", title: c.spentYesterday(totals, yesterday.reduce((n, r) => n + r.count, 0)) });
  }
  sections.push({ id: "bills", title: c.bills, items: billItems, more: Math.max(0, subs.length - SECTION_LIMIT) });

  const counts = {
    needs: needsAll.length,
    codes: codesAll.length,
    deliveries: shipAll.length,
    bills: subs.length,
  };
  const headline = c.head(counts) || c.quiet;
  return { day, lang, generatedAt: nowIso(), headline, sections, seen: false };
}

function billItem(s: LedgerSubscriptionView, lang: BriefingLang): BriefingItem {
  const c = COPY[lang];
  const amount = s.amountMinor !== null && s.currency ? formatMoney(s.amountMinor, s.currency, lang) : "";
  return {
    href: `/ledger?sub=${encodeURIComponent(s.id)}`,
    title: s.merchant,
    detail: joinParts([s.status === "trial" ? c.trialEnds(s.dueInDays ?? 0) : c.charges(s.dueInDays ?? 0), amount], " · "),
  };
}

export async function saveDigest(db: D1Database, d: BriefingDigest): Promise<void> {
  await db
    .prepare(
      `INSERT INTO briefing_digests (day, lang, body_json, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(day) DO UPDATE SET lang = excluded.lang, body_json = excluded.body_json,
         created_at = excluded.created_at, seen_at = NULL`,
    )
    .bind(d.day, d.lang, JSON.stringify(d), d.generatedAt)
    .run();
}

export async function getDigest(db: D1Database, day: string): Promise<BriefingDigest | null> {
  const row = await db
    .prepare(`SELECT body_json, seen_at FROM briefing_digests WHERE day = ?1`)
    .bind(day)
    .first<{ body_json: string; seen_at: string | null }>();
  if (!row) return null;
  try {
    return { ...(JSON.parse(row.body_json) as BriefingDigest), seen: Boolean(row.seen_at) };
  } catch {
    return null;
  }
}

export async function markDigestSeen(db: D1Database, day: string): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE briefing_digests SET seen_at = ?2 WHERE day = ?1 AND seen_at IS NULL`)
    .bind(day, nowIso())
    .run();
  return Boolean(res.meta.changes);
}

export function digestText(d: BriefingDigest, appOrigin: string | null): string {
  const lines = [d.headline, ""];
  for (const s of d.sections) {
    if (s.items.length === 0) continue;
    lines.push(`■ ${s.title}`);
    for (const i of s.items) lines.push(`  - ${i.title}${i.detail ? ` — ${i.detail}` : ""}${i.badge ? ` ${i.badge}` : ""}`);
    if (s.more > 0) lines.push(`  … ${COPY[d.lang].more(s.more)}`);
    lines.push("");
  }
  if (appOrigin) lines.push(`${appOrigin}/#/inbox`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------
// Scheduling

function timeToMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Due when the local clock has passed the chosen time today, within a 3-hour grace window. */
export function briefingDue(s: BriefingSettings, now: Date, lastRunDay: string | null): boolean {
  if (!s.enabled) return false;
  const day = localDay(now, s.tzOffsetMin);
  if (lastRunDay === day) return false;
  const since = localMinutes(now, s.tzOffsetMin) - timeToMin(s.time);
  return since >= 0 && since < 180;
}

async function sendBriefingEmail(env: Env, d: BriefingDigest): Promise<boolean> {
  const to = allowedEmails(env)[0];
  if (!to || !env.EMAIL) return false;
  const sender = await alertSender(env.DB);
  if (!sender) return false;
  const local = sender.address.split("@")[0] ?? "";
  const from = sender.via && local ? `${local}@${sender.via}` : sender.address;
  const origin = (env.APP_ORIGIN ?? "").split(",")[0]?.trim() || null;
  await env.EMAIL.send({
    from,
    to: [to],
    subject: COPY[d.lang].emailSubject(d.day),
    text: digestText(d, origin),
    ...(sender.via ? { replyTo: sender.address } : {}),
  });
  return true;
}

/**
 * Called on every cron tick (5 min). One settings read when nothing is due; when the chosen
 * time passes it writes today's digest, then pushes and/or emails if the owner opted in.
 */
export async function runBriefingTick(env: Env, now = new Date()): Promise<"skipped" | "written"> {
  const s = await getBriefingSettings(env.DB);
  if (!briefingDue(s, now, await getSetting(env.DB, "briefingLastRun"))) return "skipped";
  const day = localDay(now, s.tzOffsetMin);
  await setSetting(env.DB, "briefingLastRun", day);
  const digest = await composeBriefing(env.DB, s, now);
  await saveDigest(env.DB, digest);
  if (s.push) {
    try {
      await createNotice(env.DB, { kind: "briefing", refId: day, title: COPY[s.lang].pushTitle, body: digest.headline, url: "/#/inbox?briefing=1" });
      const out = await pushToAll(env, env.DB);
      if (out.sent > 0) {
        await env.DB.prepare(`UPDATE briefing_digests SET pushed_at = ?2 WHERE day = ?1`).bind(day, nowIso()).run();
      }
    } catch (err) {
      log.warn("briefing_push_failed", { error: err instanceof Error ? err.message : "error" });
    }
  }
  if (s.email) {
    try {
      if (await sendBriefingEmail(env, digest)) {
        await env.DB.prepare(`UPDATE briefing_digests SET emailed_at = ?2 WHERE day = ?1`).bind(day, nowIso()).run();
      }
    } catch (err) {
      log.warn("briefing_email_failed", { error: err instanceof Error ? err.message : "error" });
    }
  }
  log.info("briefing_written", { day, lang: s.lang, push: s.push, email: s.email });
  return "written";
}

/**
 * Hourly: trial ends and renewals within three days get one reminder per upcoming date.
 * Always recorded as a notice (the ledger shows it); pushed when push is configured.
 */
export async function runReminderTick(env: Env, now = new Date()): Promise<number> {
  const s = await getBriefingSettings(env.DB);
  // Daytime only (08:00–21:00 local): a reminder about a charge three days out can wait for
  // morning, and an unclaimed reminder is simply picked up by a later hourly run.
  const minute = localMinutes(now, s.tzOffsetMin);
  if (minute < 480 || minute >= 1260) return 0;
  const today = localDay(now, s.tzOffsetMin);
  const due = await claimDueReminders(env.DB, today, 3);
  if (due.length === 0) return 0;
  const c = COPY[s.lang];
  for (const sub of due) {
    const d = sub.dueInDays ?? 0;
    const amount = sub.amountMinor !== null && sub.currency ? ` · ${formatMoney(sub.amountMinor, sub.currency, s.lang)}` : "";
    await createNotice(env.DB, {
      kind: sub.status === "trial" ? "trial" : "renewal",
      refId: sub.id,
      title: sub.status === "trial" ? c.trialPushTitle(sub.merchant, d) : c.renewPushTitle(sub.merchant, d),
      body: `${c.pushBody}${amount}`,
      url: `/#/ledger?sub=${encodeURIComponent(sub.id)}`,
    });
  }
  try {
    await pushToAll(env, env.DB);
  } catch (err) {
    log.warn("ledger_reminder_push_failed", { error: err instanceof Error ? err.message : "error" });
  }
  log.info("ledger_reminders", { count: due.length });
  return due.length;
}
