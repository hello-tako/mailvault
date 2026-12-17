import { AuthVerdict, type BimiInfo } from "@mailvault/shared";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/util";
import { bareDomain, registrableDomain } from "./auth";
import {
  DKIM_LIMITS,
  boundedTxtResolver,
  dohTxtResolver,
  type TxtResolver,
} from "./dkim";

const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SAFE_SELECTOR = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function validateBimiHttpsUrl(raw: string | undefined, expectedExt: RegExp): string | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "[::1]" ||
    host === "0.0.0.0"
  ) {
    return null;
  }
  if (!expectedExt.test(parsed.pathname)) return null;
  return parsed.toString();
}

export function parseBimiTxtRecord(record: string): BimiInfo | null {
  const trimmed = record.trim();
  if (!/^v\s*=\s*BIMI1\s*;/i.test(trimmed)) return null;

  let rawLogo: string | undefined;
  let rawVmc: string | undefined;
  for (const part of trimmed.split(";").slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const tag = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (tag === "l") rawLogo = val;
    else if (tag === "a") rawVmc = val;
  }

  // RFC 9495: empty `l=` explicitly declines BIMI participation.
  if (!rawLogo) return null;
  const logoUrl = validateBimiHttpsUrl(rawLogo, /\.svgz?$/i);
  if (!logoUrl) return null;
  const vmcUrl = validateBimiHttpsUrl(rawVmc, /\.(?:pem|crt|cer)$/i);

  return {
    logoUrl,
    vmcUrl,
    verified: Boolean(vmcUrl),
  };
}

/**
 * Discover and cache a sender's BIMI brand logo (`<selector>._bimi.<domain>`).
 *
 * Security invariant (RFC 9495): BIMI is STRICTLY gated on `AuthVerdict.Trusted`.
 * Unverified or spoofed messages never trigger DNS lookups and never receive a brand logo.
 */
export async function resolveVerifiedBimi(
  db: D1Database,
  input: {
    verdict: AuthVerdict;
    authorFrom: string | null;
    bimiSelector?: string | null;
    resolveTxt?: TxtResolver;
  },
): Promise<BimiInfo | null> {
  if (input.verdict !== AuthVerdict.Trusted) return null;
  const fromDomain = bareDomain(input.authorFrom);
  const orgDomain = registrableDomain(fromDomain);
  if (!fromDomain || !orgDomain) return null;

  const rawSelector = input.bimiSelector?.trim() || "default";
  const selector = SAFE_SELECTOR.test(rawSelector) ? rawSelector.toLowerCase() : "default";
  const cacheKey = `${selector}:${fromDomain}`;
  const now = nowIso();

  const cached = await db
    .prepare(
      `SELECT logo_url, vmc_url, verified, expires_at
         FROM bimi_cache WHERE domain = ?1 LIMIT 1`,
    )
    .bind(cacheKey)
    .first<{
      logo_url: string | null;
      vmc_url: string | null;
      verified: number;
      expires_at: string;
    }>()
    .catch(() => null);

  if (cached && cached.expires_at > now) {
    if (!cached.logo_url) return null;
    return {
      logoUrl: cached.logo_url,
      vmcUrl: cached.vmc_url,
      verified: cached.verified === 1,
    };
  }

  const resolver = boundedTxtResolver(input.resolveTxt ?? dohTxtResolver(), {
    ...DKIM_LIMITS,
    maxDnsNames: 2,
    dnsTimeoutMs: 1_500,
  });

  const qnames =
    fromDomain !== orgDomain
      ? [`${selector}._bimi.${fromDomain}`, `default._bimi.${orgDomain}`]
      : [`${selector}._bimi.${fromDomain}`];

  let found: BimiInfo | null = null;
  for (const qname of qnames) {
    try {
      const records = await resolver(qname, "TXT");
      for (const chunks of records) {
        const parsed = parseBimiTxtRecord(chunks.join(""));
        if (parsed) {
          found = parsed;
          break;
        }
      }
      if (found) break;
    } catch {
      /* ENOTFOUND / ENODATA / timeout -> try fallback or negative-cache */
    }
  }

  const expiresAt = new Date(
    Date.now() + (found ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO bimi_cache (domain, logo_url, vmc_url, verified, checked_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(domain) DO UPDATE SET
         logo_url = excluded.logo_url,
         vmc_url = excluded.vmc_url,
         verified = excluded.verified,
         checked_at = excluded.checked_at,
         expires_at = excluded.expires_at`,
    )
    .bind(
      cacheKey,
      found?.logoUrl ?? null,
      found?.vmcUrl ?? null,
      found?.verified ? 1 : 0,
      now,
      expiresAt,
    )
    .run()
    .catch(() => undefined);

  return found;
}

export const MAX_BIMI_DECOMPRESSED_BYTES = 512 * 1024;

/**
 * Decode raw BIMI SVG/SVGZ bytes to UTF-8 text. `.svgz` (gzip-compressed) payloads are
 * decompressed through a bounded `DecompressionStream("gzip")` (default 512 KiB) to stop
 * gzip bombs before sanitization.
 */
export async function decodeBimiSvgBytes(
  bytes: Uint8Array,
  options: { pathname?: string; contentEncoding?: string | null; maxOutputBytes?: number } = {},
): Promise<string> {
  const maxBytes = options.maxOutputBytes ?? MAX_BIMI_DECOMPRESSED_BYTES;
  const hasGzipMagic = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!hasGzipMagic) {
    if (bytes.byteLength > maxBytes) {
      throw new AppError(
        502,
        "BIMI_TOO_LARGE",
        `Upstream BIMI SVG exceeds ${Math.round(maxBytes / 1024)} KiB limit.`,
      );
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AppError(
          502,
          "BIMI_TOO_LARGE",
          `Decompressed BIMI SVG exceeds ${Math.round(maxBytes / 1024)} KiB limit.`,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, "BIMI_INVALID_SVG", "Upstream BIMI .svgz is corrupt or unsupported.");
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(out);
}

/**
 * Sanitize an SVG Tiny PS (RFC 9495) brand logo before serving same-origin: strips scripts,
 * event handlers, foreignObject, and external resource references.
 */
export function sanitizeBimiSvg(rawSvg: string): string | null {
  const trimmed = rawSvg.trim();
  if (!trimmed || trimmed.length > 65_536 || !/<svg\b/i.test(trimmed)) return null;
  const cleaned = trimmed
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\s*(?:script|foreignObject|iframe|object|embed|audio|video|use)\b[\s\S]*?<\s*\/\s*(?:script|foreignObject|iframe|object|embed|audio|video|use)\s*>/gi, "")
    .replace(/<\s*(?:script|foreignObject|iframe|object|embed|use)\b[^>]*\/?>/gi, "")
    .replace(/\s+on[a-zA-Z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:xlink:href|href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/url\s*\([^)]*\)/gi, "none");
  return /<svg\b/i.test(cleaned) ? cleaned : null;
}

