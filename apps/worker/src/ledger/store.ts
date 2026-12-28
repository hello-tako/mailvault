import type {
  LedgerCurrencyTotal,
  LedgerEntryView,
  LedgerKind,
  LedgerMerchantTotal,
  LedgerMonthPoint,
  LedgerPeriod,
  LedgerSource,
  LedgerSubscriptionStatus,
  LedgerSubscriptionView,
} from "@mailvault/shared";
import { newId, nowIso } from "../lib/util";
import { addPeriod, type LedgerExtraction } from "./extract";

/** Kinds that move money out of the account. A refund moves it back. */
export const SPEND_KINDS: LedgerKind[] = ["receipt", "order", "subscription", "renewal"];
const RECURRING_KINDS = new Set<LedgerKind>(["subscription", "renewal", "trial"]);

interface EntryRow {
  id: string;
  message_id: string;
  alias_id: string | null;
  alias_address: string | null;
  kind: LedgerKind;
  merchant: string;
  merchant_key: string;
  amount_minor: number | null;
  currency: string | null;
  occurred_at: string;
  period: LedgerPeriod | null;
  next_charge_at: string | null;
  trial_ends_at: string | null;
  order_ref: string | null;
  tracking_ref: string | null;
  source: LedgerSource;
  confidence: number;
  evidence: string | null;
  subject: string | null;
}

function entryView(r: EntryRow): LedgerEntryView {
  return {
    id: r.id,
    messageId: r.message_id,
    aliasId: r.alias_id,
    aliasAddress: r.alias_address,
    kind: r.kind,
    merchant: r.merchant,
    merchantKey: r.merchant_key,
    amountMinor: r.amount_minor === null ? null : Number(r.amount_minor),
    currency: r.currency,
    occurredAt: r.occurred_at,
    period: r.period,
    nextChargeAt: r.next_charge_at,
    trialEndsAt: r.trial_ends_at,
    orderRef: r.order_ref,
    trackingRef: r.tracking_ref,
    source: r.source,
    confidence: Number(r.confidence),
    evidence: r.evidence,
    subject: r.subject,
  };
}

export interface RecordLedgerInput {
  messageId: string;
  aliasId: string | null;
  receivedAt: string;
  extraction: LedgerExtraction;
}

/**
 * Records one reading. Idempotent per message (ingest commits can be retried): the first
 * reading wins, and a recurring kind updates the subscription it belongs to.
 */
export async function recordLedger(db: D1Database, input: RecordLedgerInput): Promise<string | null> {
  const x = input.extraction;
  const now = nowIso();
  const id = newId();
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO ledger_entries
         (id, message_id, alias_id, kind, merchant, merchant_key, amount_minor, currency, occurred_at,
          period, next_charge_at, trial_ends_at, order_ref, tracking_ref, source, confidence, evidence,
          status, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 'active', ?18, ?18
       WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?2)`,
    )
    .bind(
      id,
      input.messageId,
      input.aliasId,
      x.kind,
      x.merchant.slice(0, 80),
      x.merchantKey.slice(0, 120),
      x.amountMinor,
      x.currency,
      input.receivedAt,
      x.period,
      x.nextChargeAt,
      x.trialEndsAt,
      x.orderRef,
      x.trackingRef,
      x.source,
      x.confidence,
      x.evidence,
      now,
    )
    .run();
  if (!res.meta.changes) return null;

  if (x.needsAi) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO ledger_candidates (message_id, hint_kind, attempts, enqueued_at) VALUES (?1, ?2, 0, ?3)`,
      )
      .bind(input.messageId, x.kind, now)
      .run();
  }
  if (RECURRING_KINDS.has(x.kind)) {
    await upsertSubscription(db, { ...input, entryId: id });
  }
  return id;
}

