import { PaidPlanTierSchema } from "@mailvault/shared";
import type { Env } from "../env";
import { allowedAppOrigins, googleOAuthConfigured } from "../env";
import { badRequest, forbidden } from "../lib/errors";
import { log } from "../lib/logging";
import { nowIso, randomToken } from "../lib/util";
import { createSaasSession, upsertGoogleSaasUser } from "../db/saas";
import { sha256HexToken, timingSafeEqualBytes, toBase64Url } from "./crypto";

export const OAUTH_STATE_COOKIE = "mv_oauth_state";

async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

function sanitizeReturnTo(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.length > 256) {
    return null;
  }
  return trimmed;
}

export function resolveAllowedAppOrigin(env: Env, requestUrl: string): string {
  const reqOrigin = new URL(requestUrl).origin;
  const configured = allowedAppOrigins(env);
  if (configured.length === 0 || configured.includes(reqOrigin)) return reqOrigin;
  return configured[0]!;
}

function buildOAuthCookie(requestUrl: string, value: string, maxAge: number): string {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${OAUTH_STATE_COOKIE}=${encodeURIComponent(value)}; Path=/api/saas/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearGoogleOAuthStateCookie(requestUrl: string): string {
  return buildOAuthCookie(requestUrl, "", 0);
}

export async function startGoogleOAuth(
  env: Env,
  requestUrl: string,
  opts: { returnTo?: string | null; planIntent?: string | null } = {},
): Promise<{ authorizeUrl: string; stateCookie: string }> {
  if (!googleOAuthConfigured(env)) {
    throw badRequest("Google OAuth is not configured on this server.");
  }
  const origin = resolveAllowedAppOrigin(env, requestUrl);
  const state = randomToken(32);
  const codeVerifier = randomToken(48);
  const codeChallenge = await pkceChallengeS256(codeVerifier);
  const stateHash = await sha256HexToken(state);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const returnTo = sanitizeReturnTo(opts.returnTo);
  const parsedPlan = PaidPlanTierSchema.safeParse(opts.planIntent?.trim().toUpperCase());
  const planIntent = parsedPlan.success ? parsedPlan.data : null;

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM oauth_states WHERE expires_at <= ?1`).bind(now),
    env.DB
      .prepare(
        `INSERT INTO oauth_states (state_hash, redirect_origin, code_verifier, return_to, plan_intent, purpose, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'google_auth', ?6, ?7)`,
      )
      .bind(stateHash, origin, codeVerifier, returnTo, planIntent, expiresAt, now),
  ]);

  const redirectUri = `${origin}/api/saas/auth/google/callback`;
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", env.GOOGLE_CLIENT_ID!.trim());
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("prompt", "select_account");

  return {
    authorizeUrl: authUrl.toString(),
    stateCookie: buildOAuthCookie(requestUrl, state, 600),
  };
}

export async function completeGoogleOAuth(
  env: Env,
  request: Request,
  opts: { allowNewRegistration: boolean; fetchImpl?: typeof fetch },
): Promise<{
  sessionToken: string;
  redirectUrl: string;
  clearStateCookie: string;
  email: string;
  workspaceId: string;
}> {
  if (!googleOAuthConfigured(env)) {
    throw badRequest("Google OAuth is not configured on this server.");
  }
  const url = new URL(request.url);
  const errorParam = url.searchParams.get("error");
  if (errorParam) {
    throw badRequest(`Google sign-in was cancelled or denied (${errorParam}).`);
  }
  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  const cookieState = readCookie(request, OAUTH_STATE_COOKIE);
  const enc = new TextEncoder();
  if (
    !code ||
    !state ||
    !cookieState ||
    !timingSafeEqualBytes(enc.encode(state), enc.encode(cookieState))
  ) {
    throw badRequest("Invalid or expired Google OAuth state. Please try signing in again.");
  }

  const stateHash = await sha256HexToken(state);
  const now = nowIso();
  // Atomically consume single-use state to eliminate concurrent replay windows.
  const row = await env.DB
    .prepare(
      `DELETE FROM oauth_states
        WHERE state_hash = ?1 AND purpose = 'google_auth' AND expires_at > ?2
       RETURNING redirect_origin, code_verifier, return_to, plan_intent`,
    )
    .bind(stateHash, now)
    .first<{
      redirect_origin: string;
      code_verifier: string;
      return_to: string | null;
      plan_intent: string | null;
    }>();

  if (!row) {
    throw badRequest("Google OAuth session expired. Please try again.");
  }

  const redirectUri = `${row.redirect_origin}/api/saas/auth/google/callback`;
  const fetchFn = opts.fetchImpl ?? fetch;

  const tokenRes = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: row.code_verifier,
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });

  if (!tokenRes.ok) {
    log.warn("google_oauth_token_exchange_failed", { status: tokenRes.status });
    throw badRequest("Could not complete Google token exchange.");
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    throw badRequest("Google did not return an access token.");
  }

  const userRes = await fetchFn("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!userRes.ok) {
    log.warn("google_oauth_userinfo_failed", { status: userRes.status });
    throw badRequest("Could not read Google account profile.");
  }
  const profile = (await userRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  if (!profile.sub || !profile.email || profile.email_verified !== true) {
    throw forbidden("Your Google account must have a verified email address.");
  }

  const { user, workspace } = await upsertGoogleSaasUser(env.DB, {
    googleSub: profile.sub,
    email: profile.email,
    emailVerified: true,
    displayName: profile.name ?? null,
    avatarUrl: profile.picture ?? null,
    allowCreate: opts.allowNewRegistration,
  });

  const session = await createSaasSession(env.DB, {
    userId: user.id,
    workspaceId: workspace.id,
    userAgent: request.headers.get("user-agent"),
    ipHint: request.headers.get("cf-connecting-ip"),
  });

  let dest = "/inbox";
  if (row.plan_intent) {
    dest = `/console/billing?plan=${encodeURIComponent(row.plan_intent)}`;
  } else if (row.return_to) {
    dest = row.return_to;
  } else if (workspace.mode === "BYOC") {
    const byoc = await env.DB
      .prepare(
        `SELECT 1 AS ready
           FROM byoc_connections
          WHERE workspace_id = ?1
            AND status = 'CONNECTED'
            AND storage_mode = 'MANAGED'
            AND worker_name IS NOT NULL
            AND d1_database_id IS NOT NULL
          LIMIT 1`,
      )
      .bind(workspace.id)
      .first<{ ready: number }>()
      .catch(() => null);
    dest = byoc ? "/inbox" : "/onboarding";
  }

  log.info("saas_google_oauth_authenticated", { userId: user.id, workspaceId: workspace.id });
  return {
    sessionToken: session.token,
    redirectUrl: `${row.redirect_origin}/#${dest}`,
    clearStateCookie: clearGoogleOAuthStateCookie(request.url),
    email: user.email,
    workspaceId: workspace.id,
  };
}
