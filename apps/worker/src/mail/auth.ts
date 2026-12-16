import { AuthVerdict, type ArcAssessment, type HomographRisk } from "@mailvault/shared";
import { getDomain } from "tldts";
import { analyzeHomographSpoofing } from "./homograph";

/**
 * Sender authentication assessment (SPF / DKIM / DMARC).
 *
 * MIME Authentication-Results are sender-controlled and are retained only as observations.
 * Trust requires separate verified evidence; the Email Routing adapter currently has no
 * documented verified-authentication result to provide.
 */

export const AuthOutcome = {
  Pass: "pass",
  Fail: "fail",
  SoftFail: "softfail",
  Neutral: "neutral",
  None: "none",
  TempError: "temperror",
  PermError: "permerror",
} as const;
export type AuthOutcome = (typeof AuthOutcome)[keyof typeof AuthOutcome];

export type AuthMechanism = "spf" | "dkim" | "dmarc";
export type AnyAuthMechanism = AuthMechanism | "arc";
export type VerifiedAuthSource = "cryptographic-verifier" | "trusted-runtime-metadata";

export interface AuthEvidence {
  mechanism: AnyAuthMechanism;
  outcome: AuthOutcome;
  /** Domain the result vouches for or was verified against. */
  domain: string | null;
  aligned: boolean;
  source: "message-header" | VerifiedAuthSource;
  /** Which `Authentication-Results` issuer reported it (e.g. `google.com`, `cloudflare.com`). */
  reporter: string | null;
}

/** Only an independently verified producer may supply this; raw MIME is never converted to it. */
export interface VerifiedAuthEvidence {
  mechanism: AuthMechanism;
  outcome: AuthOutcome;
  domain: string | null;
  source: VerifiedAuthSource;
}

export interface AuthAssessment {
  verdict: AuthVerdict;
  /** Verified outcomes when available, otherwise outcomes reported by the header. */
  spf: AuthOutcome | null;
  dkim: AuthOutcome | null;
  dmarc: AuthOutcome | null;
  /** Verified passes that vouch for the From domain. */
  alignedPass: Record<AuthMechanism, boolean>;
  evidence: AuthEvidence[];
  /** Envelope MAIL FROM domain is unrelated to the header From domain. */
  envelopeMismatch: boolean;
  /** No recognized authentication result was parsed. */
  observed: boolean;
  reasons: string[];
  arc?: ArcAssessment | null;
  homograph?: HomographRisk | null;
}

const OUTCOMES = new Set<string>(Object.values(AuthOutcome));
const VERIFIED_SOURCES = new Set<string>(["cryptographic-verifier", "trusted-runtime-metadata"]);

export function bareDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  // Strip RFC 5322 quoted display-name segments so `"Evil <a@evil.com>" <victim@bank.com>`
  // never resolves to the display name's embedded address. If multiple unquoted `<...>`
  // angle-addrs remain, treat the header as ambiguous and refuse to extract a domain.
  const unquoted = value.replace(/"(?:\\.|[^"\\])*"/g, " ");
  const angleMatches = [...unquoted.matchAll(/<\s*([^<>\s]+@[^<>\s]+)\s*>/g)];
  if (angleMatches.length > 1) return null;
  let raw = (angleMatches[0]?.[1] ?? unquoted).trim().toLowerCase();
  if (!angleMatches[0] && (raw.includes("<") || raw.includes(">") || (raw.match(/@/g)?.length ?? 0) > 1)) {
    return null;
  }
  const at = raw.lastIndexOf("@");
  if (at >= 0) raw = raw.slice(at + 1);
  raw = raw.replace(/^\.+|\.+$/g, "").trim();
  return raw || null;
}