async function upsertSubscription(
  db: D1Database,
  input: RecordLedgerInput & { entryId: string },
): Promise<void> {
  const x = input.extraction;
  const now = nowIso();
  const status: LedgerSubscriptionStatus = x.kind === "trial" ? "trial" : "active";
  let next = x.nextChargeAt;
  if (!next && x.kind !== "trial" && x.period) next = addPeriod(input.receivedAt, x.period);
  // A new charge after a cancellation means it is still charging: it comes back as active.
  // A trial notice after a cancellation does not undo the cancellation.
  await db
    .prepare(
      `INSERT INTO ledger_subscriptions
         (id, merchant, merchant_key, alias_id, alias_key, amount_minor, currency, period, next_charge_at,
          trial_ends_at, status, last_entry_id, last_message_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
       ON CONFLICT (merchant_key, alias_key) DO UPDATE SET
         merchant        = excluded.merchant,
         amount_minor    = COALESCE(excluded.amount_minor, ledger_subscriptions.amount_minor),
         currency        = COALESCE(excluded.currency, ledger_subscriptions.currency),
         period          = COALESCE(excluded.period, ledger_subscriptions.period),
         next_charge_at  = COALESCE(excluded.next_charge_at, ledger_subscriptions.next_charge_at),
         trial_ends_at   = CASE WHEN excluded.status = 'trial'
                                THEN COALESCE(excluded.trial_ends_at, ledger_subscriptions.trial_ends_at)
                                ELSE NULL END,
         status          = CASE
                             WHEN ledger_subscriptions.status = 'cancelled' AND excluded.status = 'trial' THEN 'cancelled'
                             ELSE excluded.status END,
         cancelled_at    = CASE
                             WHEN ledger_subscriptions.status = 'cancelled' AND excluded.status = 'trial'
                             THEN ledger_subscriptions.cancelled_at ELSE NULL END,
         last_entry_id   = excluded.last_entry_id,
         last_message_id = excluded.last_message_id,
         updated_at      = excluded.updated_at`,
    )
    .bind(
      newId(),
      x.merchant.slice(0, 80),
      x.merchantKey.slice(0, 120),
      input.aliasId,
      input.aliasId ?? "",
      x.amountMinor,
      x.currency,
      x.period,
      next,
      x.trialEndsAt,
      status,
      input.entryId,
      input.messageId,
      now,
    )
    .run();
}

