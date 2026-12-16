import type { HomographRisk } from "@mailvault/shared";
import { bareDomain, registrableDomain } from "./auth";

/**
 * Curated high-value brand SLDs frequently targeted by homograph, punycode, and
 * visual cousin-domain BEC attacks (global + Vietnam/APAC enterprise ecosystem).
 */
const PROTECTED_BRAND_SLDS = [
  "google",
  "gmail",
  "microsoft",
  "outlook",
  "office365",
  "apple",
  "icloud",
  "cloudflare",
  "paypal",
  "stripe",
  "github",
  "gitlab",
  "amazon",
  "aws",
  "binance",
  "coinbase",
  "vietcombank",
  "techcombank",
  "mbbank",
  "vpbank",
  "bidv",
  "vietinbank",
  "fptcloud",
] as const;

/** Map common Cyrillic, Greek, and ASCII digit/digraph confusables to an ASCII visual skeleton. */
const CONFUSABLE_MAP: Record<string, string> = {
  "0": "o",
  "1": "l",
  "!": "l",
  "|": "l",
  "5": "s",
  // Cyrillic lower-case confusables
  "а": "a",
  "в": "b",
  "е": "e",
  "і": "i",
  "ј": "j",
  "к": "k",
  "м": "m",
  "н": "h",
  "о": "o",
  "р": "p",
  "с": "c",
  "т": "t",
  "у": "y",
  "х": "x",
  "ѕ": "s",
  // Greek lower-case confusables
  "α": "a",
  "β": "b",
  "ε": "e",
  "ι": "i",
  "κ": "k",
  "ν": "v",
  "ο": "o",
  "ρ": "p",
  "τ": "t",
  "υ": "u",
  "χ": "x",
};

function visualSkeleton(label: string): string {
  let mapped = "";
  for (const ch of label.toLowerCase()) {
    mapped += CONFUSABLE_MAP[ch] ?? ch;
  }
  return mapped
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/cl/g, "d");
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      if (a.length > b.length) i += 1;
      else if (b.length > a.length) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

/** Minimal RFC 3492 Punycode label decoder (`xn--...` -> Unicode) so workerd needs no extra dep. */
function decodePunycodeLabel(label: string): string {
  if (!label.toLowerCase().startsWith("xn--")) return label;
  const input = label.slice(4).toLowerCase();
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  let n = 128;
  let i = 0;
  let bias = 72;
  const output: number[] = [];

  const lastDelim = input.lastIndexOf("-");
  let pos = 0;
  if (lastDelim >= 0) {
    for (let k = 0; k < lastDelim; k += 1) {
      output.push(input.charCodeAt(k));
    }
    pos = lastDelim + 1;
  }

  const adapt = (deltaArg: number, numPoints: number, firstTime: boolean): number => {
    let delta = firstTime ? Math.floor(deltaArg / damp) : deltaArg >> 1;
    delta += Math.floor(delta / numPoints);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
  };

  const digitOf = (code: number): number => {
    if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26; // 0-9 -> 26-35
    if (code >= 0x61 && code <= 0x7a) return code - 0x61; // a-z -> 0-25
    return base;
  };

  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (pos >= input.length) return label;
      const digit = digitOf(input.charCodeAt(pos));
      pos += 1;
      if (digit >= base) return label;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const outLen = output.length + 1;
    bias = adapt(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) return label;
    output.splice(i, 0, n);
    i += 1;
  }

  try {
    return String.fromCodePoint(...output);
  } catch {
    return label;
  }
}

export function toUnicodeDomain(domain: string): string {
  return domain
    .split(".")
    .map((part) => decodePunycodeLabel(part))
    .join(".");
}

function hasMixedConfusableScripts(label: string): boolean {
  const hasLatin = /\p{Script=Latin}/u.test(label);
  const hasCyrillic = /\p{Script=Cyrillic}/u.test(label);
  const hasGreek = /\p{Script=Greek}/u.test(label);
  const scriptCount = Number(hasLatin) + Number(hasCyrillic) + Number(hasGreek);
  return scriptCount >= 2;
}

