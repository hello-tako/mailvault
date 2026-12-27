import { hmac, randomInt } from "../crypto";
import { ADJECTIVES, NOUNS } from "./words";

/**
 * Local-part format (DESIGN.md §8): `{adj}.{noun}.{s}{ttt}`
 *   s   = 1 base32 char = floor(epochHours) mod 32 (creation slot, 32-hour ring)
 *   ttt = 3 base32 chars = first 15 bits of HMAC-SHA256(ADDR_KEY, "adj.noun|domain|epochHour")
 * email() verifies both with zero subrequests and never wakes a Durable Object for an
 * invented or expired address.
 */
export const B32 = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford-ish, no i/l/o/u
const HOUR = 3_600_000;
const LOCAL_RE = /^([a-z]{2,10})\.([a-z]{2,10})\.([0-9a-hjkmnp-tv-z]{4})$/;

async function tail(key: string, words: string, domain: string, epochHour: number): Promise<string> {
  const mac = await hmac(key, `${words}|${domain}|${epochHour}`);
  const bits = ((mac[0]! << 16) | (mac[1]! << 8) | mac[2]!) >>> 9; // top 15 bits
  return B32[(bits >> 10) & 31]! + B32[(bits >> 5) & 31]! + B32[bits & 31]!;
}

export interface GeneratedAddress {
  local: string;
  domain: string;
  address: string;
  words: string;
}

export async function generateAddress(key: string, domain: string, now = Date.now()): Promise<GeneratedAddress> {
  const words = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}.${NOUNS[randomInt(NOUNS.length)]}`;
  const epochHour = Math.floor(now / HOUR);
  const local = `${words}.${B32[epochHour % 32]}${await tail(key, words, domain, epochHour)}`;
  return { local, domain, address: `${local}@${domain}`, words };
}

export type AddressCheck =
  | { ok: true; address: string; local: string; domain: string; createdHourStart: number }
  | { ok: false; reason: "malformed" | "bad_mac" | "expired" };

/** Lowercases, strips a `+tag`, and returns the canonical inbox address. */
export function canonicalize(rcpt: string): { local: string; domain: string } | null {
  const at = rcpt.lastIndexOf("@");
  if (at < 1) return null;
  let local = rcpt.slice(0, at).trim().toLowerCase();
  const domain = rcpt.slice(at + 1).trim().toLowerCase().replace(/\.$/, "");
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  if (!local || !domain) return null;
  return { local, domain };
}

/**
 * @param maxAgeMs  hard cap + grace (default 2h + 10min). The slot is hour-granular, so the
 *                  oldest valid slot start is now - (maxAge + 1h).
 */
export async function verifyAddress(
  key: string,
  rcpt: string,
  maxAgeMs: number,
  now = Date.now(),
): Promise<AddressCheck> {
  const c = canonicalize(rcpt);
  if (!c) return { ok: false, reason: "malformed" };
  const m = LOCAL_RE.exec(c.local);
  if (!m) return { ok: false, reason: "malformed" };
  const words = `${m[1]}.${m[2]}`;
  const code = m[3]!;
  const slot = B32.indexOf(code[0]!);
  const nowHour = Math.floor(now / HOUR);
  // The only epochHour within the last 32 hours that maps to this slot.
  const back = (((nowHour - slot) % 32) + 32) % 32;
  const epochHour = nowHour - back;
  const expected = await tail(key, words, c.domain, epochHour);
  if (expected !== code.slice(1)) return { ok: false, reason: "bad_mac" };
  const age = now - epochHour * HOUR;
  if (age > maxAgeMs + HOUR) return { ok: false, reason: "expired" };
  return { ok: true, address: `${c.local}@${c.domain}`, local: c.local, domain: c.domain, createdHourStart: epochHour * HOUR };
}
