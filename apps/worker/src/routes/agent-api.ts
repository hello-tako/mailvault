/**
 * Agent & QA API — `/api/agent/v1/*`, authenticated ONLY by a scoped agent key.
 *
 * Served before the owner router (see index.ts), so the Access/session gate and its CSRF rule
 * never apply here and a browser cookie can never stand in for a key. Fail-closed order:
 * a pre-auth limit per IP (so guessing costs something), the key itself (hash lookup),
 * then the per-key limit, then the route's scope check.
 */
import { Hono } from "hono";
import type { Env } from "../env";
import { AppError, handleError, unauthorized } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, clientIpFromHeaders, rateLimitHeaders } from "../lib/rate-limit";
import { newTraceId } from "../lib/queue-retry";
import { authenticateAgentToken, bearerAgentToken, type AgentPrincipal } from "../agent/keys";
import { handleMcpMessage, MCP_PROTOCOL_VERSIONS } from "../agent/mcp";
import {
  cancelSendRequestForKey,
  createNamespaceForKey,
  describeKey,
  expireNamespaceForKey,
  getSendRequestForKey,
  listForKey,
  listNamespacesForKey,
  readForKey,
  requestSendForKey,
  waitForKey,
} from "../agent/service";

type AgentEnv = { Bindings: Env; Variables: { agent: AgentPrincipal; requestId: string } };

/** Failed key checks allowed per IP per minute before the IP is told to slow down. */
const BAD_KEY_PER_MIN = 20;
const MAX_BODY = 256 * 1024;

async function body(c: { req: { header: (n: string) => string | undefined; text: () => Promise<string> } }): Promise<unknown> {
  const len = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(len) && len > MAX_BODY) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 256 KiB.");
  const text = await c.req.text();
  if (text.length > MAX_BODY) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 256 KiB.");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
  }
}

export const agentApiRoute = new Hono<AgentEnv>()
  .onError(handleError)
  .use("/api/agent/v1/*", async (c, next) => {
    c.set("requestId", newTraceId("agt"));
    const ip = clientIpFromHeaders(c.req.raw.headers);
    const token = bearerAgentToken(c.req.header("authorization"));
    const principal = token ? await authenticateAgentToken(c.env.DB, token, ip === "unknown" ? null : ip) : null;
    if (!principal) {
      const rl = await checkRateLimit(c.env.DB, { key: `agent:badkey:${ip}`, limit: BAD_KEY_PER_MIN, windowSeconds: 60 });
      log.warn("agent_api_unauthorized", { path: c.req.path, limited: !rl.allowed });
      if (!rl.allowed) throw new AppError(429, "RATE_LIMITED", "Too many failed key checks.", undefined, rl.retryAfterSeconds);
      c.header("WWW-Authenticate", 'Bearer realm="mailvault-agent"');
      throw unauthorized("A valid MailVault agent key is required (Authorization: Bearer mv_agent_…).");
    }
    const rl = await checkRateLimit(c.env.DB, {
      key: `agent:key:${principal.keyId}`,
      limit: principal.ratePerMin,
      windowSeconds: 60,
      failClosed: true,
    });
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
    if (!rl.allowed) throw new AppError(429, "RATE_LIMITED", "This key is over its per-minute limit.", undefined, rl.retryAfterSeconds);
    c.set("agent", principal);
    await next();
    c.header("Cache-Control", "private, no-store");
    c.header("X-Request-Id", c.get("requestId"));
  })

  .get("/api/agent/v1/me", async (c) => c.json(await describeKey(c.env.DB, c.get("agent"))))

  .get("/api/agent/v1/messages", async (c) => {
    const items = await listForKey(c.env.DB, c.get("agent"), c.req.query());
    return c.json({ items });
  })

  .get("/api/agent/v1/messages/:id", async (c) => c.json(await readForKey(c.env, c.get("agent"), c.req.param("id"))))

  // Long-poll. `?otp=1` (or /wait/otp) waits for a message that carries a one-time code.
  .get("/api/agent/v1/wait", async (c) => c.json(await waitForKey(c.env, c.get("agent"), c.req.query())))
  .get("/api/agent/v1/wait/otp", async (c) => c.json(await waitForKey(c.env, c.get("agent"), c.req.query(), { forceOtp: true })))

  .get("/api/agent/v1/namespaces", async (c) => c.json({ items: await listNamespacesForKey(c.env.DB, c.get("agent")) }))
  .post("/api/agent/v1/namespaces", async (c) => c.json(await createNamespaceForKey(c.env.DB, c.get("agent"), await body(c)), 201))
  .delete("/api/agent/v1/namespaces/:id", async (c) => c.json(await expireNamespaceForKey(c.env.DB, c.get("agent"), c.req.param("id"))))

  .post("/api/agent/v1/send-requests", async (c) => c.json(await requestSendForKey(c.env, c.get("agent"), await body(c)), 202))
  .get("/api/agent/v1/send-requests/:id", async (c) => c.json(await getSendRequestForKey(c.env.DB, c.get("agent"), c.req.param("id"))))
  .delete("/api/agent/v1/send-requests/:id", async (c) =>
    c.json(await cancelSendRequestForKey(c.env.DB, c.get("agent"), c.req.param("id"))),
  )

  // MCP, Streamable HTTP. POST carries JSON-RPC; this server never opens an SSE stream, so GET
  // answers 405 as the transport spec allows, and there is no session to DELETE.
  .post("/api/agent/v1/mcp", async (c) => {
    const version = c.req.header("mcp-protocol-version");
    if (version && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${version}` } }, 400);
    }
    let payload: unknown;
    try {
      payload = await body(c);
    } catch (err) {
      if (err instanceof AppError && err.status === 413) throw err;
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const p = c.get("agent");
    if (Array.isArray(payload)) {
      const out = (await Promise.all(payload.slice(0, 20).map((m) => handleMcpMessage(c.env, p, m)))).filter((r) => r !== null);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const res = await handleMcpMessage(c.env, p, payload);
    return res === null ? c.body(null, 202) : c.json(res);
  })
  .get("/api/agent/v1/mcp", (c) => c.body(null, 405, { Allow: "POST" }))
  .delete("/api/agent/v1/mcp", (c) => c.body(null, 405, { Allow: "POST" }))

  .all("/api/agent/v1/*", (c) => c.json({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404));
