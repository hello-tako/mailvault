import type { Env } from "./env";
import { handleApi } from "./http/api";
import { handleEmail } from "./ingest/email";
import { runCron } from "./budget/cron";
import { maybeFlush } from "./state";

export { TempInbox } from "./inbox/do";

/**
 * mailvault-temp: static assets serve every page for free; only /api/* and /admin/* run
 * this worker (assets.run_worker_first). Receive-only: no send_email binding by design.
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/api/") || pathname.startsWith("/admin/")) {
      const res = await handleApi(req, env, ctx);
      ctx.waitUntil(maybeFlush(env));
      return res;
    }
    return env.ASSETS.fetch(req);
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