export function registrableDomain(domain: string | null): string | null {
  if (!domain) return null;
  const normalized = domain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (!normalized || !/^[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*$/u.test(normalized))
    return null;
  let asciiHostname: string;
  try {
    asciiHostname = new URL(`http://${normalized}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  return (
    getDomain(asciiHostname, {
      allowPrivateDomains: true,
      validateHostname: true,
    })?.toLowerCase() ?? null
  );
}

/** `child` equals `parent` or sits underneath it — DMARC relaxed-style alignment. */
export function domainsAlign(child: string | null, parent: string | null): boolean {
  if (!child || !parent) return false;
  if (child === parent) return true;
  return child.endsWith(`.${parent}`);
}

function domainLabel(raw: string): string {
  const value = raw.trim().replace(/^"|"$/g, "");
  const at = value.indexOf("=");
  const candidate = at >= 0 ? value.slice(at + 1) : value;
  return (bareDomain(candidate) ?? candidate).toLowerCase();
}

function stripRfcCommentsAndSplitSemicolons(line: string): string[] {
  let cleaned = "";
  let inQuotes = false;
  let commentDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (commentDepth === 0) cleaned += line.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (commentDepth === 0 && ch === '"') {
      inQuotes = !inQuotes;
      cleaned += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        commentDepth += 1;
        cleaned += " ";
        continue;
      }
      if (ch === ")" && commentDepth > 0) {
        commentDepth -= 1;
        cleaned += " ";
        continue;
      }
    }
    if (commentDepth === 0) cleaned += ch;
  }

  const parts: string[] = [];
  let current = "";
  inQuotes = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === "\\") {
      current += cleaned.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ";" && !inQuotes) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseLine(line: string): {
  pss: string | null;
  pairs: Array<{ mech: string; outcome: AuthOutcome; value: string | null }>;
} {
  const parts = stripRfcCommentsAndSplitSemicolons(line);
  const pss = parts.length > 0 ? bareDomain(parts[0]) : null;
  const pairs: Array<{ mech: string; outcome: AuthOutcome; value: string | null }> = [];
  for (const segment of parts.slice(1)) {
    const tokens = segment.split(/\s+/).filter(Boolean);
    const head = tokens[0];
    if (!head) continue;
    const eq = head.indexOf("=");
    if (eq <= 0) continue;
    const mech = head.slice(0, eq).toLowerCase();
    const outcome = head.slice(eq + 1).toLowerCase();
    if (!OUTCOMES.has(outcome)) continue;
    let value: string | null = null;
    for (const token of tokens.slice(1)) {
      if (/^(d|header\.d|header\.i|header\.from|smtp\.mailfrom|dtcp|selector)=/i.test(token)) {
        value = token;
        break;
      }
    }
    pairs.push({ mech, outcome: outcome as AuthOutcome, value });
  }
  return { pss, pairs };
}

function collect(authResults: string[], fromDomain: string | null): AuthEvidence[] {
  const evidence: AuthEvidence[] = [];
  for (const line of authResults) {
    const { pss, pairs } = parseLine(line);
    for (const pair of pairs) {
      if (pair.mech !== "spf" && pair.mech !== "dkim" && pair.mech !== "dmarc") continue;
      const vouched = pair.value ? domainLabel(pair.value) : pss;
      evidence.push({
        mechanism: pair.mech,
        outcome: pair.outcome,
        domain: vouched || null,
        aligned:
          !!vouched &&
          !!fromDomain &&
          domainsAlign(registrableDomain(vouched), registrableDomain(fromDomain)),
        source: "message-header",
        reporter: pss,
      });
    }
  }
  return evidence;
}

function collectVerified(
  evidence: VerifiedAuthEvidence[],
  fromDomain: string | null,
): AuthEvidence[] {
  return evidence.flatMap((item) => {
    if (
      !item ||
      !["spf", "dkim", "dmarc"].includes(item.mechanism) ||
      !OUTCOMES.has(item.outcome) ||
      !VERIFIED_SOURCES.has(item.source)
    )
      return [];
    const domain = item.domain ? bareDomain(item.domain) : null;
    return [
      {
        mechanism: item.mechanism,
        outcome: item.outcome,
        domain,
        aligned:
          !!domain &&
          !!fromDomain &&
          domainsAlign(registrableDomain(domain), registrableDomain(fromDomain)),
        source: item.source,
        reporter: null,
      },
    ];
  });
}

const BETTER: Record<string, number> = {
  [AuthOutcome.Pass]: 6,
  [AuthOutcome.Neutral]: 5,
  [AuthOutcome.SoftFail]: 4,
  [AuthOutcome.None]: 3,
  [AuthOutcome.TempError]: 2,
  [AuthOutcome.PermError]: 1,
  [AuthOutcome.Fail]: 0,
};

/** Prefer the most informative result within an evidence source; trust is assessed separately. */
function pick(list: AuthOutcome[]): AuthOutcome | null {
  if (list.length === 0) return null;
  const ranked = [...list].sort((a, b) => (BETTER[b] ?? 0) - (BETTER[a] ?? 0));
  return ranked[0] ?? null;
}

export function assessAuth(input: {
  authResults: string[];
  headerFrom: string | null;
  /** Optional unambiguous author addr-spec from RFC 5322 parser; overrides headerFrom regex when supplied. */
  authorAddress?: string | null;
  envelopeFrom: string | null;
  /** Independent verifier output only; this must never be populated from MIME headers. */
  verifiedEvidence?: VerifiedAuthEvidence[];
  /** Optional verified RFC 8617 ARC chain evaluation. */
  arc?: ArcAssessment | null;
  /** Optional workspace domains for cousin-domain BEC homograph detection. */
  protectedDomains?: readonly string[];
}): AuthAssessment {
  const fromDomain =
    input.authorAddress !== undefined
      ? bareDomain(input.authorAddress)
      : bareDomain(input.headerFrom);
  const envelopeDomain = bareDomain(input.envelopeFrom);
  const headerEvidence = collect(input.authResults, fromDomain);
  const verifiedEvidence = collectVerified(input.verifiedEvidence ?? [], fromDomain);
  const evidence = [...headerEvidence, ...verifiedEvidence];
  const alignedPass: Record<AuthMechanism, boolean> = { spf: false, dkim: false, dmarc: false };

  for (const item of verifiedEvidence) {
    if (
      item.outcome === AuthOutcome.Pass &&
      item.aligned &&
      item.mechanism !== "arc"
    ) {
      alignedPass[item.mechanism] = true;
    }
  }

  const result = {} as Record<AuthMechanism, AuthOutcome | null>;
  for (const mechanism of ["spf", "dkim", "dmarc"] as const) {
    const verified = verifiedEvidence.filter((item) => item.mechanism === mechanism);
    const observed = headerEvidence.filter((item) => item.mechanism === mechanism);
    result[mechanism] = pick(
      (verified.length > 0 ? verified : observed).map((item) => item.outcome),
    );
    if (alignedPass[mechanism]) result[mechanism] = AuthOutcome.Pass;
  }

  const envelopeMismatch =
    !!fromDomain && !!envelopeDomain
      ? registrableDomain(fromDomain) !== registrableDomain(envelopeDomain)
      : false;

  const trustedArcPass =
    input.arc?.status === "pass" &&
    input.arc.trustedSealer === true &&
    input.arc.preForwardAuthPass === true;

  if (input.arc && input.arc.status !== "none") {
    evidence.push({
      mechanism: "arc",
      outcome: input.arc.status === "pass" ? AuthOutcome.Pass : AuthOutcome.Fail,
      domain: input.arc.sealerDomain,
      aligned: Boolean(trustedArcPass),
      source: "cryptographic-verifier",
      reporter: null,
    });
  }

  const reasons: string[] = [];
  let verdict: AuthVerdict = AuthVerdict.Unverified;
  const trustedDmarcFailure =
    !trustedArcPass &&
    verifiedEvidence.some(
      (item) => item.mechanism === "dmarc" && item.outcome === AuthOutcome.Fail && item.aligned,
    );
  if (trustedDmarcFailure) {
    verdict = AuthVerdict.Spoofed;
    reasons.push("dmarc=fail");
  }
  if (!alignedPass.dmarc && !alignedPass.dkim && !alignedPass.spf && !trustedArcPass) {
    if (verdict !== AuthVerdict.Spoofed) {
      reasons.push(
        headerEvidence.length > 0
          ? "kết quả xác thực chỉ đến từ header do người gửi cung cấp"
          : "không có kết quả xác thực đã được xác minh",
      );
    }
  } else if (verdict !== AuthVerdict.Spoofed) {
    verdict = AuthVerdict.Trusted;
    if (alignedPass.dmarc) reasons.push("dmarc pass, aligned");
    if (alignedPass.dkim) reasons.push("dkim pass, aligned");
    if (alignedPass.spf) reasons.push("spf pass, aligned");
    if (trustedArcPass && !alignedPass.dmarc && !alignedPass.dkim && !alignedPass.spf) {
      reasons.push(`arc pass via ${input.arc?.sealerDomain ?? "trusted forwarder"}`);
    }
  }
  if (input.arc?.status === "fail") {
    reasons.push("arc=fail");
  }
  if (envelopeMismatch) reasons.push("envelope from khác domain người gửi");

  const homograph = analyzeHomographSpoofing({
    headerFrom: input.headerFrom,
    authorAddress: input.authorAddress,
    envelopeFrom: input.envelopeFrom,
    protectedDomains: input.protectedDomains,
  });
  if (homograph.suspicious) {
    for (const r of homograph.reasons) reasons.push(r.slice(0, 120));
  }

  return {
    verdict,
    spf: result.spf,
    dkim: result.dkim,
    dmarc: result.dmarc,
    alignedPass,
    evidence,
    envelopeMismatch,
    observed: evidence.length > 0,
    reasons,
    ...(input.arc && input.arc.status !== "none" ? { arc: input.arc } : {}),
    ...(homograph.suspicious || homograph.isPunycode ? { homograph } : {}),
  };
}
