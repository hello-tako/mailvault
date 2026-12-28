import { b64urlEncode, hmac } from "./crypto";

/**
 * Claim ticket for the MailVault funnel (DESIGN.md §16). Contract shared with MailVault main
 * (apps/worker/src/lib/temp-claim.ts verifies it; both sides pin the same test vector):
 *
 *   ticket  = base64url(JSON {l, lc, exp}) "." base64url(HMAC-SHA256(secret, "claim.v1." + payload))
 *   l       = suggested local part "adj.noun" (never the temp domain, never the random tail)
 *   lc      = "vi" | "en" | "ja"
 *   exp     = unix seconds, issue time + 900
 *
 * It carries no address, token, IP or mail data; it only lets MailVault pre-fill a name.
 */
export const CLAIM_TTL_SEC = 900;

export async function signClaimTicket(secret: string, words: string, lang: string, now = Date.now()): Promise<string> {
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({ l: words, lc: lang, exp: Math.floor(now / 1000) + CLAIM_TTL_SEC })));
  const sig = b64urlEncode(await hmac(secret, `claim.v1.${payload}`));
  return `${payload}.${sig}`;
}
