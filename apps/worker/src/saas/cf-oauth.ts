import type { ByocDiscoveredZoneSummary } from "@mailvault/shared";
import type { Env } from "../env";
import { cloudflareOAuthConfigured } from "../env";
import { AppError, badRequest, forbidden } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso, randomToken } from "../lib/util";
import { inspectCustomerCloudflare, isSameHostAccount } from "./byoc";
import {
  decryptSecret,
  encryptSecret,
  maskSecretHint,
  sha256HexToken,
  timingSafeEqualBytes,
  toBase64Url,
} from "./crypto";
import { resolveAllowedAppOrigin } from "./google-oauth";

export const CF_OAUTH_STATE_COOKIE = "mv_cf_oauth_state";
const CF_OAUTH_AUTH_URL = "https://dash.cloudflare.com/oauth2/auth";
const CF_OAUTH_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const TOKEN_REFRESH_SKEW_MS = 60_000;

export const DEFAULT_CF_OAUTH_SCOPES = [
  "account:read",
  "user:read",
  "workers:write",
  "workers_r2:write",
  "d1:write",
  "queues:write",
  "zone:read",
  "zone:edit",
  "zone_settings:write",
  "dns:write",
  "email_routing:write",
  "email_sending:write",
  "offline_access",
].join(" ");

export function byocTokenAad(workspaceId: string): string {
  return `workspace:${workspaceId}:byoc-cf-token`;
}

export function byocRefreshTokenAad(workspaceId: string): string {
  return `workspace:${workspaceId}:byoc-cf-refresh-token`;
}

export function byocNodeKeyAad(workspaceId: string): string {
  return `workspace:${workspaceId}:byoc-node-key`;
}

async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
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