/** Applies what Workers AI read to an entry that had no amount. Never overwrites a rule/JSON-LD amount. */
export async function applyAiReading(
  db: D1Database,
  messageId: string,
  reading: { amountMinor: number; currency: string; merchant: string | null; period: LedgerPeriod | null },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE ledger_entries
          SET amount_minor = ?2, currency = ?3, merchant = COALESCE(?4, merchant), period = COALESCE(period, ?5),
              source = 'ai', confidence = 0.55, updated_at = ?6
        WHERE message_id = ?1 AND amount_minor IS NULL AND status = 'active'`,
    )
    .bind(messageId, reading.amountMinor, reading.currency, reading.merchant, reading.period, nowIso())
    .run();
  if (!res.meta.changes) return false;
  await db
    .prepare(
      `UPDATE ledger_subscriptions
          SET amount_minor = COALESCE(amount_minor, ?2), currency = COALESCE(currency, ?3),
              period = COALESCE(period, ?4), updated_at = ?5
        WHERE last_message_id = ?1`,
    )
    .bind(messageId, reading.amountMinor, reading.currency, reading.period, nowIso())
    .run();
  return true;
}

// ---------------------------------------------------------------------------------------
// Reads

const ENTRY_SELECT = `
  SELECT e.id, e.message_id, e.alias_id, a.address AS alias_address, e.kind, e.merchant, e.merchant_key,
         e.amount_minor, e.currency, e.occurred_at, e.period, e.next_charge_at, e.trial_ends_at, e.order_ref,
         e.tracking_ref, e.source, e.confidence, e.evidence, m.subject AS subject
    FROM ledger_entries e
    LEFT JOIN aliases a ON a.id = e.alias_id
    LEFT JOIN messages m ON m.id = e.message_id`;

export async function listEntries(
  db: D1Database,
  opts: { fromIso: string; toIso: string; limit?: number; kinds?: LedgerKind[] },
): Promise<LedgerEntryView[]> {
  const kinds = opts.kinds ?? null;
  const placeholders = kinds ? kinds.map((_, i) => `?${i + 4}`).join(",") : "";
  const { results } = await db
    .prepare(
      `${ENTRY_SELECT}
        WHERE e.status = 'active' AND e.occurred_at >= ?1 AND e.occurred_at < ?2
          ${kinds ? `AND e.kind IN (${placeholders})` : ""}
          AND (m.id IS NULL OR m.trashed_at IS NULL)
        ORDER BY e.occurred_at DESC
        LIMIT ?3`,
    )
    .bind(opts.fromIso, opts.toIso, Math.min(opts.limit ?? 200, 500), ...(kinds ?? []))
    .all<EntryRow>();
  return (results ?? []).map(entryView);
}

/**
 * Spend in a window. An order confirmation and its payment receipt name the same order, so
 * entries that share (merchant, order number) count once, at their largest amount.
 */
export async function spendByMerchant(
  db: D1Database,
  fromIso: string,
  toIso: string,
): Promise<LedgerMerchantTotal[]> {
  const { results } = await db
    .prepare(
      `SELECT merchant_key, MAX(merchant) AS merchant, currency, SUM(amt) AS amount_minor, COUNT(*) AS n
         FROM (
           SELECT e.merchant_key, e.merchant, e.currency,
                  MAX(CASE WHEN e.kind = 'refund' THEN -e.amount_minor ELSE e.amount_minor END) AS amt
             FROM ledger_entries e
             LEFT JOIN messages m ON m.id = e.message_id
            WHERE e.status = 'active' AND e.amount_minor IS NOT NULL AND e.currency IS NOT NULL
              AND e.kind IN ('receipt','order','subscription','renewal','refund')
              AND e.occurred_at >= ?1 AND e.occurred_at < ?2
              AND (m.id IS NULL OR m.trashed_at IS NULL)
            GROUP BY e.merchant_key, e.currency, e.kind = 'refund', COALESCE(e.order_ref, e.id)
         )
        GROUP BY merchant_key, currency
        ORDER BY amount_minor DESC`,
    )
    .bind(fromIso, toIso)
    .all<{ merchant_key: string; merchant: string; currency: string; amount_minor: number; n: number }>();
  return (results ?? []).map((r) => ({
    merchant: r.merchant,
    merchantKey: r.merchant_key,
    currency: r.currency,
    amountMinor: Number(r.amount_minor),
    count: Number(r.n),
  }));
}

export function totalsByCurrency(rows: LedgerMerchantTotal[]): LedgerCurrencyTotal[] {
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.currency, (map.get(r.currency) ?? 0) + r.amountMinor);
  return [...map.entries()]
    .map(([currency, amountMinor]) => ({ currency, amountMinor }))
    .sort((a, b) => b.amountMinor - a.amountMinor);
}

/** Local calendar month window as UTC instants. `month` is YYYY-MM in the owner's zone. */
export function monthWindow(month: string, tzOffsetMin: number): { fromIso: string; toIso: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const from = Date.UTC(y, m - 1, 1) - tzOffsetMin * 60_000;
  const to = Date.UTC(y, m, 1) - tzOffsetMin * 60_000;
  return { fromIso: new Date(from).toISOString(), toIso: new Date(to).toISOString() };
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

export async function monthlySeries(
  db: D1Database,
  month: string,
  tzOffsetMin: number,
  count = 6,
): Promise<LedgerMonthPoint[]> {
  const months = Array.from({ length: count }, (_, i) => shiftMonth(month, i - count + 1));
  const out: LedgerMonthPoint[] = [];
  for (const mo of months) {
    const w = monthWindow(mo, tzOffsetMin);
    out.push({ month: mo, totals: totalsByCurrency(await spendByMerchant(db, w.fromIso, w.toIso)) });
  }
  return out;
}

interface SubRow {
  id: string;
  merchant: string;
  merchant_key: string;
  alias_id: string | null;
  alias_address: string | null;
  alias_status: string | null;
  amount_minor: number | null;
  currency: string | null;
  period: LedgerPeriod | null;
  next_charge_at: string | null;
  trial_ends_at: string | null;
  status: LedgerSubscriptionStatus;
  last_message_id: string | null;
  cancelled_at: string | null;
  reminded_for: string | null;
}

function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);
}

export function dueDay(s: { status: string; trial_ends_at: string | null; next_charge_at: string | null }): string | null {
  return (s.status === "trial" ? (s.trial_ends_at ?? s.next_charge_at) : s.next_charge_at)?.slice(0, 10) ?? null;
}

function subView(r: SubRow, today: string): LedgerSubscriptionView {
  const due = dueDay(r);
  return {
    id: r.id,
    merchant: r.merchant,
    merchantKey: r.merchant_key,
    aliasId: r.alias_id,
    aliasAddress: r.alias_address,
    aliasStatus: r.alias_status,
    amountMinor: r.amount_minor === null ? null : Number(r.amount_minor),
    currency: r.currency,
    period: r.period,
    nextChargeAt: r.next_charge_at,
    trialEndsAt: r.trial_ends_at,
    status: r.status,
    lastMessageId: r.last_message_id,
    cancelledAt: r.cancelled_at,
    dueInDays: due ? daysBetween(today, due) : null,
  };
}

const SUB_SELECT = `
  SELECT s.id, s.merchant, s.merchant_key, s.alias_id, a.address AS alias_address, a.status AS alias_status,
         s.amount_minor, s.currency, s.period, s.next_charge_at, s.trial_ends_at, s.status, s.last_message_id,
         s.cancelled_at, s.reminded_for
    FROM ledger_subscriptions s
    LEFT JOIN aliases a ON a.id = s.alias_id`;

export async function listSubscriptions(db: D1Database, today: string): Promise<LedgerSubscriptionView[]> {
  const { results } = await db
    .prepare(`${SUB_SELECT} ORDER BY s.status = 'cancelled', COALESCE(s.trial_ends_at, s.next_charge_at, '9999') ASC`)
    .all<SubRow>();
  return (results ?? []).map((r) => subView(r, today));
}

export async function getSubscription(db: D1Database, id: string, today: string): Promise<LedgerSubscriptionView | null> {
  const row = await db.prepare(`${SUB_SELECT} WHERE s.id = ?1`).bind(id).first<SubRow>();
  return row ? subView(row, today) : null;
}

export async function setSubscriptionStatus(
  db: D1Database,
  id: string,
  status: LedgerSubscriptionStatus,
): Promise<boolean> {
  const now = nowIso();
  const res = await db
    .prepare(
      `UPDATE ledger_subscriptions
          SET status = ?2, cancelled_at = CASE WHEN ?2 = 'cancelled' THEN ?3 ELSE NULL END, updated_at = ?3
        WHERE id = ?1`,
    )
    .bind(id, status, now)
    .run();
  return Boolean(res.meta.changes);
}

export async function dismissEntry(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE ledger_entries SET status = 'dismissed', updated_at = ?2 WHERE id = ?1 AND status = 'active'`)
    .bind(id, nowIso())
    .run();
  await db.prepare(`DELETE FROM ledger_candidates WHERE message_id = (SELECT message_id FROM ledger_entries WHERE id = ?1)`).bind(id).run();
  return Boolean(res.meta.changes);
}

