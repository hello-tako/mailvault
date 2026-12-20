/**
 * Runtime constants, enums, and pure presentation helpers with ZERO `zod` imports.
 *
 * The web app imports runtime values from `@mailvault/shared/constants` so `zod` stays
 * completely out of the browser bundle. Only `import type` may reference schema files.
 */

import type { RuleAction, RuleMatch } from "./rules";

export * from "./enums";

// ── Bulk message actions (mirrors `./api`) ───────────────────────────────────

export const BulkMessageAction = {
  Read: "read",
  Unread: "unread",
  Star: "star",
  Unstar: "unstar",
  Archive: "archive",
  Unarchive: "unarchive",
  Trash: "trash",
  Untrash: "untrash",
  Spam: "spam",
  NotSpam: "not_spam",
  Unsnooze: "unsnooze",
  Delete: "delete",
} as const;
export type BulkMessageAction = (typeof BulkMessageAction)[keyof typeof BulkMessageAction];

// ── Portal link bounds (single source of truth for `./portal`) ───────────────

/** Shorter than a buyer needs to paste a code; longer than an order should stay open. */
export const PORTAL_TTL_MIN_MINUTES = 5;
export const PORTAL_TTL_MAX_MINUTES = 10080;
export const PORTAL_TTL_DEFAULT_MINUTES = 60;
export const PORTAL_MAX_VIEWS_CAP = 1000;
export const PORTAL_LABEL_MAX_LENGTH = 80;

// ── Sending limits (mirrors `./send`) ────────────────────────────────────────

const MAX_TOTAL_BYTES = 15 * 1024 * 1024;

export const SEND_LIMITS = {
  /** Combined to + cc + bcc, as one message. */
  maxRecipients: 50,
  /** Subject is capped by Email Sending at 998 characters. */
  maxSubjectChars: 998,
  /** Whole message including body and attachments, measured in UTF-8 bytes. */
  maxTotalBytes: MAX_TOTAL_BYTES,
  /** Maximum single binary-streamed staged attachment size (Cloudflare 25 MiB ceiling). */
  maxStageAttachmentBytes: 25 * 1024 * 1024,
  /** Our own guard on how many addresses one person may compose at once. */
  maxDraftAddresses: 50,
  /** Our own guard on how many files one message may carry. Cloudflare counts bytes, not files. */
  maxAttachments: 8,
  /**
   * Base64 of a whole message's worth of bytes: four characters for every three, so this is the
   * ceiling on the *encoded* form.
   */
  maxTotalBase64Chars: Math.ceil(MAX_TOTAL_BYTES / 3) * 4,
} as const;

// ── Alias local-part rules (mirrors `./alias`) ───────────────────────────────

export const LOCAL_PART_MAX_LENGTH = 64;
export const LABEL_MAX_LENGTH = 120;
export const NOTES_MAX_LENGTH = 1000;

/** System-reserved local parts that could collide with future control addresses. */
export const RESERVED_LOCAL_PARTS = [
  "postmaster",
  "abuse",
  "admin",
  "administrator",
  "root",
  "webmaster",
  "hostmaster",
  "mailer-daemon",
  "daemon",
  "noreply",
  "no-reply",
  "security",
];

const LOCAL_PART_ALLOWED = /^[a-z0-9._-]+$/;

export function isValidLocalPart(localPart: string): boolean {
  if (localPart.length === 0 || localPart.length > LOCAL_PART_MAX_LENGTH) return false;
  if (!LOCAL_PART_ALLOWED.test(localPart)) return false;
  if (localPart.startsWith(".") || localPart.endsWith(".")) return false;
  if (localPart.startsWith("-") || localPart.endsWith("-")) return false;
  if (localPart.startsWith("_") || localPart.endsWith("_")) return false;
  if (localPart.includes("..")) return false;
  if (RESERVED_LOCAL_PARTS.includes(localPart)) return false;
  return true;
}

/** Lowercase + trim a user-supplied local part before validation. */
export function normalizeLocalPartInput(input: string): string {
  return input.trim().toLowerCase();
}

/** The wording of each reason, so the same rule can speak the reader's language. */
export interface LocalPartPhrases {
  empty: string;
  tooLong: (max: number, actual: number) => string;
  badChar: (ch: string) => string;
  doubleDot: string;
  startsWith: string;
  endsWith: string;
  reserved: (value: string) => string;
}

export const EN_LOCAL_PART: LocalPartPhrases = {
  empty: "Enter the name you want before the @",
  tooLong: (max, actual) => `At most ${max} characters (this is ${actual})`,
  badChar: (ch) => `“${ch}” is not allowed — use letters a-z, numbers, dot, dash or underscore`,
  doubleDot: "No two dots in a row",
  startsWith: "Cannot start with a dot, dash or underscore",
  endsWith: "Cannot end with a dot, dash or underscore",
  reserved: (value) => `“${value}” is reserved for system addresses`,
};

/**
 * Why a name typed by a person will not work, phrased so they can fix it. Null means the
 * normalized name is acceptable.
 */
export function localPartProblem(raw: string, phrases: LocalPartPhrases = EN_LOCAL_PART): string | null {
  const value = normalizeLocalPartInput(raw);
  if (!value) return phrases.empty;
  if (value.length > LOCAL_PART_MAX_LENGTH) return phrases.tooLong(LOCAL_PART_MAX_LENGTH, value.length);
  const bad = value.match(/[^a-z0-9._-]/);
  if (bad) return phrases.badChar(bad[0] as string);
  if (value.includes("..")) return phrases.doubleDot;
  if (/^[._-]/.test(value)) return phrases.startsWith;
  if (/[._-]$/.test(value)) return phrases.endsWith;
  if (RESERVED_LOCAL_PARTS.includes(value)) return phrases.reserved(value);
  return null;
}

