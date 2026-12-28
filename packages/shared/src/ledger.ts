/**
 * Receipts & subscriptions ledger + daily briefing (MailVault M4).
 * Plain shapes shared by the Worker API and the SPA.
 */

export type LedgerKind = "receipt" | "order" | "subscription" | "renewal" | "trial" | "refund" | "shipping";
export type LedgerPeriod = "weekly" | "monthly" | "yearly";
export type LedgerSource = "jsonld" | "rule" | "ai" | "user";

export interface LedgerEntryView {
  id: string;
  messageId: string;
  aliasId: string | null;
  aliasAddress: string | null;
  kind: LedgerKind;
  merchant: string;
  merchantKey: string;
  /** Minor units (cents); whole units for JPY/VND. Null when no amount was found yet. */
  amountMinor: number | null;
  currency: string | null;
  occurredAt: string;
  period: LedgerPeriod | null;
  nextChargeAt: string | null;
  trialEndsAt: string | null;
  orderRef: string | null;
  trackingRef: string | null;
  source: LedgerSource;
  confidence: number;
  /** The line of the mail the amount was read from. */
  evidence: string | null;
  subject: string | null;
}

export interface LedgerMerchantTotal {
  merchant: string;
  merchantKey: string;
  currency: string;
  amountMinor: number;
  count: number;
}

export interface LedgerCurrencyTotal {
  currency: string;
  amountMinor: number;
}

export interface LedgerMonthPoint {
  month: string;
  totals: LedgerCurrencyTotal[];
}

export type LedgerSubscriptionStatus = "trial" | "active" | "cancelled";

export interface LedgerSubscriptionView {
  id: string;
  merchant: string;
  merchantKey: string;
  aliasId: string | null;
  aliasAddress: string | null;
  aliasStatus: string | null;
  amountMinor: number | null;
  currency: string | null;
  period: LedgerPeriod | null;
  nextChargeAt: string | null;
  trialEndsAt: string | null;
  status: LedgerSubscriptionStatus;
  lastMessageId: string | null;
  cancelledAt: string | null;
  /** Days until the next charge or trial end, in the caller's local calendar; null when unknown. */
  dueInDays: number | null;
}

export interface LedgerOverview {
  month: string;
  totals: LedgerCurrencyTotal[];
  merchants: LedgerMerchantTotal[];
  series: LedgerMonthPoint[];
  entries: LedgerEntryView[];
  subscriptions: LedgerSubscriptionView[];
  /** Messages the rules flagged and Workers AI has not read yet. */
  pendingAi: number;
}

export type BriefingLang = "vi" | "ja" | "en";

export interface BriefingSettings {
  enabled: boolean;
  /** Local wall-clock time, HH:MM. */
  time: string;
  /** Minutes east of UTC (420 = UTC+7, 540 = UTC+9). */
  tzOffsetMin: number;
  lang: BriefingLang;
  push: boolean;
  email: boolean;
}

export interface BriefingItem {
  /** Message to open, when the line is about one. */
  messageId?: string;
  /** In-app route, when the line is about something else (a subscription). */
  href?: string;
  title: string;
  detail?: string;
  /** Masked when it is a code: the briefing never repeats a secret in clear. */
  badge?: string;
}

export interface BriefingSection {
  id: "needs" | "codes" | "deliveries" | "bills";
  title: string;
  items: BriefingItem[];
  more: number;
}

export interface BriefingDigest {
  day: string;
  lang: BriefingLang;
  generatedAt: string;
  headline: string;
  sections: BriefingSection[];
  seen: boolean;
}
