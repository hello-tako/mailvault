import { Hono } from "hono";
import type { AppEnv } from "./app-env";
import { isDataPlaneOwner, verifyAccessIdentity } from "./auth";
import { checkCsrf } from "./security/headers";
import { AppError, badOrigin, handleError, unauthorized } from "./lib/errors";
import { log } from "./lib/logging";
import { Elapsed, writeMetric } from "./lib/metrics";
import { newTraceId } from "./lib/queue-retry";
import { healthRoute } from "./routes/health";
import { dashboardRoute } from "./routes/dashboard";
import { domainsRoute } from "./routes/domains";
import { aliasesRoute } from "./routes/aliases";
import { messagesRoute } from "./routes/messages";
import { outboxRoute } from "./routes/outbox";
import { sendingRoute } from "./routes/sending";
import { pushRoute } from "./routes/push";
import { liveRoute } from "./routes/live";
import { securityRoute } from "./routes/security";
import { rulesRoute } from "./routes/rules";
import { screenerRoute } from "./routes/screener";
import { aliasFirewallRoute } from "./routes/alias-firewall";
import { semanticRoute } from "./routes/semantic";
import { notificationsRoute } from "./routes/notifications";
import { draftsRoute } from "./routes/drafts";
import { contactsRoute } from "./routes/contacts";
import { portalRoute } from "./routes/portal";
import { saasRoute } from "./routes/saas";
import { aiRoute } from "./routes/ai";
import { attachmentsRoute } from "./routes/attachments";
import { labelsRoute } from "./routes/labels";
import { syncRoute } from "./routes/sync";
import { templatesRoute } from "./routes/templates";
import { calendarRoute } from "./routes/calendar";
import { fleetRoute } from "./routes/fleet";
import { billingRoute } from "./routes/billing";
import { sharedInboxRoute } from "./routes/shared-inbox";
import { shardsRoute } from "./routes/shards";
import { jmapRoute } from "./routes/jmap";
import { domainSuiteRoute } from "./routes/domain-suite";
import { pgpRoute } from "./routes/pgp";
import { legalRoute } from "./routes/legal";
import { suppressionsRoute } from "./routes/suppressions";
import { webhooksRoute } from "./routes/webhooks";
import { opsRoute } from "./routes/ops";
import { tempClaimRoute } from "./routes/temp-claim";
import { gatewayAdminRoute } from "./routes/gateway-admin";
import { importAdminRoute } from "./routes/import-admin";
import { agentAdminRoute } from "./routes/agent-admin";
import { ledgerRoute } from "./routes/ledger";

const PUBLIC_API_PATHS = new Set([
  "/api/health",
  "/api/billing/plans",
  "/api/billing/return",
  "/api/saas/session",
  "/api/saas/auth/register",
  "/api/saas/auth/login",
  "/api/saas/auth/logout",
  "/api/saas/auth/forgot-password",
  "/api/saas/auth/reset-password",
  "/api/saas/auth/verify-email",
  "/api/saas/auth/google/start",
  "/api/saas/auth/google/callback",
  "/api/saas/cloudflare/oauth/callback",
  "/api/saas/workspace/invitations/accept",
  // MailVault Temp funnel: verifies a signed name suggestion; grants nothing (off without TEMP_CLAIM_SECRET)
  "/api/saas/temp-claim",
]);

function isPublicWebhookPath(path: string): boolean {
  return path.startsWith("/api/billing/webhooks/") || path === "/api/webhooks/email-events";
}

function isJmapProtocolPath(path: string): boolean {
  return path === "/api/jmap" || path === "/api/jmap/session";
}

function isControlPlaneAllowedPath(path: string): boolean {
  return (
    path.startsWith("/api/saas/") ||
    path.startsWith("/api/billing/") ||
    path.startsWith("/api/fleet/") ||
    path === "/api/jmap/tokens" ||
    path.startsWith("/api/jmap/tokens/") ||
    path === "/api/ai/status" ||
    path === "/api/ai/config" ||
    path === "/api/ai/test" ||
    path === "/api/shards/status" ||
    path === "/api/shards/migrate"
  );
}

/**
 * Assembles the HTTP API. Ordering matters: the unauthenticated liveness probe is
 * mounted first, then a global auth gate on /api/* (health is exempted), then the
 * CSRF guard. Static assets + SPA fallback are handled by the Worker entrypoint,
 * not this router.
 */