/** True when the normalized name is usable. */
export function isUsableLocalPartInput(raw: string): boolean {
  return localPartProblem(raw) === null;
}

/** Turn an arbitrary service name (e.g. "GitHub HQ!") into a safe prefix ("github-hq"). */
export function sanitizeServicePrefix(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .replace(/[-._]{2,}/g, "-")
    .slice(0, 30);
}

// ── Mailbox rule description (single source of truth for `./rules`) ──────────

/** The wording of a rule summary. English by default; the app passes its own language. */
export interface RulePhrases {
  from: (domain: string) => string;
  subjectContains: (text: string) => string;
  inDomain: string;
  onAlias: string;
  withCode: string;
  withoutCode: string;
  withAttachment: string;
  withoutAttachment: string;
  archived: string;
  tagged: (tag: string) => string;
  join: string;
  byRule: string;
  everything: string;
}

export const EN_RULE: RulePhrases = {
  from: (domain) => `from ${domain}`,
  subjectContains: (text) => `subject contains “${text}”`,
  inDomain: "in this domain",
  onAlias: "on this alias",
  withCode: "with a code",
  withoutCode: "without a code",
  withAttachment: "with an attachment",
  withoutAttachment: "without an attachment",
  archived: "archived",
  tagged: (tag) => `tagged “${tag}”`,
  join: " + ",
  byRule: " by rule: ",
  everything: "everything",
};

/**
 * How a rule was described at the moment it acted — kept on the message so an old
 * archive can still be explained after the rule itself is edited or removed.
 */
export function describeRule(
  match: RuleMatch,
  action: RuleAction,
  phrases: RulePhrases = EN_RULE,
): string {
  const when = [
    match.senderDomain ? phrases.from(match.senderDomain) : null,
    match.subjectContains ? phrases.subjectContains(match.subjectContains) : null,
    match.domainId ? phrases.inDomain : null,
    match.aliasId ? phrases.onAlias : null,
    match.hasCode === true ? phrases.withCode : null,
    match.hasCode === false ? phrases.withoutCode : null,
    match.hasAttachment === true ? phrases.withAttachment : null,
    match.hasAttachment === false ? phrases.withoutAttachment : null,
  ].filter(Boolean);
  const do_ = [
    action.archive ? phrases.archived : null,
    action.tag ? phrases.tagged(action.tag) : null,
    action.extractMode ? `extract:${action.extractMode}` : null,
    action.webhookUrl ? "webhook" : null,
  ].filter(Boolean);
  return `${do_.join(phrases.join)}${phrases.byRule}${when.join(", ") || phrases.everything}`;
}

// ── Commercial SaaS plans (single source of truth for `./mail-v5`) ───────────

export type SaasPlanTier = "FREE" | "PRO" | "TEAM" | "AGENCY";
export type PaidPlanTier = "PRO" | "TEAM" | "AGENCY";

export const SAAS_PLAN_ORDER: readonly SaasPlanTier[] = ["FREE", "PRO", "TEAM", "AGENCY"];

export interface PlanEntitlements {
  tier: SaasPlanTier;
  name: string;
  priceUsdMonthly: number;
  priceVndMonthly: number;
  seatsLimit: number;
  domainsLimit: number;
  aliasesLimit: number;
  sendsPerDayLimit: number;
  aiRequestsPerDay: number;
  byocFleetAutoUpdate: boolean;
  sharedInbox: boolean;
  /** Retained for type compatibility; always false until MAILBOX_SHARD is bound and read/write. */
  doSqliteSharding: boolean;
}

export const SAAS_PLAN_CATALOG: Record<SaasPlanTier, PlanEntitlements> = {
  FREE: {
    tier: "FREE",
    name: "Starter BYOC",
    priceUsdMonthly: 0,
    priceVndMonthly: 0,
    seatsLimit: 1,
    domainsLimit: 1,
    aliasesLimit: 5,
    sendsPerDayLimit: 50,
    aiRequestsPerDay: 10,
    byocFleetAutoUpdate: false,
    sharedInbox: false,
    doSqliteSharding: false,
  },
  PRO: {
    tier: "PRO",
    name: "Pro Sovereign",
    priceUsdMonthly: 9,
    priceVndMonthly: 229_000,
    seatsLimit: 3,
    domainsLimit: 5,
    aliasesLimit: 50,
    sendsPerDayLimit: 300,
    aiRequestsPerDay: 100,
    byocFleetAutoUpdate: true,
    sharedInbox: false,
    doSqliteSharding: false,
  },
  TEAM: {
    tier: "TEAM",
    name: "Team Shared Mail",
    priceUsdMonthly: 29,
    priceVndMonthly: 729_000,
    seatsLimit: 15,
    domainsLimit: 25,
    aliasesLimit: 250,
    sendsPerDayLimit: 1000,
    aiRequestsPerDay: 500,
    byocFleetAutoUpdate: true,
    sharedInbox: true,
    doSqliteSharding: false,
  },
  AGENCY: {
    tier: "AGENCY",
    name: "Agency Fleet Enterprise",
    priceUsdMonthly: 79,
    priceVndMonthly: 1_990_000,
    seatsLimit: 100,
    domainsLimit: 250,
    aliasesLimit: 2000,
    sendsPerDayLimit: 3000,
    aiRequestsPerDay: 2000,
    byocFleetAutoUpdate: true,
    sharedInbox: true,
    doSqliteSharding: false,
  },
};
