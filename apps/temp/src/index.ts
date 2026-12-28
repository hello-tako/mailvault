import type { Env } from "./env";
import { handleApi } from "./http/api";
import { handleEmail } from "./ingest/email";
import { runCron } from "./budget/cron";
import { maybeFlush } from "./state";
import { mailvaultUrl } from "./config";

export { TempInbox } from "./inbox/do";

/**
 * mailvault-temp: API + email backend only (owner decision 2026-12-28). The only UI is the
 * Tempmail card on the MailVault landing, which calls /api/v1/* cross-origin (strict CORS
 * allowlist, src/config.ts). Every other request (a pool domain apex such as cskh.dev, the
 * workers.dev root) is a 301 to the landing, except /health (200 JSON liveness); there is no site and no static assets.
 * Receive-only: no send_email binding by design.
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    // Liveness for uptime checks: answered here, before the API's Origin/CORS gate and without
    // touching D1 or a Durable Object, so probing it costs nothing against the free-plan budget.
    if (pathname === "/health" || pathname === "/api/health") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      return Response.json(
        { ok: true, service: "mailvault-temp", environment: env.ENVIRONMENT ?? "unknown" },
        { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
      );
    }
    if (pathname.startsWith("/api/") || pathname.startsWith("/admin/")) {
      const res = await handleApi(req, env, ctx);
      ctx.waitUntil(maybeFlush(env));
      return res;
    }
    // The responsible-use policy lives on the landing too.
    const to = pathname === "/abuse" || pathname === "/policy" ? `${mailvaultUrl(env)}/#/temp-policy` : `${mailvaultUrl(env)}/`;
    return new Response(null, { status: 301, headers: { location: to, "cache-control": "public, max-age=86400" } });
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleEmail(message, env, ctx);
    ctx.waitUntil(maybeFlush(env));
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await maybeFlush(env, true);
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<Env>;
