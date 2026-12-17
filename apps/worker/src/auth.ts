import { createRemoteJWKSet, jwtVerify } from "jose";
import type { WorkspaceRole } from "@mailvault/shared";
import type { Env } from "./env";
import { allowedEmails, devAuthBypassEnabled, isDevelopment } from "./env";
import { verifySaasSessionToken } from "./db/saas";

export const SAAS_SESSION_COOKIE = "mv_session";

/**
 * Determines whether an authenticated actor may access this Worker deployment's
 * personal Data Plane (`/api/messages`, `/api/domains`, `/api/aliases`, etc.).
 * External `saas-session` customers operate strictly inside the BYOC Control Plane
 * (`mail.tung.codes`) unless their email explicitly appears in `ALLOWED_EMAILS`.
 */
export function isDataPlaneOwner(env: Env, actor: Actor): boolean {
  if (actor.authMode === "cloudflare-access" || actor.authMode === "dev-bypass") {
    return true;
  }
  if (actor.authMode === "saas-session") {
    if (!actor.emailVerified) return false;
    const allow = allowedEmails(env);
    return allow.length > 0 && allow.includes(actor.email.toLowerCase());
  }
  return false;
}

/** Authenticated identity resolved from Cloudflare Access or a native SaaS session. */
export interface Actor {
  email: string;
  sub: string;
  userId?: string;
  workspaceId?: string;
  sessionId?: string;
  role?: WorkspaceRole;
  emailVerified?: boolean;
  authMode?: "cloudflare-access" | "saas-session" | "dev-bypass";
}

// In-isolate cache of JWKS resolvers, keyed by team domain. jose caches keys +
// handles `kid` rotation internally; hoisting keeps that cache warm across requests.
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwksFor(teamDomain: string): ReturnType<typeof createRemoteJWKSet> {
  const url = `${teamDomain.replace(/\/+$/, "")}/cdn-cgi/access/certs`;
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(/;\s*/)) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx) === name) {
      const raw = part.slice(idx + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Validates the Cloudflare Access application JWT (section 28). Prefers the
 * `cf-access-jwt-assertion` header (recommended by Cloudflare) and falls back to the
 * `CF_Authorization` cookie. Validates signature, issuer, audience and expiry via
 * `jose`. Returns null for any unauthenticated or disallowed request.
 *
 * DEV_AUTH_BYPASS only takes effect when ENVIRONMENT is explicitly non-production
 * (see devAuthBypassEnabled) — it cannot be enabled accidentally in production.
 */
export function extractSaasSessionToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization") ?? "";
  if (/^Bearer\s+mv_sess_/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  const cookieToken = readCookie(request, SAAS_SESSION_COOKIE);
  if (cookieToken && cookieToken.startsWith("mv_sess_")) {
    return cookieToken;
  }
  return null;
}

/**
 * Validates identity from:
 * 1. Explicit native SaaS session cookie (`mv_session`) or `Authorization: Bearer mv_sess_...`
 * 2. Local `DEV_AUTH_BYPASS` (non-production only)
 * 3. Cloudflare Access application JWT (`cf-access-jwt-assertion` / `CF_Authorization`)
 */
export async function verifyAccessIdentity(env: Env, request: Request): Promise<Actor | null> {
  const saasToken = extractSaasSessionToken(request);
  if (saasToken && env.DB) {
    try {
      const session = await verifySaasSessionToken(env.DB, saasToken);
      if (session) {
        return {
          email: session.user.email,
          sub: session.user.id,
          userId: session.user.id,
          workspaceId: session.workspace.id,
          sessionId: session.sessionId,
          role: session.workspace.role,
          emailVerified: Boolean(session.user.emailVerifiedAt),
          authMode: "saas-session",
        };
      }
    } catch {
      // Fall through if DB or user_sessions table is unavailable in unit-test stubs.
    }
  }

  if (devAuthBypassEnabled(env)) {
    return { email: "dev@localhost", sub: "dev", authMode: "dev-bypass" };
  }

  const candidates = [
    request.headers.get("cf-access-jwt-assertion"),
    readCookie(request, "CF_Authorization"),
  ].filter((t): t is string => Boolean(t));
  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  const aud = env.CF_ACCESS_AUD;
  if (candidates.length === 0 || !teamDomain || !aud) return null;

  for (const token of candidates) {
    try {
      const { payload } = await jwtVerify(token, jwksFor(teamDomain), {
        issuer: teamDomain.replace(/\/+$/, ""),
        audience: aud,
        algorithms: ["RS256"],
        clockTolerance: 30,
      });
      const email = (typeof payload.email === "string" ? payload.email : "").toLowerCase();
      const sub = typeof payload.sub === "string" ? payload.sub : email;
      // Service tokens have no email; treat as unauthenticated for this personal app.
      if (!email) continue;

      const allow = allowedEmails(env);
      if (allow.length === 0) {
        if (!isDevelopment(env)) continue;
      } else if (!allow.includes(email)) {
        continue;
      }

      return { email, sub, authMode: "cloudflare-access" };
    } catch {
      // Try next candidate if header assertion was stale while cookie is fresh.
    }
  }
  return null;
}
