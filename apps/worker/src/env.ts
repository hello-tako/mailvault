/**
 * Runtime bindings + configuration for the MailVault Worker.
 * Boundings come from wrangler.jsonc; secrets are injected via `wrangler secret put`
 * (production) or `.dev.vars` (local). Nothing secret is ever read into a response.
 */
import { log } from "./lib/logging";
import type { IngestJob } from "./mail/ingest";

export interface Env {
  DB: D1Database;
  MAIL_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  /**
   * Staged messages waiting for their metadata commit. The email handler cannot retry a
   * D1 write on its own, so it hands the job here; a commit that keeps failing ends up in
   * the dead-letter queue with its R2 objects still in place.
   */
  MAIL_INGEST_QUEUE: Queue<IngestJob>;
  /** Fires a scheduled send when its wait is up; the body is a scheduled_sends row id (B6). */
  SCHEDULER_Q?: Queue<{ id: string }>;
  /**
   * Optional Cloudflare Workflows binding (`MailTimerWorkflow`) for durable 365-day scheduled sends
   * and message snooze wake-ups without hitting Queues' 24h delay ceiling.
   */
  MAIL_TIMER_WORKFLOW?: {
    create(options: { id?: string; params?: unknown }): Promise<unknown>;
  };
  /** Per-owner websocket hub for "new mail" nudges to already-open tabs. */
  MAILBOX_HUB: DurableObjectNamespace;
  /** Optional Phase 5 SQLite-backed Durable Object namespace for 10 GB per-mailbox sharding. */
  MAILBOX_SHARD?: DurableObjectNamespace;
  /**
   * Analytics Engine dataset for rates and percentiles over time. Optional by design:
   * every write is best-effort, so a harness or a partial config without it still runs.
   */
  ANALYTICS?: AnalyticsEngineDataset;
  /**
   * Workers AI + Vectorize, for opt-in semantic search. Both optional: the feature is off
   * until the owner turns it on, and stays usable as plain keyword search if either is
   * unavailable.
   */
  AI?: Ai;
  VECTORIZE?: VectorizeIndex;
  /**
   * Email Sending. Optional by design, exactly like the AI bindings: a deployment without it
   * still receives mail, and the compose screen says so rather than failing at send time.
   */
  EMAIL?: SendEmail;

  // Plain-text vars
  ENVIRONMENT?: string; // "development" | "production" (default production)
  CF_ACCOUNT_ID?: string;
  MAIL_WORKER_NAME?: string;
  APP_ORIGIN?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  MAX_MESSAGE_BYTES?: string;
  /**
   * How many messages the owner may send per UTC day. This is MailVault's own brake, not
   * Cloudflare's quota: the account-level counter is not realtime, so it cannot be trusted
   * to stop anything.
   */
  MAX_SENDS_PER_DAY?: string;
  ALLOWED_EMAILS?: string; // comma-separated owner allowlist (empty = any Access user)
  /**
   * Comma-separated domains the owner has ruled out of MailVault management because they
   * serve another mail product. No Cloudflare mutation is ever issued for them, whatever
   * takeover flags the request carries.
   */
  DOMAIN_DENYLIST?: string;
  /**
   * Origin the customer code portal is served from. The app's own hostname sits behind Cloudflare
   * Access on every path, so a buyer's link cannot open there; this names the public hostname that
   * is. Unset falls back to the request's origin, which is what local development wants.
   */
  PORTAL_ORIGIN?: string;
  /**
   * IMAP/SMTP gateway (apps/mail-gateway on a VPS). GATEWAY_ORIGIN is the hostname that serves
   * only /gw/v1/* — no Cloudflare Access in front of it, every request HMAC-signed with
   * GATEWAY_SHARED_SECRET (or _NEXT during a rotation). Unset secret = gateway API disabled.
   */
  GATEWAY_ORIGIN?: string;
  GATEWAY_SHARED_SECRET?: string;
  GATEWAY_SHARED_SECRET_NEXT?: string;
  /** Optional keyed-hash pepper for app passwords (rotating it invalidates every password). */
  GATEWAY_PASSWORD_PEPPER?: string;
  /** Optional comma list of client IPs (the VPS) allowed to call the gateway API. */
  GATEWAY_ALLOWED_IPS?: string;
  /** "true" lets IMAP EXPUNGE in Trash delete permanently; default false (web + passkey only). */
  GATEWAY_ALLOW_PURGE?: string;
  /** Hostnames shown on the setup page. */
  GATEWAY_IMAP_HOST?: string;
  GATEWAY_SMTP_HOST?: string;
  /** Gmail-exit importer: how many import jobs may run at once across gateway workers (default 2). */
  IMPORT_MAX_CONCURRENT?: string;
  DEV_AUTH_BYPASS?: string;
  /**
   * Name of the queue that Email Sending delivery events land on, since one Worker consumes
   * both that and the ingest queue and the handler dispatches on `batch.queue`.
   */
  DELIVERY_EVENTS_QUEUE?: string;
  /** Maximum attachments accepted on a single inbound email (default 50, max 100). */
  MAX_INBOUND_ATTACHMENTS?: string;
  /** Per-(alias, senderDomain) inbound messages per minute cap (default 60). */
  INBOUND_RATE_LIMIT_PER_MIN?: string;
  /** Per-alias inbound messages per minute cap across all senders (default 300). */
  INBOUND_ALIAS_LIMIT_PER_MIN?: string;
  /** Comma-separated envelope sender domains rejected on inbound receive. */
  INBOUND_BLOCKED_DOMAINS?: string;
  /** Outbound compose burst cap per minute (default 30). */
  OUTBOX_BURST_PER_MIN?: string;
  /** Optional Cloudflare R2 storage budget in GiB used by cost guardrails (default 10). */
  R2_BUDGET_GB?: string;
  /** Cost/quota warning threshold percentage (default 75). */
  COST_WARN_PCT?: string;
  /** Cost/quota critical threshold percentage (default 90). */
  COST_CRIT_PCT?: string;
  /** Optional HMAC/Bearer secret enabling `POST /api/webhooks/email-events` (fail-closed when unset). */
  EMAIL_WEBHOOK_SECRET?: string;
  /** Optional out-of-band webhook URL (Slack/Discord/custom JSON) for operational alerts during D1 outages. */
  OPS_ALERT_WEBHOOK_URL?: string;

