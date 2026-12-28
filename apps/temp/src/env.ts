import type { TempInbox } from "./inbox/do";

/** Bindings of the standalone `mailvault-temp` worker (separate free Cloudflare account). */
export interface Env {
  TEMP_INBOX: DurableObjectNamespace<TempInbox>;
  TEMP_DB: D1Database;
  /** Optional: Workers Analytics Engine dataset for funnel + budget points. */
  TEMP_EVENTS?: AnalyticsEngineDataset;
  /** Optional rate-limit bindings (Free plan support verified at deploy time, see SETUP.md). */
  TEMP_CREATE?: RateLimit;
  TEMP_API?: RateLimit;
  TEMP_MAIL?: RateLimit;
  /** People-only layer (T1): creates per ASN, per hosting ASN, per /24 · /48 network prefix */
  TEMP_ASN?: RateLimit;
  TEMP_DC?: RateLimit;
  TEMP_NET?: RateLimit;

  // vars
  ENVIRONMENT?: string; // "production" | "dev" | "test"
  /** Comma list of pool domains used only when D1 `domains` has no active row (dev/bootstrap). */
  POOL_DOMAINS?: string;
  /** Public origin of the brand site, e.g. https://temp.example (CORS/Origin check, QR links). */
  SITE_ORIGIN?: string;
  /** MailVault main product origin for the claim/funnel links. */
  MAILVAULT_URL?: string;
  /** Comma list of allowed TTL seconds. Default "600,3600". Tests add tiny TTLs. */
  TTL_OPTIONS?: string;
  /** Hard cap in seconds from creation (default 7200). */
  HARD_CAP_SEC?: string;
  /** Dev/test only: per-IP daily create cap (production always uses LIMITS.createPerDay). */
  DAILY_CREATE_CAP?: string;

  // secrets
  ADDR_KEY?: string;
  IP_SALT?: string;
  CLAIM_SECRET?: string;
  ADMIN_TOKEN?: string;
  TURNSTILE_SECRET?: string;
  /** Optional read-only Analytics token + account id for the cron's GraphQL cross-check. */
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Extra comma list of browser origins allowed to call the API (CORS), on top of config.ts */
  ALLOWED_ORIGINS?: string;
}

export function isDev(env: Env): boolean {
  return env.ENVIRONMENT === "dev" || env.ENVIRONMENT === "test";
}
