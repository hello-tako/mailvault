import { arc as verifyMailauthArc } from "mailauth/lib/arc";
import { dkimVerify } from "mailauth/lib/dkim/verify";
import type { ArcAssessment } from "@mailvault/shared";
import { log } from "../lib/logging";
import {
  AuthOutcome,
  bareDomain,
  domainsAlign,
  registrableDomain,
} from "./auth";
import {
  DKIM_LIMITS,
  boundedTxtResolver,
  dohTxtResolver,
  type DkimLimits,
  type TxtResolver,
} from "./dkim";

export const DEFAULT_TRUSTED_ARC_SEALERS = [
  "google.com",
  "gmail.com",
  "googlemail.com",
  "microsoft.com",
  "outlook.com",
  "protection.outlook.com",
  "cloudflare.com",
  "fastmail.com",
  "messagingengine.com",
  "protonmail.ch",
  "proton.me",
  "icloud.com",
  "apple.com",
  "yahoo.com",
  "zoho.com",
] as const;

export interface VerifyArcOptions {
  resolveTxt?: TxtResolver;
  limits?: Partial<DkimLimits>;
  /** Organizational domains trusted to act as RFC 8617 ARC forwarders/sealers. */
  trustedSealers?: readonly string[];
  /** Raw `DkimVerifier.arc` state when already computed during `verifyDkim`, avoiding double parse. */
  preparsedArc?: unknown;
}

interface MailauthArcEntry {
  i?: number;
  "arc-seal"?: { parsed?: { d?: { value?: string } } };
  "arc-message-signature"?: { parsed?: { d?: { value?: string } } };
  "arc-authentication-results"?: { original?: string | Uint8Array; value?: string };
}

interface MailauthArcData {
  chain?: MailauthArcEntry[] | false;
  lastEntry?: MailauthArcEntry;
  error?: Error;
}

function hasRawArcHeader(raw: Uint8Array): boolean {
  // Fast header scan: bail before any parsing if no `ARC-` field exists in the header block.
  let lineStart = 0;
  for (let i = 0; i <= raw.length; i += 1) {
    if (i < raw.length && raw[i] !== 0x0a) continue;
    const lineEnd = i > lineStart && raw[i - 1] === 0x0d ? i - 1 : i;
    if (lineEnd === lineStart) break;
    if (
      lineEnd - lineStart > 9 &&
      (raw[lineStart]! | 0x20) === 0x61 && // 'a'
      (raw[lineStart + 1]! | 0x20) === 0x72 && // 'r'
      (raw[lineStart + 2]! | 0x20) === 0x63 && // 'c'
      raw[lineStart + 3] === 0x2d // '-'
    ) {
      return true;
    }
    lineStart = i + 1;
  }
  return false;
}

function isTrustedSealerDomain(
  domain: string | null,
  trustedList: readonly string[],
): boolean {
  if (!domain) return false;
  const org = registrableDomain(domain) ?? domain.toLowerCase();
  const lower = domain.toLowerCase();
  return trustedList.some((trusted) => {
    const t = trusted.trim().toLowerCase();
    return t.length > 0 && (domainsAlign(lower, t) || org === t);
  });
}

/**
 * Inspect `i=1` `ARC-Authentication-Results` to confirm whether the first trusted hop
 * observed `dmarc=pass` or an aligned `dkim=pass` / `spf=pass` for the visible `From` domain.
 */
function checkFirstHopPreForwardPass(
  firstEntry: MailauthArcEntry | undefined,
  authorFrom: string | null,
): boolean {
  if (!firstEntry) return false;
  const orig =
    firstEntry["arc-authentication-results"]?.original ??
    firstEntry["arc-authentication-results"]?.value ??
    "";
  const rawAar =
    typeof orig === "string"
      ? orig
      : orig instanceof Uint8Array
        ? new TextDecoder().decode(orig)
        : String(orig);
  if (!rawAar) return false;
  const unfolded = rawAar.replace(/\r?\n[ \t]+/g, " ").replace(/\([^()]*\)/g, " ");
  const fromDomain = bareDomain(authorFrom);
  const fromOrg = registrableDomain(fromDomain);
  // Refuse to attest an ambiguous / missing / multi-From author.
  if (!fromOrg) return false;

  // Evaluate each semicolon-delimited Authentication-Results clause independently so
  // `dkim=fail header.d=victim.com; dkim=pass header.d=evil.com` cannot cross-match.
  const clauses = unfolded.split(";").map((part) => part.trim()).filter(Boolean);

  for (const clause of clauses) {
    if (/\bdmarc\s*=\s*pass\b/i.test(clause)) {
      const hFromMatch = /\bheader\.from\s*=\s*([^\s;]+)/i.exec(clause);
      if (!hFromMatch) return true;
      const attestedOrg = registrableDomain(bareDomain(hFromMatch[1]));
      if (attestedOrg && domainsAlign(attestedOrg, fromOrg)) return true;
    }

    if (/\bdkim\s*=\s*pass\b/i.test(clause)) {
      const dMatch = /\bheader\.[di]\s*=\s*([^\s;]+)/i.exec(clause);
      if (dMatch) {
        const attestedOrg = registrableDomain(bareDomain(dMatch[1]));
        if (attestedOrg && domainsAlign(attestedOrg, fromOrg)) return true;
      }
    }

    if (/\bspf\s*=\s*pass\b/i.test(clause)) {
      const spfMatch = /\bsmtp\.mailfrom\s*=\s*([^\s;]+)/i.exec(clause);
      if (spfMatch) {
        const attestedOrg = registrableDomain(bareDomain(spfMatch[1]));
        if (attestedOrg && domainsAlign(attestedOrg, fromOrg)) return true;
      }
    }
  }

  return false;
}

