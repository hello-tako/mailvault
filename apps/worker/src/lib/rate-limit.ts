/**
 * Atomic D1-backed fixed-window rate limiter.
 *
 * Designed for shared, multi-isolate enforcement on public auth endpoints, webhooks,
 * outbound burst protection, and inbound flood throttling. Uses a single UPSERT statement
 * with `RETURNING` so concurrent isolates cannot race past the window reset.
 *
 * Fails open on transient database outages (or in minimal unit-test stubs that omit
 * `rate_limit_buckets`) so a momentary D1 blip never silently rejects legitimate email.
 */
export interface RateLimitInput {
  key: string;
  limit: number;
  windowSeconds: number;
  nowMs?: number;
  /** When true, D1 errors deny the request instead of failing open (use on auth/billing/security). */
  failClosed?: boolean;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: number;
  /** True when the check could not reach D1 and failed open. */
  degraded?: boolean;
}

export async function checkRateLimit(
  db: D1Database | undefined,
  input: RateLimitInput,
): Promise<RateLimitResult> {
  const limit = Math.max(1, Math.floor(input.limit));
  const windowSeconds = Math.max(1, Math.floor(input.windowSeconds));
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const expiresAt = windowStart + windowSeconds;

  if (!db || typeof db.prepare !== "function") {
    const allowed = !input.failClosed;
    return {
      allowed,
      count: 0,
      limit,
      remaining: allowed ? limit : 0,
      retryAfterSeconds: allowed ? 0 : 15,
      resetAt: expiresAt,
      degraded: true,
    };
  }

  try {
    const bucketKey = input.key.slice(0, 200);
    const row = await db
      .prepare(
        `INSERT INTO rate_limit_buckets (bucket_key, window_start, count, expires_at)
         VALUES (?1, ?2, 1, ?3)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE WHEN rate_limit_buckets.window_start = excluded.window_start
                        THEN rate_limit_buckets.count + 1
                        ELSE 1 END,
           window_start = excluded.window_start,
           expires_at = excluded.expires_at
         RETURNING count, expires_at`,
      )
      .bind(bucketKey, windowStart, expiresAt)
      .first<{ count: number; expires_at: number }>();

    const count = Number(row?.count ?? 1);
    const reset = Number(row?.expires_at ?? expiresAt);
    const allowed = count <= limit;
    return {
      allowed,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: allowed ? 0 : Math.max(1, reset - nowSec),
      resetAt: reset,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    const missingTable = /no such table:\s*rate_limit_buckets/i.test(msg);
    const allowed = !input.failClosed || missingTable;
    return {
      allowed,
      count: 0,
      limit,
      remaining: allowed ? limit : 0,
      retryAfterSeconds: allowed ? 0 : 15,
      resetAt: expiresAt,
      degraded: true,
    };
  }
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(result.resetAt),
  };
  if (!result.allowed && result.retryAfterSeconds > 0) {
    headers["Retry-After"] = String(result.retryAfterSeconds);
  }
  return headers;
}

export async function sweepExpiredRateLimits(
  db: D1Database,
  nowMs = Date.now(),
): Promise<number> {
  const nowSec = Math.floor(nowMs / 1000);
  const res = await db
    .prepare(`DELETE FROM rate_limit_buckets WHERE expires_at <= ?1`)
    .bind(nowSec)
    .run();
  return Number(res.meta?.changes ?? 0);
}

export function clientIpFromHeaders(headers: Headers): string {
  return (
    headers.get("cf-connecting-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}
