import { type Env, isDev } from "../env";
import { hex, hmac } from "../crypto";
import { LIMITS, allowedOrigins, nextUtcMidnight, secret, utcDay } from "../config";

/** Turnstile siteverify. Fail-closed: any error means no inbox (DESIGN.md §11). */
export async function verifyTurnstile(env: Env, token: string | null, ip: string | null): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) {
    // Local dev / tests only. Production without a secret refuses every create.
    return isDev(env) && token === "dev";
  }
  if (!token || token.length > 2048) return false;
  try {
    const body = new FormData();
    body.set("secret", env.TURNSTILE_SECRET);
    body.set("response", token);
    if (ip) body.set("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
    if (!r.ok) return false;
    const j = (await r.json()) as { success?: boolean; hostname?: string };
    if (j.success !== true) return false;
    // A token is only valid when solved on the MailVault landing (REVIEW.md L3; the card is
    // the only UI). Hostnames come from the same allowlist as CORS.
    if (!isDev(env)) {
      const hosts = new Set([...allowedOrigins(env)].map((o) => new URL(o).hostname));
      if (!j.hostname || !hosts.has(j.hostname)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Daily-salted IP hash; raw IPs are never stored or logged (DESIGN.md §10). */
export async function ipHash(env: Env, ip: string | null, now = Date.now()): Promise<string> {
  return hex(await hmac(secret(env, "IP_SALT"), `${utcDay(now)}|${ip ?? "unknown"}`)).slice(0, 24);
}

/** Rate Limiting binding; fail-open when the binding is absent or errors. */
export async function rateLimit(binding: RateLimit | undefined, key: string): Promise<boolean> {
  if (!binding) return true;
  try {
    const { success } = await binding.limit({ key });
    return success;
  } catch {
    return true;
  }
}

/**
 * Per-IP daily create cap in the Cache API (free; needs a custom domain in production).
 * Not atomic by design: it is a soft cap layered on Turnstile + the rate-limit binding.
 */
export async function dailyCapHit(iph: string, now = Date.now(), cap: number = LIMITS.createPerDay): Promise<{ hit: boolean; bump: () => Promise<void> }> {
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) return { hit: false, bump: async () => {} };
  const key = new Request(`https://temp-rl.invalid/rl/${iph}/${utcDay(now)}`);
  let n = 0;
  try {
    const r = await cache.match(key);
    if (r) n = Number.parseInt(await r.text(), 10) || 0;
  } catch {
    /* cache miss */
  }
  const ttl = Math.max(60, Math.floor((nextUtcMidnight(now) - now) / 1000));
  return {
    hit: n >= cap,
    bump: async () => {
      try {
        await cache.put(key, new Response(String(n + 1), { headers: { "cache-control": `max-age=${ttl}` } }));
      } catch {
        /* best effort */
      }
    },
  };
}
