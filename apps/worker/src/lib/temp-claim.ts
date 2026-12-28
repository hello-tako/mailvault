/**
 * MailVault Temp → MailVault claim tickets (apps/temp/src/claim.ts is the signer).
 *
 *   ticket = base64url(JSON {l, lc, exp}) "." base64url(HMAC-SHA256(TEMP_CLAIM_SECRET, "claim.v1." + payload))
 *
 * The ticket only suggests a local part ("mint.otter") and a locale for the sign-up page.
 * It is not a credential: it grants nothing, reserves nothing and carries no address, token
 * or mail data. Behind config: with TEMP_CLAIM_SECRET unset the feature is off and the
 * endpoint answers `{ enabled: false }`.
 */
export type TempClaimLocale = "vi" | "en" | "ja";
export interface TempClaim {
  local: string;
  locale: TempClaimLocale;
  exp: number;
}
export type TempClaimResult =
  | { ok: true; claim: TempClaim }
  | { ok: false; reason: "disabled" | "malformed" | "bad_signature" | "expired" };

/** Temp issues tickets for 15 minutes; allow 60 s of clock skew on top. */
export const TEMP_CLAIM_MAX_TTL_SEC = 900 + 60;
const LOCAL_RE = /^[a-z]{2,10}\.[a-z]{2,10}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function b64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function tempClaimEnabled(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.trim().length >= 16;
}

export async function verifyTempClaim(
  secret: string | undefined,
  ticket: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<TempClaimResult> {
  if (!tempClaimEnabled(secret)) return { ok: false, reason: "disabled" };
  if (!ticket || ticket.length > 512) return { ok: false, reason: "malformed" };
  const parts = ticket.split(".");
  if (parts.length !== 2 || !B64URL_RE.test(parts[0]!) || !B64URL_RE.test(parts[1]!)) {
    return { ok: false, reason: "malformed" };
  }
  const [payload, sig] = parts as [string, string];
  let sigBytes: Uint8Array;
  try {
    sigBytes = b64urlToBytes(sig);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (sigBytes.length !== 32) return { ok: false, reason: "bad_signature" };
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret.trim()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  // subtle.verify compares in constant time
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(`claim.v1.${payload}`));
  if (!valid) return { ok: false, reason: "bad_signature" };
  let body: { l?: unknown; lc?: unknown; exp?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(b64urlToBytes(payload))) as typeof body;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const { l, lc, exp } = body;
  if (typeof l !== "string" || !LOCAL_RE.test(l)) return { ok: false, reason: "malformed" };
  if (lc !== "vi" && lc !== "en" && lc !== "ja") return { ok: false, reason: "malformed" };
  if (typeof exp !== "number" || !Number.isInteger(exp)) return { ok: false, reason: "malformed" };
  if (exp < nowSec || exp > nowSec + TEMP_CLAIM_MAX_TTL_SEC) return { ok: false, reason: "expired" };
  return { ok: true, claim: { local: l, locale: lc, exp } };
}