  // Secrets
  CLOUDFLARE_API_TOKEN?: string;
  /** JSON private JWK (P-256) used to sign VAPID assertions. */
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string; // contact for the VAPID JWT `sub` claim

  // Commercial SaaS & BYOC Control Plane configuration
  /** `"true"` enables open self-service SaaS account registration for external customers. */
  SAAS_PUBLIC_SIGNUP?: string;
  /** Comma-separated public SaaS hostnames (e.g. `mail.tung.codes`) where external self-signup is open. */
  SAAS_PUBLIC_HOSTS?: string;
  /** Verified Cloudflare Email Sending address for verification & password-reset emails (e.g. `noreply@tung.codes`). */
  AUTH_EMAIL_FROM?: string;
  /** Master secret used to derive AES-256-GCM envelope keys for BYOC Cloudflare & AI tokens. */
  ENCRYPTION_MASTER_KEY?: string;
  /** Google OAuth 2.0 Web Client credentials for "Continue with Google". */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional Cloudflare Self-Managed OAuth App credentials for 1-click "Connect with Cloudflare". */
  CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  CLOUDFLARE_OAUTH_CLIENT_SECRET?: string;
  /** Optional dedicated HMAC secret for customer code portal view tickets (else HKDF from ENCRYPTION_MASTER_KEY / VAPID_PRIVATE_KEY). */
  PORTAL_TICKET_SECRET?: string;
  /** Optional: same value as the MailVault Temp worker's CLAIM_SECRET. Unset = temp claim links are ignored. */
  TEMP_CLAIM_SECRET?: string;

  // Dual-Brain AI: System 2 (FPT AI Factory) & System 1 (TypeSafe AI Jev)
  FPT_AI_API_KEY?: string;
  FPT_AI_BASE_URL?: string;
  FPT_AI_MODEL?: string;
  TYPESAFE_API_KEY?: string;
  TYPESAFE_BASE_URL?: string;
  TYPESAFE_MODEL?: string;
  /** Optional comma-separated override of trusted RFC 8617 ARC sealer domains. */
  TRUSTED_ARC_SEALERS?: string;

  // Phase 5: Commercial SaaS Billing (Dodo Payments / Stripe / Polar / SePay VietQR)
  DODO_PAYMENTS_API_KEY?: string;
  DODO_PAYMENTS_WEBHOOK_SECRET?: string;
  DODO_PAYMENTS_ENV?: string;
  DODO_PRODUCT_PRO?: string;
  DODO_PRODUCT_TEAM?: string;
  DODO_PRODUCT_AGENCY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  POLAR_API_KEY?: string;
  POLAR_WEBHOOK_SECRET?: string;
  SEPAY_BANK_CODE?: string;
  SEPAY_BANK_ACCOUNT?: string;
  SEPAY_ACCOUNT_NAME?: string;
  SEPAY_WEBHOOK_SECRET?: string;
  /** Optional Base64 raw 32-byte Ed25519 public key enforcing cryptographic signatures on fleet bundle publishes. */
  FLEET_RELEASE_PUBLIC_KEY?: string;
}

export const DEFAULT_MAX_MESSAGE_BYTES = 20 * 1024 * 1024; // 20 MiB safety ceiling
export const DEFAULT_MAX_INBOUND_ATTACHMENTS = 50;

export function maxInboundAttachments(env: Env): number {
  const raw = Number.parseInt(env.MAX_INBOUND_ATTACHMENTS ?? "", 10);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_INBOUND_ATTACHMENTS;
  return Math.min(raw, 100);
}

