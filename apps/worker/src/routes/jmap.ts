import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { CreateJmapTokenInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { verifyAccessIdentity } from "../auth";
import { ensureWorkspaceForActor } from "../db/saas";
import { badRequest, notFound, unauthorized } from "../lib/errors";
import { log } from "../lib/logging";
import {
  authenticateJmapBearer,
  buildJmapSession,
  createJmapToken,
  executeJmapRequest,
  listJmapTokens,
  revokeJmapToken,
  type JmapRequestBody,
} from "../jmap/server";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

async function resolveJmapPrincipal(
  c: Context<AppEnv>,
): Promise<{ accountId: string; username: string; scopes: Set<string> }> {
  const authHeader = c.req.header("authorization");
  if (authHeader && /^Bearer\s+mv_jmap_/i.test(authHeader.trim())) {
    const bearer = await authenticateJmapBearer(c.env.DB, authHeader);
    // Fail closed immediately on an invalid/revoked JMAP Bearer token: NEVER fall back to
    // browser cookies, because app.ts exempted JMAP Bearer requests from CSRF checks.
    if (!bearer) throw unauthorized("Invalid or revoked JMAP Bearer token.");
    const scopes = new Set(
      bearer.scopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    return { accountId: bearer.workspaceId, username: bearer.ownerEmail, scopes };
  }
  const actor = await verifyAccessIdentity(c.env, c.req.raw);
  if (!actor) throw unauthorized("Valid MailVault session or JMAP Bearer token is required.");
  const ws = await ensureWorkspaceForActor(c.env.DB, actor);
  return {
    accountId: ws.id,
    username: actor.email,
    scopes: new Set(["mail:read", "mail:write", "mail:send"]),
  };
}

/** Phase 6: JMAP (RFC 8620/8621) endpoints & revocable desktop app tokens. */
export const jmapRoute = new Hono<AppEnv>()
  .get("/.well-known/jmap", async (c) => {
    const { accountId, username } = await resolveJmapPrincipal(c);
    return c.json(await buildJmapSession(c.env, new URL(c.req.url).origin, accountId, username));
  })

  .get("/api/jmap/session", async (c) => {
    const { accountId, username } = await resolveJmapPrincipal(c);
    return c.json(await buildJmapSession(c.env, new URL(c.req.url).origin, accountId, username));
  })

  .post("/api/jmap", async (c) => {
    const { accountId, scopes } = await resolveJmapPrincipal(c);
    let body: JmapRequestBody;
    try {
      body = (await c.req.json()) as JmapRequestBody;
    } catch {
      throw badRequest("Malformed JMAP JSON payload.");
    }
    if (!Array.isArray(body.methodCalls)) {
      throw badRequest("JMAP request must contain a methodCalls array.");
    }
    return c.json(await executeJmapRequest(c.env, accountId, body, scopes));
  })

  .get("/api/jmap/tokens", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const filterOwner = ws.role === "owner" || ws.role === "admin" ? undefined : actor.email;
    return c.json({ items: await listJmapTokens(c.env.DB, ws.id, filterOwner) });
  })

  .post("/api/jmap/tokens", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const input = await readJson(c, CreateJmapTokenInputSchema);
    const created = await createJmapToken(c.env.DB, ws.id, actor.email, input);
    log.info("jmap_token_created", { workspaceId: ws.id, tokenId: created.summary.id });
    return c.json(created, 201);
  })

  .delete("/api/jmap/tokens/:id", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const filterOwner = ws.role === "owner" || ws.role === "admin" ? undefined : actor.email;
    const removed = await revokeJmapToken(c.env.DB, ws.id, id, filterOwner);
    if (!removed) throw notFound("JMAP token not found");
    log.info("jmap_token_revoked", { workspaceId: ws.id, tokenId: id });
    return c.json({ removed });
  });