function extractDisplayNamePart(headerFrom: string | null): string {
  if (!headerFrom) return "";
  const angleIdx = headerFrom.lastIndexOf("<");
  if (angleIdx <= 0) return "";
  return headerFrom.slice(0, angleIdx).replace(/^[\s"']+|[\s"']+$/g, "").trim();
}

export interface HomographCheckInput {
  headerFrom: string | null;
  authorAddress?: string | null;
  envelopeFrom?: string | null;
  /** The mailbox's own domain names (e.g. `acme.vn`) to detect cousin-domain BEC attacks. */
  protectedDomains?: readonly string[];
}

export function analyzeHomographSpoofing(input: HomographCheckInput): HomographRisk {
  const rawDomain =
    (input.authorAddress !== undefined ? bareDomain(input.authorAddress) : null) ??
    bareDomain(input.headerFrom) ??
    bareDomain(input.envelopeFrom);

  if (!rawDomain) {
    return {
      suspicious: false,
      isPunycode: false,
      mixedScripts: false,
      displayNameEmailSpoof: false,
      lookalikeOf: null,
      unicodeDomain: null,
      reasons: [],
    };
  }

  let asciiDomain = rawDomain.toLowerCase();
  try {
    asciiDomain = new URL(`http://${rawDomain}`).hostname.toLowerCase();
  } catch {
    /* keep rawDomain */
  }

  const unicodeDom = toUnicodeDomain(asciiDomain);
  const isPunycode = asciiDomain.split(".").some((l) => l.startsWith("xn--"));
  const mixedScripts = unicodeDom.split(".").some((l) => hasMixedConfusableScripts(l));

  const reasons: string[] = [];
  if (isPunycode) {
    reasons.push(`punycode IDN domain (${asciiDomain} -> ${unicodeDom})`);
  }
  if (mixedScripts) {
    reasons.push(`mixed Unicode scripts in sender domain (${unicodeDom})`);
  }

  // Display-name email impersonation: `"ceo@company.com" <attacker@external.org>`
  let displayNameEmailSpoof = false;
  const displayPart = extractDisplayNamePart(input.headerFrom);
  const embeddedEmails = [...displayPart.matchAll(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g)];
  const actualOrg = registrableDomain(asciiDomain) ?? asciiDomain;

  for (const m of embeddedEmails) {
    const claimedDom = bareDomain(m[1]);
    const claimedOrg = registrableDomain(claimedDom) ?? claimedDom;
    if (claimedOrg && claimedOrg !== actualOrg) {
      displayNameEmailSpoof = true;
      reasons.push(`display name claims ${claimedOrg} while actual sender is ${actualOrg}`);
      break;
    }
  }

  // Visual skeleton / typo-squatting lookalike check
  let lookalikeOf: string | null = null;
  const unicodeOrg = toUnicodeDomain(actualOrg);
  const sld = unicodeOrg.split(".")[0] ?? "";
  const sldAscii = actualOrg.split(".")[0] ?? "";
  const sldSkeleton = visualSkeleton(sld);

  const customTargets = (input.protectedDomains ?? [])
    .map((d) => {
      const org = registrableDomain(d) ?? d.toLowerCase();
      return { sld: org.split(".")[0] ?? "", full: org };
    })
    .filter((t) => t.sld.length >= 4);

  // 1. Check against the workspace's own domains first (BEC cousin-domain protection)
  for (const target of customTargets) {
    if (actualOrg === target.full) continue;
    if (
      sldSkeleton === visualSkeleton(target.sld) ||
      (target.sld.length >= 5 && editDistanceAtMostOne(sldAscii, target.sld))
    ) {
      lookalikeOf = target.full;
      reasons.push(`cousin/lookalike of workspace domain ${target.full}`);
      break;
    }
  }

  // 2. Check against high-value global/regional brand SLDs
  if (!lookalikeOf && sld.length >= 4) {
    for (const brand of PROTECTED_BRAND_SLDS) {
      if (sldAscii === brand) continue; // Exact SLD (e.g. google.com / google.com.vn) is not a homoglyph
      if (
        sldSkeleton === brand ||
        (mixedScripts && sldSkeleton.includes(brand)) ||
        (brand.length >= 6 && !isPunycode && sldAscii !== brand && sldSkeleton === visualSkeleton(brand))
      ) {
        lookalikeOf = brand;
        reasons.push(`visual homoglyph lookalike of ${brand}`);
        break;
      }
    }
  }

  const suspicious = Boolean(
    mixedScripts || displayNameEmailSpoof || lookalikeOf || (isPunycode && lookalikeOf !== null),
  );

  return {
    suspicious,
    isPunycode,
    mixedScripts,
    displayNameEmailSpoof,
    lookalikeOf,
    unicodeDomain: unicodeDom !== asciiDomain ? unicodeDom : null,
    reasons,
  };
}
