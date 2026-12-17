import { Hono } from "hono";
import { HealthSchema, MAILVAULT_VERSION, type Health } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDevelopment } from "../env";
import { nowIso } from "../lib/util";

const HEALTH_CACHE_TTL_MS = 10_000;
let cachedHealth: { body: Health; expiresAt: number } | null = null;

/**
 * Unauthenticated liveness/readiness route (section 30). Reports only coarse health —
 * never config values, token contents, or identity. Mounted outside the auth gate so
 * Cloudflare/uptime probes can reach it; uses a Class B `head()` probe (12.5x cheaper
 * than `list()`) and a short 10s in-isolate cache in production to dampen probe floods.
 */
export const healthRoute = new Hono<AppEnv>().get("/api/health", async (c) => {
  const useCache = !isDevelopment(c.env);
  if (useCache && cachedHealth && cachedHealth.expiresAt > Date.now()) {
    c.header("Cache-Control", "no-store");
    return c.json(cachedHealth.body, cachedHealth.body.ok ? 200 : 503);
  }

  const checks: { d1: "ok" | "error"; r2: "ok" | "error"; token: "ok" | "error" | "unset" } = {
    d1: "ok",
    r2: "ok",
    token: "ok",
  };
  try {
    await c.env.DB.prepare(`SELECT 1`).first();
  } catch {
    checks.d1 = "error";
  }
  try {
    // Class B operation (vs Class A for `list()`); a `null` miss confirms the bucket is reachable.
    await c.env.MAIL_BUCKET.head("__health_probe__");
  } catch {
    checks.r2 = "error";
  }
  checks.token = c.env.CLOUDFLARE_API_TOKEN ? "ok" : "unset";

  const body = HealthSchema.parse({
    ok: checks.d1 === "ok" && checks.r2 === "ok",
    version: MAILVAULT_VERSION,
    time: nowIso(),
    checks,
  });
  if (useCache && body.ok) {
    cachedHealth = { body, expiresAt: Date.now() + HEALTH_CACHE_TTL_MS };
  }
  c.header("Cache-Control", "no-store");
  return c.json(body, body.ok ? 200 : 503);
});
