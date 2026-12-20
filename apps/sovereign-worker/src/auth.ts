import { type SovereignEnv } from "./types";

export const COOKIE_NAME = "mv_node_key";
export const CSRF_HEADER = "x-mailvault-csrf";
const SESSION_PREFIX = "sess_v1";

const textEncoder = new TextEncoder();

export function constantTimeEq(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0 && ba.length > 0;
}

export function getExpectedAccessKey(env: SovereignEnv): string {
  return typeof env.OWNER_ACCESS_KEY === "string" ? env.OWNER_ACCESS_KEY.trim() : "";
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    let rawVal = part.slice(eqIdx + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1);
    }
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return null;
    }
  }
  return null;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  const bytes = new Uint8Array(sig);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Derive an expiring HMAC-SHA256 session cookie token from `OWNER_ACCESS_KEY`
 * so the raw master key is never written into browser cookies.
 */
export async function createSessionToken(secret: string, ttlSeconds: number): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const mac = await hmacSha256Hex(secret, `${SESSION_PREFIX}:${exp}`);
  return `${SESSION_PREFIX}.${exp}.${mac}`;
}

export async function verifySessionToken(token: string, secret: string): Promise<boolean> {
  if (!token || !secret) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== SESSION_PREFIX) return false;
  const exp = Number.parseInt(parts[1] ?? "", 10);
  const providedMac = parts[2] ?? "";
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  if (!/^[0-9a-f]{64}$/i.test(providedMac)) return false;
  const expectedMac = await hmacSha256Hex(secret, `${SESSION_PREFIX}:${exp}`);
  return constantTimeEq(providedMac.toLowerCase(), expectedMac);
}

export type AuthMethod = "bearer" | "key-header" | "cookie";

export async function authenticateRequest(
  req: Request,
  env: SovereignEnv,
): Promise<{ ok: true; via: AuthMethod } | { ok: false }> {
  const expected = getExpectedAccessKey(env);
  if (!expected) return { ok: false };

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1] && constantTimeEq(match[1].trim(), expected)) {
      return { ok: true, via: "bearer" };
    }
  }

  const keyHeader = req.headers.get("x-mailvault-key");
  if (keyHeader && constantTimeEq(keyHeader.trim(), expected)) {
    return { ok: true, via: "key-header" };
  }

  const cookieVal = readCookie(req, COOKIE_NAME);
  if (cookieVal !== null) {
    if (await verifySessionToken(cookieVal, expected)) {
      return { ok: true, via: "cookie" };
    }
  }

  return { ok: false };
}

/** Synchronous check for Bearer / x-mailvault-key (kept for unit callers). */
export function isAuthorized(req: Request, env: SovereignEnv): boolean {
  const expected = getExpectedAccessKey(env);
  if (!expected) return false;

  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1] && constantTimeEq(match[1].trim(), expected)) {
      return true;
    }
  }

  const keyHeader = req.headers.get("x-mailvault-key");
  if (keyHeader && constantTimeEq(keyHeader.trim(), expected)) {
    return true;
  }

  return false;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Enforce custom-header + same-origin CSRF protection whenever a state-changing
 * request is authenticated via browser cookies (P0 defense).
 */
export function verifyCookieCsrf(req: Request): { ok: true } | { ok: false; reason: string } {
  const method = req.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return { ok: true };

  if (!req.headers.get(CSRF_HEADER) && !req.headers.get("x-mailvault")) {
    return { ok: false, reason: "Missing CSRF protection header" };
  }

  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  if (!origin && !referer) {
    return { ok: false, reason: "Missing Origin header" };
  }

  try {
    const reqOrigin = new URL(req.url).origin;
    const sourceOrigin = new URL(origin ?? referer!).origin;
    if (sourceOrigin !== reqOrigin) {
      return { ok: false, reason: "Cross-origin request rejected" };
    }
  } catch {
    return { ok: false, reason: "Invalid Origin header" };
  }
  return { ok: true };
}

export function isHttpsRequest(req: Request): boolean {
  const forwarded = req.headers.get("x-forwarded-proto");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildSessionCookie(req: Request, value: string, maxAge: number): string {
  const ttl = Math.max(0, Math.floor(maxAge));
  const secure = isHttpsRequest(req) ? "; Secure" : "";
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure}`;
}

export interface SecurityHeaderOptions {
  allowInlineHtml?: boolean;
  isAttachment?: boolean;
  cacheControl?: string;
}

const ATTACHMENT_CSP = "default-src 'none'; sandbox";
const UI_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'self' about:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const DEFAULT_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export function withSecurityHeaders(
  res: Response,
  req: Request,
  opts?: SecurityHeaderOptions,
): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Cache-Control", opts?.cacheControl ?? "no-store");

  if (isHttpsRequest(req)) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  if (opts?.isAttachment) {
    headers.set("Content-Security-Policy", ATTACHMENT_CSP);
  } else if (opts?.allowInlineHtml) {
    headers.set("Content-Security-Policy", UI_HTML_CSP);
  } else {
    headers.set("Content-Security-Policy", DEFAULT_CSP);
  }

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function jsonResponse(
  body: unknown,
  req: Request,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  return withSecurityHeaders(new Response(JSON.stringify(body), { status, headers }), req);
}
