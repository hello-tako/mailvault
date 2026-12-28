import { type Env, isDev } from "./env";

/** Limits from DESIGN.md §9/§10. Numbers here are the single source for worker + tests. */
export const LIMITS = {
  maxRawBytes: 2 * 1024 * 1024, // reject inbound larger than this
  wsRawBytes: 256 * 1024, // push raw over WS only up to this size
  maxMessages: 30, // per anonymous inbox
  maxTotalRaw: 8 * 1024 * 1024, // per anonymous inbox
  extendSec: 600,
  defaultHardCapSec: 7200,
  graceSec: 600, // address-slot grace on top of hard cap
  createPerMinute: 5,
  createPerDay: 30,
  apiPerMinute: 60,
  mailPerMinute: 12,
  /** app frames one WebSocket may send in its lifetime (analytics batches of ≤10 events) */
  wsFrameCap: 60,
} as const;

/**
 * The owner's real domains must never be used for the disposable pool (DESIGN.md header,
 * acceptance #10). Enforced on env config, D1 rows and the admin API.
 */
export const FORBIDDEN_POOL_SUFFIXES = ["tung.codes", "tungjp.store", "omnipos.tech"] as const;

export function isForbiddenPoolDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  return FORBIDDEN_POOL_SUFFIXES.some((s) => d === s || d.endsWith("." + s));
}

/**
 * The temp plane has no site of its own (owner decision 2026-12-28): its only UI is the
 * Tempmail card on the MailVault landing. These are the ONLY browser origins allowed to call
 * the API (CORS + WebSocket Origin + Turnstile hostname). They are the landing's origins,
 * never pool domains (isForbiddenPoolDomain still rejects them for the pool). Extra origins
 * can be added with the ALLOWED_ORIGINS var; dev/test also accept localhost.
 */
export const DEFAULT_ALLOWED_ORIGINS = ["https://mail.tung.codes", "https://mail.tungjp.store", "https://mail.omnipos.tech"] as const;
/** Where any non-API request (e.g. a pool domain apex like cskh.dev) is sent with a 301. */
export const DEFAULT_LANDING = "https://mail.tung.codes";

export function allowedOrigins(env: Env): Set<string> {
  const extra = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter((s) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(s));
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

export function originAllowed(env: Env, origin: string | null): boolean {
  if (!origin) return false;
  if (allowedOrigins(env).has(origin)) return true;
  return isDev(env) && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/**
 * RFC 2606 / 6761 reserved names. Fine for tests and the placeholder in wrangler.jsonc, but a
 * production worker never treats them as a live pool, so a forgotten placeholder cannot go
 * live (and nothing ever points at a real third-party domain by accident; REVIEW.md L4).
 */
export function isReservedDomain(domain: string): boolean {
  return /\.(example|test|invalid|localhost|local)$/.test(domain.trim().toLowerCase().replace(/\.$/, ""));
}

const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain);
}

export function ttlOptions(env: Env): number[] {
  const raw = env.TTL_OPTIONS || "600,3600";
  const list = raw
    .split(",")
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  return list.length ? list : [600, 3600];
}

export function hardCapSec(env: Env): number {
  const n = Number.parseInt(env.HARD_CAP_SEC || "", 10);
  return Number.isFinite(n) && n > 0 ? n : LIMITS.defaultHardCapSec;
}

/** Secret with a dev-only fallback; production must set it (fail closed with a clear error). */
export function secret(env: Env, name: "ADDR_KEY" | "IP_SALT" | "CLAIM_SECRET"): string {
  const v = env[name];
  if (v && v.length >= 16) return v;
  if (isDev(env)) return `dev-only-${name}-not-for-production`;
  throw new Error(`missing_secret:${name}`);
}

/** Age after which an address can no longer receive mail: hard cap + grace (DESIGN.md §8). */
export function addressMaxAgeMs(env: Env): number {
  return (hardCapSec(env) + LIMITS.graceSec) * 1000;
}

export function siteOrigin(env: Env, req?: Request): string {
  if (env.SITE_ORIGIN) return env.SITE_ORIGIN.replace(/\/$/, "");
  return req ? new URL(req.url).origin : "https://temp.example";
}

export function mailvaultUrl(env: Env): string {
  return (env.MAILVAULT_URL || DEFAULT_LANDING).replace(/\/$/, "");
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