function buildCfOAuthCookie(requestUrl: string, value: string, maxAge: number): string {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${CF_OAUTH_STATE_COOKIE}=${encodeURIComponent(value)}; Path=/api/saas/cloudflare/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearCloudflareOAuthStateCookie(requestUrl: string): string {
  return buildCfOAuthCookie(requestUrl, "", 0);
}

interface CfOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

export async function startCloudflareOAuth(
  env: Env,
  requestUrl: string,
  workspaceId: string,
  opts: { returnTo?: string | null; scope?: string } = {},
): Promise<{ authorizeUrl: string; stateCookie: string }> {
  if (!cloudflareOAuthConfigured(env)) {
    throw badRequest("Cloudflare OAuth is not configured on this server.");
  }
  const cleanWorkspaceId = workspaceId.trim();
  if (!cleanWorkspaceId) {
    throw badRequest("Workspace ID is required to start Cloudflare OAuth.");
  }

  const origin = resolveAllowedAppOrigin(env, requestUrl);
  const state = randomToken(32);
  const codeVerifier = randomToken(48);
  const codeChallenge = await pkceChallengeS256(codeVerifier);
  const stateHash = await sha256HexToken(state);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const returnTo = sanitizeReturnTo(opts.returnTo);

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM oauth_states WHERE expires_at <= ?1`).bind(now),
    env.DB
      .prepare(
        `INSERT INTO oauth_states
           (state_hash, redirect_origin, code_verifier, return_to, plan_intent, purpose, workspace_id, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, NULL, 'cf_byoc', ?5, ?6, ?7)`,
      )
      .bind(stateHash, origin, codeVerifier, returnTo, cleanWorkspaceId, expiresAt, now),
  ]);

  const redirectUri = `${origin}/api/saas/cloudflare/oauth/callback`;
  const authUrl = new URL(CF_OAUTH_AUTH_URL);
  authUrl.searchParams.set("client_id", env.CLOUDFLARE_OAUTH_CLIENT_ID!.trim());
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", opts.scope?.trim() || DEFAULT_CF_OAUTH_SCOPES);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  return {
    authorizeUrl: authUrl.toString(),
    stateCookie: buildCfOAuthCookie(requestUrl, state, 600),
  };
}

export async function completeCloudflareOAuth(
  env: Env,
  request: Request,
  opts: { fetchImpl?: typeof fetch; isDataPlaneOwner?: boolean } = {},
): Promise<{
  redirectUrl: string;
  clearStateCookie: string;
  workspaceId: string;
  accountId: string;
  zonesCount: number;
  status: "CONNECTED" | "NEEDS_PERMISSIONS";
  missingRequired: string[];
}> {
  if (!cloudflareOAuthConfigured(env)) {
    throw badRequest("Cloudflare OAuth is not configured on this server.");
  }

  const url = new URL(request.url);
  const errorParam = url.searchParams.get("error");
  if (errorParam) {
    throw badRequest(`Cloudflare authorization was cancelled or denied (${errorParam}).`);
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  const cookieState = readCookie(request, CF_OAUTH_STATE_COOKIE);
  const enc = new TextEncoder();
  if (
    !code ||
    !state ||
    !cookieState ||
    !timingSafeEqualBytes(enc.encode(state), enc.encode(cookieState))
  ) {
    throw badRequest("Invalid or expired Cloudflare OAuth state. Please try connecting again.");
  }

  const stateHash = await sha256HexToken(state);
  const now = nowIso();
  const row = await env.DB
    .prepare(
      `DELETE FROM oauth_states
        WHERE state_hash = ?1 AND purpose = 'cf_byoc' AND expires_at > ?2
       RETURNING redirect_origin, code_verifier, return_to, workspace_id`,
    )
    .bind(stateHash, now)
    .first<{
      redirect_origin: string;
      code_verifier: string;
      return_to: string | null;
      workspace_id: string | null;
    }>();

  if (!row || !row.workspace_id) {
    throw badRequest("Cloudflare OAuth session expired. Please try again.");
  }

  const workspaceId = row.workspace_id;
  const redirectUri = `${row.redirect_origin}/api/saas/cloudflare/oauth/callback`;
  const fetchFn = opts.fetchImpl ?? fetch;

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: env.CLOUDFLARE_OAUTH_CLIENT_ID!.trim(),
    code_verifier: row.code_verifier,
  });
  const clientSecret = env.CLOUDFLARE_OAUTH_CLIENT_SECRET?.trim();
  if (clientSecret) {
    form.set("client_secret", clientSecret);
  }

  const tokenRes = await fetchFn(CF_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenRes.ok) {
    log.warn("cf_oauth_token_exchange_failed", { status: tokenRes.status, workspaceId });
    throw badRequest("Could not complete Cloudflare token exchange.");
  }
  const tokenJson = (await tokenRes.json().catch(() => null)) as CfOAuthTokenResponse | null;
  if (!tokenJson?.access_token) {
    throw badRequest("Cloudflare did not return an access token.");
  }

  const inspected = await inspectCustomerCloudflare(tokenJson.access_token, undefined, fetchFn);
  if (isSameHostAccount(env, inspected.accountId) && !opts.isDataPlaneOwner) {
    throw forbidden("You cannot bind a BYOC workspace to the platform host Cloudflare account.");
  }

  const encryptedToken = await encryptSecret(
    env,
    tokenJson.access_token,
    byocTokenAad(workspaceId),
  );
  const encryptedRefreshToken = tokenJson.refresh_token
    ? await encryptSecret(env, tokenJson.refresh_token, byocRefreshTokenAad(workspaceId))
    : null;
  const tokenExpiresAt =
    typeof tokenJson.expires_in === "number" && Number.isFinite(tokenJson.expires_in) && tokenJson.expires_in > 0
      ? new Date(Date.now() + tokenJson.expires_in * 1000).toISOString()
      : null;
  const oauthScope = tokenJson.scope?.trim() || DEFAULT_CF_OAUTH_SCOPES;
  const tokenHint = maskSecretHint(tokenJson.access_token);
  const zoneSummaries: ByocDiscoveredZoneSummary[] = inspected.zones.map((z) => ({
    id: z.id,
    name: z.name,
    status: z.status,
    type: z.type,
    ...(z.account?.id ? { accountId: z.account.id } : {}),
  }));
  const missingRequired = inspected.capabilities
    .filter((c) => c.required && !c.ok)
    .map((c) => c.capability);
  const connectionStatus: "CONNECTED" | "NEEDS_PERMISSIONS" =
    missingRequired.length === 0 ? "CONNECTED" : "NEEDS_PERMISSIONS";
  // byoc_connections.status has CHECK (status IN ('CONNECTED','EPHEMERAL_READY','NEEDS_REAUTH','ERROR'));
  // persist NEEDS_REAUTH alongside capabilities_json so getByocConnectionSummary surfaces NEEDS_PERMISSIONS.
  const dbStatus = connectionStatus === "CONNECTED" ? "CONNECTED" : "NEEDS_REAUTH";
  const savedAt = nowIso();

  await env.DB
    .prepare(
      `INSERT INTO byoc_connections
         (id, workspace_id, cf_account_id, cf_account_name, auth_type, storage_mode,
          encrypted_token, encrypted_refresh_token, token_expires_at, oauth_scope,
          token_hint, capabilities_json, zones_json, status, last_verified_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 'oauth', 'MANAGED', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?13)
       ON CONFLICT(workspace_id) DO UPDATE SET
         id = COALESCE(byoc_connections.id, excluded.id),
         cf_account_id = excluded.cf_account_id,
         cf_account_name = excluded.cf_account_name,
         auth_type = 'oauth',
         storage_mode = 'MANAGED',
         encrypted_token = excluded.encrypted_token,
         encrypted_refresh_token = COALESCE(excluded.encrypted_refresh_token, byoc_connections.encrypted_refresh_token),
         token_expires_at = excluded.token_expires_at,
         oauth_scope = excluded.oauth_scope,
         token_hint = excluded.token_hint,
         capabilities_json = excluded.capabilities_json,
         zones_json = excluded.zones_json,
         status = excluded.status,
         last_verified_at = excluded.last_verified_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      newId(),
      workspaceId,
      inspected.accountId,
      inspected.accountName,
      encryptedToken,
      encryptedRefreshToken,
      tokenExpiresAt,
      oauthScope,
      tokenHint,
      JSON.stringify(inspected.capabilities),
      JSON.stringify(zoneSummaries),
      dbStatus,
      savedAt,
    )
    .run();

  const baseDest = row.return_to ?? "/onboarding";
  const sep = baseDest.includes("?") ? "&" : "?";
  const redirectUrl =
    connectionStatus === "CONNECTED"
      ? `${row.redirect_origin}/#${baseDest}${sep}cfConnected=1`
      : `${row.redirect_origin}/#${baseDest}${sep}cfConnected=1&cfStatus=needs_permissions`;

  log.info("cf_oauth_connected", {
    workspaceId,
    accountId: inspected.accountId,
    zonesCount: inspected.zones.length,
    status: connectionStatus,
    missingRequired,
  });

  return {
    redirectUrl,
    clearStateCookie: clearCloudflareOAuthStateCookie(request.url),
    workspaceId,
    accountId: inspected.accountId,
    zonesCount: inspected.zones.length,
    status: connectionStatus,
    missingRequired,
  };
}

