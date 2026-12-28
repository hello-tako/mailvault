/**
 * Pure helpers for Gmail-exit: the per-account price comparison, the importer's progress
 * numbers, and how a gateway sign-in failure reads in the setup wizard. Kept free of React
 * so they are unit-tested directly.
 */
import { SAAS_PLAN_CATALOG } from "@mailvault/shared/constants";

/**
 * Google Workspace Business Starter, per user per month on an annual plan (USD), as listed on
 * https://workspace.google.com/pricing in December 2026. Shown with its source on the page.
 */
export const WORKSPACE_STARTER_USD = 7;

export interface PriceCompare {
  people: number;
  workspaceUsd: number;
  proUsd: number;
  freeFits: boolean;
  /** What the cheaper MailVault option saves against Workspace (0 when it does not). */
  savingUsd: number;
  bestPlan: "FREE" | "PRO";
}

/**
 * Workspace charges per person; MailVault per account. One person with one domain and a few
 * addresses fits Free; anything more is Pro at a flat price for the whole account.
 */
export function comparePrice(people: number, addressesNeeded = people): PriceCompare {
  const n = Math.max(1, Math.min(50, Math.round(people)));
  const free = SAAS_PLAN_CATALOG.FREE;
  const pro = SAAS_PLAN_CATALOG.PRO;
  const freeFits = n <= free.seatsLimit && addressesNeeded <= free.aliasesLimit;
  const workspaceUsd = WORKSPACE_STARTER_USD * n;
  const ours = freeFits ? free.priceUsdMonthly : pro.priceUsdMonthly;
  return {
    people: n,
    workspaceUsd,
    proUsd: pro.priceUsdMonthly,
    freeFits,
    savingUsd: Math.max(0, workspaceUsd - ours),
    bestPlan: freeFits ? "FREE" : "PRO",
  };
}

export function usd(n: number): string {
  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

export interface ImportProgressView {
  processed: number;
  total: number;
  pct: number;
  /** Indeterminate while the folder counts have not arrived yet. */
  indeterminate: boolean;
}

export function importProgress(job: {
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedLarge: number;
  failed: number;
  status: string;
}): ImportProgressView {
  const processed = job.imported + job.skippedDuplicate + job.skippedLarge + job.failed;
  const total = Math.max(job.total, processed);
  if (job.status === "done") return { processed, total, pct: 100, indeterminate: false };
  if (total === 0) return { processed, total, pct: 0, indeterminate: job.status === "running" || job.status === "queued" };
  return { processed, total, pct: Math.min(99, Math.floor((processed / total) * 100)), indeterminate: false };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** i18n key for a gateway sign-in failure, phrased as what to fix. */
export function failureKey(outcome: string): string {
  switch (outcome) {
    case "bad_password":
      return "gx.fail.badPassword";
    case "unknown_user":
      return "gx.fail.unknownUser";
    case "locked":
      return "gx.fail.locked";
    case "revoked":
      return "gx.fail.revoked";
    case "scope":
      return "gx.fail.scope";
    case "inactive":
      return "gx.fail.inactive";
    default:
      return "gx.fail.other";
  }
}

/** i18n key for an importer error code. */
export function importErrorKey(code: string | null): string | null {
  if (!code) return null;
  const known = ["auth_failed", "connect_failed", "tls_failed", "host_not_found", "host_blocked", "expired", "limit_reached", "source_error", "alias_gone"];
  return known.includes(code) ? `gx.imp.err.${code.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())}` : "gx.imp.err.other";
}

/** Gmail's own app passwords are 16 letters shown in groups; accept them pasted any way. */
export function cleanGooglePassword(raw: string): string {
  return raw.replace(/\s+/g, "");
}

export const GOOGLE_LINKS = {
  appPasswords: "https://myaccount.google.com/apppasswords",
  twoStep: "https://myaccount.google.com/signinoptions/twosv",
  imapSettings: "https://mail.google.com/mail/u/0/#settings/fwdandpop",
  sendAs: "https://mail.google.com/mail/u/0/#settings/accounts",
} as const;
