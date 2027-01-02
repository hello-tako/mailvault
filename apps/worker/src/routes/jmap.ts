import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { CreateJmapTokenInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner, verifyAccessIdentity, type Actor } from "../auth";
import { allowedEmails, devAuthBypassEnabled } from "../env";
import { ensureWorkspaceForActor, isVerifiedWorkspaceMember } from "../db/saas";
import { AppError, badRequest, forbidden, notFound, unauthorized } from "../lib/errors";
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
import { byocNodeKeyAad } from "../saas/cf-oauth";
import { decryptSecret } from "../saas/crypto";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

interface ByocJmapTarget {
  nodeUrl: string;
  nodeKey: string;
}

async function resolveByocJmapTarget(
  env: AppEnv["Bindings"],
  workspaceId: string,
): Promise<ByocJmapTarget | null> {
  const row = await env.DB.prepare(
    `SELECT custom_domain, workers_dev_url, encrypted_node_key
       FROM byoc_connections
      WHERE workspace_id = ?1
      LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{
      custom_domain?: string | null;
      workers_dev_url?: string | null;
      encrypted_node_key?: string | null;
    }>();
  if (!row?.encrypted_node_key) return null;
  const rawHost = row.custom_domain?.trim() || row.workers_dev_url?.trim() || "";
  if (!rawHost) return null;
  const nodeUrl = /^https?:\/\//i.test(rawHost) ? rawHost.replace(/\/+$/, "") : `https://${rawHost}`;
  try {
    const nodeKey = await decryptSecret(
      env,
      row.encrypted_node_key,
      byocNodeKeyAad(workspaceId),
    );
    return nodeKey ? { nodeUrl, nodeKey } : null;
  } catch {
    return null;
  }
}

async function resolveJmapPrincipal(
  c: Context<AppEnv>,
): Promise<{
  accountId: string;
  username: string;
  scopes: Set<string>;
  byocTarget: ByocJmapTarget | null;
}> {
  const authHeader = c.req.header("authorization");
  if (authHeader && /^Bearer\s+mv_jmap_/i.test(authHeader.trim())) {
    const bearer = await authenticateJmapBearer(c.env.DB, authHeader);
    // Fail closed immediately on an invalid/revoked JMAP Bearer token: NEVER fall back to
    // browser cookies, because app.ts exempted JMAP Bearer requests from CSRF checks.
    if (!bearer) throw unauthorized("Invalid or revoked JMAP Bearer token.");
    if (!(await isVerifiedWorkspaceMember(c.env.DB, bearer.workspaceId, bearer.ownerEmail))) {
      throw forbidden("This JMAP token's account is unverified or no longer has access.");
    }
    const allow = allowedEmails(c.env);
    const ownerActor: Actor =
      devAuthBypassEnabled(c.env) &&
      allow.length === 0 &&
      bearer.ownerEmail.toLowerCase() === "dev@localhost"
        ? { email: bearer.ownerEmail, sub: bearer.ownerEmail, authMode: "dev-bypass" }
        : {
            email: bearer.ownerEmail,
            sub: bearer.ownerEmail,
            authMode: "saas-session",
            emailVerified: true,
          };
    const isOwner = isDataPlaneOwner(c.env, ownerActor);
    const byocTarget = isOwner ? null : await resolveByocJmapTarget(c.env, bearer.workspaceId);
    if (!isOwner && !byocTarget) {
      throw forbidden("JMAP access requires a data-plane owner or a deployed BYOC Sovereign V4 node.");
    }
    const scopes = new Set(
      bearer.scopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    return { accountId: bearer.workspaceId, username: bearer.ownerEmail, scopes, byocTarget };
  }
  const actor = await verifyAccessIdentity(c.env, c.req.raw);
  if (!actor) throw unauthorized("Valid MailVault session or JMAP Bearer token is required.");
  const ws = await ensureWorkspaceForActor(c.env.DB, actor);
  const isOwner = isDataPlaneOwner(c.env, actor);
  const byocTarget = isOwner ? null : await resolveByocJmapTarget(c.env, ws.id);
  if (!isOwner && !byocTarget) {
    throw forbidden("JMAP access requires a data-plane owner or a deployed BYOC Sovereign V4 node.");
  }
  return {
    accountId: ws.id,
    username: actor.email,
    scopes: new Set(["mail:read", "mail:write", "mail:send"]),
    byocTarget,
  };
}

/** Phase 6 + V7 BYOC Gateway: JMAP (RFC 8620/8621) endpoints & revocable desktop app tokens. */
export const jmapRoute = new Hono<AppEnv>()
  .get("/.well-known/jmap", async (c) => {
    const { accountId, username, byocTarget } = await resolveJmapPrincipal(c);
    if (byocTarget) {
      const upstream = await fetch(`${byocTarget.nodeUrl}/.well-known/jmap`, {
        headers: { Authorization: `Bearer ${byocTarget.nodeKey}` },
      });
      if (upstream.ok) {
        const doc = (await upstream.json()) as Record<string, unknown>;
        const origin = new URL(c.req.url).origin;
        return c.json({ ...doc, apiUrl: `${origin}/api/jmap`, username });
      }
    }
    return c.json(await buildJmapSession(c.env, new URL(c.req.url).origin, accountId, username));
  })

  .get("/api/jmap/session", async (c) => {
    const { accountId, username, byocTarget } = await resolveJmapPrincipal(c);
    if (byocTarget) {
      const upstream = await fetch(`${byocTarget.nodeUrl}/.well-known/jmap`, {
        headers: { Authorization: `Bearer ${byocTarget.nodeKey}` },
      });
      if (upstream.ok) {
        const doc = (await upstream.json()) as Record<string, unknown>;
        const origin = new URL(c.req.url).origin;
        return c.json({ ...doc, apiUrl: `${origin}/api/jmap`, username });
      }
    }
    return c.json(await buildJmapSession(c.env, new URL(c.req.url).origin, accountId, username));
  })

  .all("/api/jmap/blob/*", async (c) => {
    await resolveJmapPrincipal(c);
    throw new AppError(
      501,
      "NOT_IMPLEMENTED",
      "JMAP blob download is not exposed at this path; use downloadUrl from the JMAP session.",
    );
  })

  .all("/api/jmap/upload/*", async (c) => {
    await resolveJmapPrincipal(c);
    throw new AppError(
      501,
      "NOT_IMPLEMENTED",
      "JMAP blob upload is not exposed at this path; use uploadUrl from the JMAP session.",
    );
  })

  .post("/api/jmap", async (c) => {
    const { accountId, scopes, byocTarget } = await resolveJmapPrincipal(c);
    const MAX_JMAP_BYTES = 10 * 1024 * 1024;
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_JMAP_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "JMAP payload exceeds 10 MiB limit.");
    }
    let rawText: string;
    let body: JmapRequestBody;
    try {
      rawText = await c.req.text();
      if (new TextEncoder().encode(rawText).byteLength > MAX_JMAP_BYTES) {
        throw new AppError(413, "PAYLOAD_TOO_LARGE", "JMAP payload exceeds 10 MiB limit.");
      }
      body = JSON.parse(rawText) as JmapRequestBody;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw badRequest("Malformed JMAP JSON payload.");
    }
    if (!body || typeof body !== "object" || !Array.isArray(body.methodCalls)) {
      throw badRequest("JMAP request must contain a methodCalls array.");
    }
    if (byocTarget) {
      const upstream = await fetch(`${byocTarget.nodeUrl}/api/jmap`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${byocTarget.nodeKey}`,
          "content-type": "application/json",
        },
        body: rawText,
      });
      if (!upstream.ok) {
        throw new AppError(502, "BYOC_JMAP_UPSTREAM_FAILED", "Sovereign node JMAP request failed.");
      }
      return c.json(await upstream.json());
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
    if (!(await isVerifiedWorkspaceMember(c.env.DB, ws.id, actor.email))) {
      throw forbidden("Verify your email address before creating a JMAP token.");
    }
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