export async function getValidByocToken(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const row = await env.DB
    .prepare(
      `SELECT encrypted_token, auth_type, encrypted_refresh_token, token_expires_at, storage_mode
         FROM byoc_connections
        WHERE workspace_id = ?1
        LIMIT 1`,
    )
    .bind(workspaceId)
    .first<{
      encrypted_token: string | null;
      auth_type: string | null;
      encrypted_refresh_token: string | null;
      token_expires_at: string | null;
      storage_mode: string | null;
    }>();

  if (!row || !row.encrypted_token || row.storage_mode === "EPHEMERAL") {
    return null;
  }

  if (row.auth_type === "oauth" && row.token_expires_at && row.encrypted_refresh_token) {
    const expiresMs = Date.parse(row.token_expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now() + TOKEN_REFRESH_SKEW_MS) {
      if (!env.CLOUDFLARE_OAUTH_CLIENT_ID?.trim()) {
        throw new AppError(
          401,
          "CF_OAUTH_REAUTH_REQUIRED",
          "Cloudflare OAuth token expired and OAuth client credentials are not configured.",
        );
      }
      const refreshToken = await decryptSecret(
        env,
        row.encrypted_refresh_token,
        byocRefreshTokenAad(workspaceId),
      );
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: env.CLOUDFLARE_OAUTH_CLIENT_ID.trim(),
      });
      const clientSecret = env.CLOUDFLARE_OAUTH_CLIENT_SECRET?.trim();
      if (clientSecret) {
        form.set("client_secret", clientSecret);
      }

      const res = await fetchImpl(CF_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const json = res.ok
        ? ((await res.json().catch(() => null)) as CfOAuthTokenResponse | null)
        : null;
      if (!res.ok || !json?.access_token) {
        await env.DB
          .prepare(
            `UPDATE byoc_connections SET status = 'NEEDS_REAUTH', updated_at = ?2 WHERE workspace_id = ?1`,
          )
          .bind(workspaceId, nowIso())
          .run()
          .catch(() => null);
        log.warn("cf_oauth_refresh_failed", { workspaceId, status: res.status });
        throw new AppError(
          401,
          "CF_OAUTH_REAUTH_REQUIRED",
          "Cloudflare OAuth session expired. Please reconnect your Cloudflare account.",
        );
      }

      const nextEncryptedAccess = await encryptSecret(
        env,
        json.access_token,
        byocTokenAad(workspaceId),
      );
      const nextEncryptedRefresh = json.refresh_token
        ? await encryptSecret(env, json.refresh_token, byocRefreshTokenAad(workspaceId))
        : row.encrypted_refresh_token;
      const nextExpiresAt =
        typeof json.expires_in === "number" && Number.isFinite(json.expires_in) && json.expires_in > 0
          ? new Date(Date.now() + json.expires_in * 1000).toISOString()
          : null;
      const nextScope = json.scope?.trim() || null;

      await env.DB
        .prepare(
          `UPDATE byoc_connections
              SET encrypted_token = ?2,
                  encrypted_refresh_token = ?3,
                  token_expires_at = ?4,
                  oauth_scope = COALESCE(?5, oauth_scope),
                  token_hint = ?6,
                  status = 'CONNECTED',
                  updated_at = ?7
            WHERE workspace_id = ?1`,
        )
        .bind(
          workspaceId,
          nextEncryptedAccess,
          nextEncryptedRefresh,
          nextExpiresAt,
          nextScope,
          maskSecretHint(json.access_token),
          nowIso(),
        )
        .run();

      return json.access_token;
    }
  }

  return decryptSecret(env, row.encrypted_token, byocTokenAad(workspaceId));
}
