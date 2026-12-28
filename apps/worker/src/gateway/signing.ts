/**
 * Request signing between the IMAP/SMTP gateway (a VPS) and this Worker.
 *
 * The gateway API is reachable on its own hostname with no Cloudflare Access in front of it
 * (Access answers a non-browser client with a login page), so every request proves itself:
 *
 *   X-MV-GW-Timestamp: unix seconds        (must be within ±300 s of the Worker's clock)
 *   X-MV-GW-Nonce:     16–64 url-safe chars (single use for state-changing requests)
 *   X-MV-GW-Signature: hex HMAC-SHA256(secret, canonical)
 *
 *   canonical = METHOD "\n" PATH "\n" SORTED_QUERY "\n" TIMESTAMP "\n" NONCE "\n" hex(SHA-256(body))
 *
 * A WebSocket upgrade cannot carry custom headers from every client library, so the same three
 * values may instead travel as the query parameters gw_ts, gw_nonce and gw_sig; parameters
 * starting with `gw_` are never part of SORTED_QUERY.
 *
 * Two secrets can be live at once (GATEWAY_SHARED_SECRET and GATEWAY_SHARED_SECRET_NEXT) so
 * the secret can be rotated without a window where the gateway is locked out.
 */

export const GW_MAX_SKEW_SECONDS = 300;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256HexBytes(body: ArrayBuffer | Uint8Array | string): Promise<string> {
  const data = typeof body === "string" ? encoder.encode(body) : body;
  return toHex(await crypto.subtle.digest("SHA-256", data as BufferSource));
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** Constant-time comparison of two hex strings of any length. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function sortedQuery(url: URL): string {
  const pairs: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (!key.startsWith("gw_")) pairs.push([key, value]);
  });
  pairs.sort((x, y) => (x[0] === y[0] ? (x[1] < y[1] ? -1 : 1) : x[0] < y[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

export function canonicalString(
  method: string,
  url: URL,
  timestamp: string,
  nonce: string,
  bodyHash: string,
): string {
  return [method.toUpperCase(), url.pathname, sortedQuery(url), timestamp, nonce, bodyHash].join("\n");
}

export async function signRequest(
  secret: string,
  method: string,
  url: URL,
  body: ArrayBuffer | Uint8Array | string,
  timestamp = Math.floor(Date.now() / 1000).toString(),
  nonce = crypto.randomUUID().replace(/-/g, ""),
): Promise<{ timestamp: string; nonce: string; signature: string }> {
  const bodyHash = await sha256HexBytes(body);
  const signature = await hmacHex(secret, canonicalString(method, url, timestamp, nonce, bodyHash));
  return { timestamp, nonce, signature };
}

export type SignatureCheck =
  | { ok: true; nonce: string; timestamp: number }
  | { ok: false; reason: "not_configured" | "missing" | "skew" | "bad_nonce" | "bad_signature" };

/**
 * Verify a signed request. Reads the body (as bytes) and hands it back so the route does not
 * need to read the stream a second time.
 */
export async function verifySignedRequest(
  secrets: Array<string | undefined>,
  request: Request,
  body: ArrayBuffer,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SignatureCheck> {
  const live = secrets.filter((s): s is string => typeof s === "string" && s.length >= 32);
  if (live.length === 0) return { ok: false, reason: "not_configured" };
  const url = new URL(request.url);
  const ts = request.headers.get("x-mv-gw-timestamp") ?? url.searchParams.get("gw_ts");
  const nonce = request.headers.get("x-mv-gw-nonce") ?? url.searchParams.get("gw_nonce");
  const sig = request.headers.get("x-mv-gw-signature") ?? url.searchParams.get("gw_sig");
  if (!ts || !nonce || !sig) return { ok: false, reason: "missing" };
  if (!/^\d{9,11}$/.test(ts)) return { ok: false, reason: "skew" };
  const tsNum = Number(ts);
  if (Math.abs(nowSeconds - tsNum) > GW_MAX_SKEW_SECONDS) return { ok: false, reason: "skew" };
  if (!NONCE_RE.test(nonce)) return { ok: false, reason: "bad_nonce" };
  const bodyHash = await sha256HexBytes(body);
  const canonical = canonicalString(request.method, url, ts, nonce, bodyHash);
  for (const secret of live) {
    const expected = await hmacHex(secret, canonical);
    if (timingSafeEqualHex(expected, sig.toLowerCase())) return { ok: true, nonce, timestamp: tsNum };
  }
  return { ok: false, reason: "bad_signature" };
}