export async function correctEntry(
  db: D1Database,
  id: string,
  patch: { amountMinor?: number | null; currency?: string | null; merchant?: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE ledger_entries
          SET amount_minor = CASE WHEN ?2 THEN ?3 ELSE amount_minor END,
              currency     = CASE WHEN ?4 THEN ?5 ELSE currency END,
              merchant     = COALESCE(?6, merchant),
              source = 'user', confidence = 1, updated_at = ?7
        WHERE id = ?1 AND status = 'active'`,
    )
    .bind(
      id,
      patch.amountMinor !== undefined ? 1 : 0,
      patch.amountMinor ?? null,
      patch.currency !== undefined ? 1 : 0,
      patch.currency ?? null,
      patch.merchant ?? null,
      nowIso(),
    )
    .run();
  if (res.meta.changes) {
    await db.prepare(`DELETE FROM ledger_candidates WHERE message_id = (SELECT message_id FROM ledger_entries WHERE id = ?1)`).bind(id).run();
  }
  return Boolean(res.meta.changes);
}

export async function countPendingAi(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM ledger_candidates`).first<{ c: number }>();
  return Number(row?.c ?? 0);
}

/**
 * Subscriptions whose charge or trial end falls within `days` of `today` and that have not
 * been reminded about that date yet. Marks them reminded in the same pass.
 */
export async function claimDueReminders(
  db: D1Database,
  today: string,
  days = 3,
): Promise<LedgerSubscriptionView[]> {
  const { results } = await db.prepare(`${SUB_SELECT} WHERE s.status != 'cancelled'`).all<SubRow>();
  const due: LedgerSubscriptionView[] = [];
  for (const r of results ?? []) {
    const day = dueDay(r);
    if (!day) continue;
    const inDays = daysBetween(today, day);
    if (inDays < 0 || inDays > days || r.reminded_for === day) continue;
    const res = await db
      .prepare(`UPDATE ledger_subscriptions SET reminded_for = ?2 WHERE id = ?1 AND COALESCE(reminded_for, '') != ?2`)
      .bind(r.id, day)
      .run();
    if (res.meta.changes) due.push(subView(r, today));
  }
  return due;
}

// ---------------------------------------------------------------------------------------
// Notices (what a payload-free push was about)

export async function createNotice(
  db: D1Database,
  n: { kind: "briefing" | "trial" | "renewal"; refId: string | null; title: string; body: string; url: string },
): Promise<string> {
  const id = newId();
  await db
    .prepare(
      `INSERT INTO ledger_notices (id, kind, ref_id, title, body, url, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(id, n.kind, n.refId, n.title.slice(0, 120), n.body.slice(0, 240), n.url, nowIso())
    .run();
  // Keep the table small: a notice is only useful for the minutes after its push.
  await db
    .prepare(`DELETE FROM ledger_notices WHERE created_at < ?1`)
    .bind(new Date(Date.now() - 7 * 86_400_000).toISOString())
    .run();
  return id;
}

/** The newest notice not yet shown, created in the last `windowMin` minutes; marks it shown. */
export async function takeNotice(
  db: D1Database,
  windowMin = 15,
): Promise<{ id: string; kind: string; title: string; body: string; url: string } | null> {
  const since = new Date(Date.now() - windowMin * 60_000).toISOString();
  const row = await db
    .prepare(
      `SELECT id, kind, title, body, url FROM ledger_notices
        WHERE shown_at IS NULL AND created_at >= ?1 ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(since)
    .first<{ id: string; kind: string; title: string; body: string; url: string }>();
  if (!row) return null;
  const res = await db
    .prepare(`UPDATE ledger_notices SET shown_at = ?2 WHERE id = ?1 AND shown_at IS NULL`)
    .bind(row.id, nowIso())
    .run();
  return res.meta.changes ? row : null;
}