/**
 * Cryptographically verify RFC 8617 Authenticated Received Chain (`ARC-Seal` +
 * `ARC-Message-Signature` + `ARC-Authentication-Results`).
 */
export async function verifyArcChain(
  raw: Uint8Array,
  authorFrom: string | null,
  options: VerifyArcOptions = {},
): Promise<ArcAssessment> {
  const none: ArcAssessment = {
    status: "none",
    instance: 0,
    sealerDomain: null,
    trustedSealer: false,
    preForwardAuthPass: false,
  };

  if (!options.preparsedArc && !hasRawArcHeader(raw)) {
    return none;
  }

  const limits: DkimLimits = { ...DKIM_LIMITS, ...options.limits };
  const resolver = boundedTxtResolver(options.resolveTxt ?? dohTxtResolver(), limits);
  const trustedList = options.trustedSealers ?? DEFAULT_TRUSTED_ARC_SEALERS;

  try {
    let arcData = options.preparsedArc as MailauthArcData | undefined;
    if (!arcData) {
      const verified = (await dkimVerify(
        Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength),
        {
          strict: true,
          rejectRsaSha1: true,
          resolver,
        },
      )) as { arc?: MailauthArcData };
      arcData = verified.arc;
    }

    if (!arcData || (!arcData.chain && !arcData.error)) {
      return none;
    }

    const result = (await verifyMailauthArc(
      arcData as unknown as Parameters<typeof verifyMailauthArc>[0],
      {
        resolver,
        strict: true,
      },
    )) as unknown as {
      status?: { result?: string };
      i?: number | false;
      signature?: { signingDomain?: string };
    };

    const rawStatus = (result?.status?.result ?? "none").toLowerCase();
    const instance = typeof result?.i === "number" && result.i > 0 ? result.i : 0;
    const chain = Array.isArray(arcData.chain) ? arcData.chain : [];
    const lastEntry = arcData.lastEntry ?? chain[chain.length - 1];
    const sealerDomain =
      bareDomain(
        result?.signature?.signingDomain ??
          lastEntry?.["arc-seal"]?.parsed?.d?.value ??
          lastEntry?.["arc-message-signature"]?.parsed?.d?.value ??
          null,
      ) ?? null;

    if (rawStatus === "none") return none;
    if (rawStatus !== AuthOutcome.Pass) {
      return {
        status: "fail",
        instance,
        sealerDomain,
        trustedSealer: false,
        preForwardAuthPass: false,
      };
    }

    // Every ARC hop in the chain must belong to a trusted sealer to prevent attacker self-sealing.
    const allHopsTrusted =
      chain.length > 0 &&
      chain.every((hop) => {
        const sealDom = bareDomain(hop["arc-seal"]?.parsed?.d?.value ?? null);
        const amsDom = bareDomain(hop["arc-message-signature"]?.parsed?.d?.value ?? null);
        return (
          isTrustedSealerDomain(sealDom, trustedList) &&
          isTrustedSealerDomain(amsDom, trustedList)
        );
      });

    const preForwardAuthPass = checkFirstHopPreForwardPass(chain[0], authorFrom);

    return {
      status: "pass",
      instance,
      sealerDomain,
      trustedSealer: allHopsTrusted,
      preForwardAuthPass,
    };
  } catch (err) {
    log.warn("mail_arc_unverified", {
      error: err instanceof Error ? err.message : "arc_error",
    });
    return none;
  }
}
