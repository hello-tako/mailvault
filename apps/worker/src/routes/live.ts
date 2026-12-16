import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { appOrigin } from "../env";
import { hubNameForActor } from "../live/hub";
import { log } from "../lib/logging";

export const liveRoute = new Hono<AppEnv>().get("/api/live", async (c) => {
  if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") {
    return c.json({ error: { code: "PRECONDITION_FAILED", message: "This endpoint expects a WebSocket upgrade" } }, 426);
  }
  const actor = c.get("actor");
  if (!actor) return c.json({ error: { code: "UNAUTHORIZED", message: "Sign in first" } }, 401);

  // Guard against Cross-Site WebSocket Hijacking (CSWSH): browsers always send Origin on WS upgrades.
  const origin = c.req.header("origin");
  if (origin) {
    const allowed = new Set<string>([new URL(c.req.url).origin]);
    const configured = appOrigin(c.env);
    if (configured) {
      for (const item of configured.split(",")) {
        try {
          allowed.add(new URL(item.trim()).origin);
        } catch {
          /* ignore invalid origin */
        }
      }
    }
    let validOrigin = false;
    try {
      validOrigin = allowed.has(new URL(origin).origin);
    } catch {
      validOrigin = false;
    }
    if (!validOrigin) {
      return c.json({ error: { code: "CSRF_REJECTED", message: "Cross-origin WebSocket rejected" } }, 403);
    }
  }

  const hub = c.env.MAILBOX_HUB;
  const stub = hub.get(hub.idFromName(hubNameForActor(c.env, actor.email)));
  // The handshake headers have to reach the object: it reads the websocket key itself.
  const forwarded = new Headers();
  for (const h of ["upgrade", "sec-websocket-version", "sec-websocket-key", "sec-websocket-protocol", "sec-websocket-extensions"]) {
    const v = c.req.header(h);
    if (v) forwarded.set(h, v);
  }
  const res = await stub.fetch(new Request("https://hub/connect", { headers: forwarded }));
  if (res.status !== 101) log.warn("live_upgrade_rejected", { status: res.status });
  return res;
});
