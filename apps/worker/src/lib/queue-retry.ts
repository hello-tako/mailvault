/**
 * Shared queue retry backoff and correlation-ID helpers.
 *
 * Cloudflare Queues allows `delaySeconds` up to 43,200 (12h) on `message.retry()`.
 * Exponential backoff spreads transient D1 or upstream hiccups across minutes instead of
 * exhausting all retries within a single second and dumping healthy jobs into the DLQ.
 */
export const DEFAULT_RETRY_BASE_SECONDS = 15;
export const DEFAULT_RETRY_MAX_SECONDS = 900;
const CF_QUEUES_MAX_RETRY_DELAY = 43_200;

export function retryDelaySeconds(
  attempts: number | undefined,
  baseSeconds = DEFAULT_RETRY_BASE_SECONDS,
  maxSeconds = DEFAULT_RETRY_MAX_SECONDS,
): number {
  const safeAttempt = Number.isFinite(attempts) && (attempts as number) >= 1 ? Math.floor(attempts as number) : 1;
  const safeBase = Math.max(1, Math.floor(baseSeconds));
  const safeMax = Math.min(CF_QUEUES_MAX_RETRY_DELAY, Math.max(safeBase, Math.floor(maxSeconds)));
  const exp = Math.min(safeAttempt - 1, 16);
  return Math.min(safeMax, safeBase * 2 ** exp);
}

/** Generate a compact, URL-safe correlation ID for tracing a request or email across queues. */
export function newTraceId(prefix = "tr"): string {
  const raw = crypto.randomUUID().replace(/-/g, "");
  return `${prefix}_${raw.slice(0, 16)}`;
}
