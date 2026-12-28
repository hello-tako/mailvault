/**
 * Owner-facing management of the IMAP/SMTP gateway: app passwords (created per alias, shown
 * once, revocable), the setup values a mail app needs, and the sign-in audit trail. Lives
 * under /api, so it is behind Cloudflare Access + the CSRF guard like every other owner route.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { getAliasById } from "../db/aliases";
import { notFound } from "../lib/errors";
import { log } from "../lib/logging";
import {
  GATEWAY_SCOPES,
  createAppPassword,
  formatAppPassword,
  listAppPasswords,
  listAuthEvents,
  passwordActivity,
  revokeAppPassword,
} from "../gateway/app-passwords";
import { actorOf, readJson } from "./_helpers";

const CreateSchema = z.object({
  aliasId: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(60),
  scopes: z.array(z.enum(GATEWAY_SCOPES)).min(1).max(2).optional(),
});

export function gatewaySetup(env: AppEnv["Bindings"]) {
  const imapHost = env.GATEWAY_IMAP_HOST || "imap.tungjp.store";
  const smtpHost = env.GATEWAY_SMTP_HOST || "smtp.tungjp.store";
  return {
    enabled: Boolean(env.GATEWAY_SHARED_SECRET || env.GATEWAY_SHARED_SECRET_NEXT),
    imap: { host: imapHost, port: 993, security: "SSL/TLS", altPort: 143, altSecurity: "STARTTLS" },
    smtp: { host: smtpHost, port: 465, security: "SSL/TLS", altPort: 587, altSecurity: "STARTTLS" },
    usernameIs: "alias-address",
    purgeAllowed: (env.GATEWAY_ALLOW_PURGE ?? "").toLowerCase() === "true",
  };
}

export const gatewayAdminRoute = new Hono<AppEnv>()
  .get("/api/gateway/setup", (c) => c.json(gatewaySetup(c.env)))

  .get("/api/gateway/app-passwords", async (c) => {
    const aliasId = c.req.query("aliasId") || undefined;
    return c.json({ passwords: await listAppPasswords(c.env.DB, aliasId) });
  })

  .post("/api/gateway/app-passwords", async (c) => {
    const body = await readJson(c, CreateSchema);
    const alias = await getAliasById(c.env.DB, body.aliasId);
    if (!alias) throw notFound("Alias not found");
    const actor = actorOf(c);
    const { record, password } = await createAppPassword(c.env.DB, c.env.GATEWAY_PASSWORD_PEPPER, {
      aliasId: alias.id,
      label: body.label,
      scopes: body.scopes ?? ["imap", "smtp"],
      createdBy: actor?.email ?? null,
    });
    log.info("gateway_app_password_created", { id: record.id });
    // The only time the plaintext ever leaves the Worker.
    return c.json(
      { password: record, secret: formatAppPassword(password), setup: gatewaySetup(c.env) },
      201,
    );
  })

  // Setup wizard: "did my mail app sign in yet?" — polled every few seconds while the user
  // types the settings in, answered from the gateway's sign-in audit trail.
  .get("/api/gateway/app-passwords/:id/activity", async (c) => {
    const activity = await passwordActivity(c.env.DB, c.req.param("id"));
    if (!activity) throw notFound("App password not found");
    return c.json({ activity });
  })

  // Is the gateway itself reachable from the internet? Reads its public status JSON (the same
  // https://imap.<host>/health the VPS serves to anyone); never sends a credential.
  .get("/api/gateway/health", async (c) => {
    const setup = gatewaySetup(c.env);
    const checkedAt = new Date().toISOString();
    try {
      const res = await fetch(`https://${setup.imap.host}/health`, {
        signal: AbortSignal.timeout(4000),
        headers: { accept: "application/json" },
      });
      if (!res.ok) return c.json({ online: false, checkedAt, reason: `http_${res.status}` });
      const body = (await res.json()) as {
        status?: string;
        mode?: string;
        workerApi?: { ok?: boolean };
        tls?: { daysLeft?: number };
      };
      return c.json({
        online: body.status === "ok" && body.mode === "live",
        mode: body.mode ?? null,
        workerApiOk: Boolean(body.workerApi?.ok),
        tlsDaysLeft: typeof body.tls?.daysLeft === "number" ? body.tls.daysLeft : null,
        checkedAt,
        reason: null,
      });
    } catch (err) {
      return c.json({ online: false, checkedAt, reason: err instanceof Error ? err.name : "error" });
    }
  })

  .delete("/api/gateway/app-passwords/:id", async (c) => {
    const id = c.req.param("id");
    const revoked = await revokeAppPassword(c.env.DB, id);
    if (!revoked) throw notFound("App password not found or already revoked");
    log.info("gateway_app_password_revoked", { id });
    return c.json({ ok: true });
  })

  .get("/api/gateway/audit", async (c) => {
    const limit = Number(c.req.query("limit") ?? "50");
    const events = await listAuthEvents(c.env.DB, Number.isFinite(limit) ? limit : 50);
    return c.json({
      events: events.map((e) => ({
        id: e.id,
        at: e.at,
        username: e.username,
        proto: e.proto,
        remoteIp: e.remote_ip,
        outcome: e.outcome,
        client: e.client,
      })),
    });
  });