export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError(handleError);
  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404));

  // Attach correlation ID (`X-Request-Id`), default `private, no-store` on `/api/*`,
  // and record API latency/status metrics + slow/5xx access logs.
  app.use("/api/*", async (c, next) => {
    const incoming = c.req.header("x-request-id")?.trim();
    const requestId =
      incoming && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : newTraceId("req");
    c.set("requestId", requestId);
    const timer = new Elapsed();
    await next();
    const durationMs = timer.stop();
    const status = c.res.status;
    // Skip 1xx (e.g. WebSocket 101 upgrade from MailboxHub), whose headers are immutable and
    // cannot be cloned into a new Response without severing the socket. For 2xx+ responses
    // with immutable headers (such as proxied `fetch()` / Durable Object responses), clone first.
    if (status >= 200) {
      const needsReqId = !c.res.headers.has("X-Request-Id");
      const needsCache = !c.res.headers.has("Cache-Control");
      if (needsReqId || needsCache) {
        try {
          if (needsReqId) c.res.headers.set("X-Request-Id", requestId);
          if (needsCache) c.res.headers.set("Cache-Control", "private, no-store");
        } catch {
          const headers = new Headers(c.res.headers);
          if (needsReqId) headers.set("X-Request-Id", requestId);
          if (needsCache) headers.set("Cache-Control", "private, no-store");
          c.res = new Response(c.res.body, {
            status,
            statusText: c.res.statusText,
            headers,
          });
        }
      }
    }
    writeMetric(c.env, "http_api", {
      outcome: status >= 500 ? "error" : status >= 400 ? "client_error" : "ok",
      reason: `${Math.floor(status / 100)}xx`,
      commitMs: durationMs,
    });
    if (status >= 500 || durationMs >= 1_000) {
      log[status >= 500 ? "error" : "warn"]("api_request_slow_or_error", {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status,
        durationMs,
      });
    }
  });

  // Public: coarse health + legal pages (required for Google OAuth & billing compliance).
  app.route("/", healthRoute);
  app.route("/", legalRoute);

  // The customer code portal is public by design and lives outside /api on purpose: the gate
  // below is what keeps a stranger out of the mailbox, and this route must never grow a path
  // that slips under it. Its credential is a 192-bit token that can ask for one code only.
  app.route("/", portalRoute);

  // Everything else under /api requires a valid Cloudflare Access identity or SaaS session.
  app.use("/api/*", async (c, next) => {
    if (
      PUBLIC_API_PATHS.has(c.req.path) ||
      isPublicWebhookPath(c.req.path) ||
      (isJmapProtocolPath(c.req.path) &&
        /^Bearer\s+mv_jmap_/i.test(c.req.header("authorization") ?? ""))
    ) {
      return next();
    }
    const actor = await verifyAccessIdentity(c.env, c.req.raw);
    if (!actor) {
      log.warn("api_unauthorized", { path: c.req.path });
      throw unauthorized();
    }
    if (!isDataPlaneOwner(c.env, actor) && !isControlPlaneAllowedPath(c.req.path)) {
      log.warn("api_control_plane_only", { path: c.req.path, actor: actor.email });
      throw new AppError(
        403,
        "BYOC_CONTROL_PLANE_ONLY",
        "Personal mailbox routes run on your dedicated BYOC Cloudflare Worker node.",
      );
    }
    c.set("actor", actor);
    return next();
  });

  // State-changing calls must be same-origin + carry our custom header (CSRF).
  app.use("/api/*", async (c, next) => {
    if (
      isPublicWebhookPath(c.req.path) ||
      (isJmapProtocolPath(c.req.path) &&
        /^Bearer\s+mv_jmap_/i.test(c.req.header("authorization") ?? ""))
    ) {
      return next();
    }
    const res = checkCsrf(c);
    if (!res.ok) {
      log.warn("api_csrf_rejected", { path: c.req.path, reason: res.reason });
      throw badOrigin(res.reason);
    }
    return next();
  });

  app.route("/", dashboardRoute);
  app.route("/", domainsRoute);
  app.route("/", aliasesRoute);
  app.route("/", messagesRoute);
  app.route("/", outboxRoute);
  app.route("/", sendingRoute);
  app.route("/", pushRoute);
  app.route("/", liveRoute);
  app.route("/", securityRoute);
  app.route("/", rulesRoute);
  app.route("/", screenerRoute);
  app.route("/", aliasFirewallRoute);
  app.route("/", notificationsRoute);
  app.route("/", draftsRoute);
  app.route("/", contactsRoute);
  app.route("/", semanticRoute);
  app.route("/", saasRoute);
  app.route("/", aiRoute);
  app.route("/", attachmentsRoute);
  app.route("/", labelsRoute);
  app.route("/", syncRoute);
  app.route("/", templatesRoute);
  app.route("/", calendarRoute);
  app.route("/", fleetRoute);
  app.route("/", billingRoute);
  app.route("/", sharedInboxRoute);
  app.route("/", shardsRoute);
  app.route("/", jmapRoute);
  app.route("/", domainSuiteRoute);
  app.route("/", pgpRoute);
  app.route("/", suppressionsRoute);
  app.route("/", webhooksRoute);
  app.route("/", opsRoute);
  app.route("/", tempClaimRoute);
  app.route("/", gatewayAdminRoute);
  app.route("/", importAdminRoute);
  app.route("/", agentAdminRoute);
  app.route("/", ledgerRoute);

  return app;
}
