import { b64urlDecode, b64urlEncode, randomBytes, sha256, timingSafeEqual } from "./crypto";

/**
 * Inbox token (DESIGN.md §8): `mvt1.<base64url(address)>.<32-byte secret base64url>`.
 * The DO stores SHA-256(secret) only; the address in the token picks the DO through
 * `idFromName(address)` with no lookup table.
 */
export interface ParsedToken {
  address: string;
  secret: Uint8Array;
}

const ADDRESS_RE = /^[a-z0-9.+-]{3,64}@[a-z0-9.-]{3,253}$/;

export function mintToken(address: string): { token: string; secret: Uint8Array } {
  const secret = randomBytes(32);
  const token = `mvt1.${b64urlEncode(new TextEncoder().encode(address))}.${b64urlEncode(secret)}`;
  return { token, secret };
}

export function parseToken(token: string | null | undefined): ParsedToken | null {
  if (!token || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "mvt1") return null;
  try {
    const address = new TextDecoder().decode(b64urlDecode(parts[1]!));
    const secret = b64urlDecode(parts[2]!);
    if (secret.length !== 32 || !ADDRESS_RE.test(address)) return null;
    return { address, secret };
  } catch {
    return null;
  }
}

export function tokenHash(secret: Uint8Array): Promise<Uint8Array> {
  return sha256(secret);
}

export async function verifySecret(secret: Uint8Array, storedHash: Uint8Array): Promise<boolean> {
  const h = await sha256(secret);
  return timingSafeEqual(h, storedHash);
}

/** Bearer from `Authorization: Bearer mvt1…` or WS subprotocol `bearer.mvt1…`. */
export function bearerFrom(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  const proto = req.headers.get("sec-websocket-protocol");
  if (proto) {
    for (const p of proto.split(",").map((s) => s.trim())) {
      if (p.startsWith("bearer.")) return p.slice(7);
    }
  }
  return null;
}

/** Old token to purge when creating a new address: WS subprotocol `replace.mvt1…`. */
export function replaceFrom(req: Request): string | null {
  const proto = req.headers.get("sec-websocket-protocol");
  if (!proto) return null;
  for (const p of proto.split(",").map((s) => s.trim())) {
    if (p.startsWith("replace.")) return p.slice(8);
  }
  return null;
}