export function inboundBlockedDomains(env: Env): string[] {
  return (env.INBOUND_BLOCKED_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/** The queue Email Sending event subscriptions are pointed at. */
export const DEFAULT_DELIVERY_EVENTS_QUEUE = "mail-delivery-events";

export function deliveryEventsQueue(env: Env): string {
  return env.DELIVERY_EVENTS_QUEUE?.trim() || DEFAULT_DELIVERY_EVENTS_QUEUE;
}

/** Generous for one person writing to other people, tight enough to cap the damage of a runaway client. */
export const DEFAULT_MAX_SENDS_PER_DAY = 50;

export function maxSendsPerDay(env: Env): number {
  const raw = Number.parseInt(env.MAX_SENDS_PER_DAY ?? "", 10);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_SENDS_PER_DAY;
  // Cloudflare's own account quota is the hard wall; never claim a budget above it.
  return Math.min(raw, 5000);
}

export function maxMessageBytes(env: Env): number {
  const raw = Number.parseInt(env.MAX_MESSAGE_BYTES ?? "", 10);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_MESSAGE_BYTES;
  // Cloudflare's incoming-message ceiling is ~25 MiB; never exceed it.
  return Math.min(raw, 25 * 1024 * 1024);
}

export function isDevelopment(env: Env): boolean {
  const e = (env.ENVIRONMENT ?? "").toLowerCase();
  return e === "development" || e === "local" || e === "test";
}

/**
 * Whether the Access check may be bypassed. True only when BOTH the explicit var is
 * set AND the environment is non-production — this makes an accidental production
 * bypass effectively impossible (section 28).
 */
export function devAuthBypassEnabled(env: Env): boolean {
  return (env.DEV_AUTH_BYPASS ?? "").toLowerCase() === "true" && isDevelopment(env);
}

export function allowedEmails(env: Env): string[] {
  return (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** Domains the owner ruled out of management. Empty means nothing is excluded. */
export function domainDenylist(env: Env): string[] {
  return (env.DOMAIN_DENYLIST ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

export function appOrigin(env: Env): string {
  return (env.APP_ORIGIN ?? "")
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .join(",");
}

export function allowedAppOrigins(env: Env): string[] {
  const out = new Set<string>();
  for (const item of (env.APP_ORIGIN ?? "").split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      out.add(new URL(trimmed).origin);
    } catch {
      /* ignore malformed entry */
    }
  }
  for (const host of saasPublicHosts(env)) {
    out.add(`https://${host}`);
  }
  return [...out];
}

export function saasPublicSignupEnabled(env: Env): boolean {
  return (env.SAAS_PUBLIC_SIGNUP ?? "").trim().toLowerCase() === "true";
}

export function saasPublicHosts(env: Env): string[] {
  return (env.SAAS_PUBLIC_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function isPublicSaasRequest(env: Env, requestUrl: string): boolean {
  if (saasPublicSignupEnabled(env)) return true;
  const hosts = saasPublicHosts(env);
  if (hosts.length === 0) return false;
  try {
    const hostname = new URL(requestUrl).hostname.toLowerCase();
    return hosts.includes(hostname);
  } catch {
    return false;
  }
}

export function googleOAuthConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

export function cloudflareOAuthConfigured(env: Env): boolean {
  return Boolean(env.CLOUDFLARE_OAUTH_CLIENT_ID?.trim() && env.CLOUDFLARE_OAUTH_CLIENT_SECRET?.trim());
}

export function authEmailFrom(env: Env): string {
  return env.AUTH_EMAIL_FROM?.trim() || "noreply@tung.codes";
}

export function trustedArcSealers(env: Env | undefined, defaults: readonly string[]): readonly string[] {
  const configured = (env?.TRUSTED_ARC_SEALERS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return configured.length > 0 ? configured : defaults;
}

/**
 * VAPID configuration, or null when push is not configured (the feature stays off).
 * The secret is the whole private JWK, because `x`/`y` are needed to sign and to derive
 * the public key the browser subscribes with — one secret cannot then disagree with itself.
 */
export function vapidConfig(env: Env): { jwk: JsonWebKey; subject: string } | null {
  const raw = env.VAPID_PRIVATE_KEY?.trim();
  if (!raw) return null;
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(raw) as JsonWebKey;
  } catch {
    log.warn("vapid_secret_unparseable");
    return null;
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y) {
    log.warn("vapid_secret_invalid", { kty: jwk.kty ?? null, crv: jwk.crv ?? null });
    return null;
  }
  // RFC 8292 allows either a mailto: contact or an https: origin in the JWT `sub`.
  const configured = env.VAPID_SUBJECT?.trim();
  const primaryOrigin = appOrigin(env).split(",")[0]?.trim() || "https://localhost";
  const subject = configured
    ? configured.includes(":")
      ? configured
      : `mailto:${configured}`
    : primaryOrigin;
  return { jwk, subject };
}
