/**
 * The Screener's pure half: who the sender is, and whether a message is ever a candidate
 * for screening. Kept free of the database so the rules are unit-testable on their own.
 *
 * A message is screened only when *nothing* says the owner already wants it:
 *  - it carries a one-time code (a sign-up or a login is wanted now, never held back);
 *  - it failed the spoof checks (it keeps the existing "Khác" treatment and its red chip);
 *  - a rule the owner wrote already filed it;
 *  - it is a reply in a conversation the owner took part in;
 *  - it comes from one of the owner's own domains.
 */

/**
 * Public mailbox providers: a whole-domain allow or block there would decide for millions
 * of unrelated people, so only per-address decisions are accepted for them.
 */
const PUBLIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.jp",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.de",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "yandex.ru",
  "qq.com",
  "163.com",
  "126.com",
  "naver.com",
  "docomo.ne.jp",
  "ezweb.ne.jp",
  "softbank.ne.jp",
  "i.softbank.jp",
  "au.com",
  "fastmail.com",
  "hey.com",
  "tutanota.com",
]);

const ADDRESS_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/**
 * A domain in the one spelling every comparison uses: lower-case ASCII, IDN labels in their
 * punycode (`xn--`) form, no trailing root dot. `Bücher.example` and `xn--bcher-kva.example`
 * are the same sender domain, so they must be the same key. Null when it is not a hostname.
 */
export function canonicalDomain(value: string): string | null {
  const d = value.trim().toLowerCase().replace(/\.+$/, "");
  if (!d || d.length > 253) return null;
  if (/^[\x21-\x7e]+$/.test(d)) return d;
  try {
    const host = new URL(`http://${d}/`).hostname;
    return host && host.length <= 253 && /^[a-z0-9.-]+$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/**
 * The bare, lower-cased address in a From header (`"Name" <a@b.example>` or `a@b.example`).
 * Null when the header is empty or ambiguous (two angle-addrs), so the message is simply
 * never screened rather than screened under the wrong sender. The domain is canonical
 * (`canonicalDomain`), so an IDN sender has one key whichever way the header spelled it.
 */
export function senderAddressOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const unquoted = value.replace(/"(?:\\.|[^"\\])*"/g, " ");
  const angle = [...unquoted.matchAll(/<\s*([^<>\s]+@[^<>\s]+)\s*>/g)];
  if (angle.length > 1) return null;
  let raw = (angle[0]?.[1] ?? unquoted).trim().toLowerCase();
  if (!angle[0] && (raw.includes("<") || raw.includes(">"))) return null;
  if (raw.startsWith("mailto:")) raw = raw.slice("mailto:".length);
  const at = raw.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = canonicalDomain(raw.slice(at + 1));
  if (!domain) return null;
  raw = `${raw.slice(0, at)}@${domain}`;
  if (raw.length > 320 || !ADDRESS_RE.test(raw)) return null;
  return raw;
}

/** The display name of a From header, without quotes; null for a bare address. */
export function senderNameOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const lt = value.indexOf("<");
  if (lt <= 0) return null;
  const name = value
    .slice(0, lt)
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/\\(.)/g, "$1")
    .trim();
  return name || null;
}

export function senderDomainOfAddress(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1).toLowerCase() : address.toLowerCase();
}

export function isPublicMailDomain(domain: string): boolean {
  return PUBLIC_MAIL_DOMAINS.has(domain.trim().toLowerCase());
}

/** A domain decision value: bare, lower-cased, no leading `@` or dots. */
export function normalizeDecisionDomain(value: string): string | null {
  const d = canonicalDomain(value.trim().replace(/^@+/, "").replace(/^\.+/, ""));
  if (!d || d.length > 253 || !/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(d) || d.includes("..")) return null;
  return d;
}

/**
 * Every domain a domain decision could be stored under for this sender domain, most specific
 * first: `a.mail.corp.example` → `a.mail.corp.example`, `mail.corp.example`, `corp.example`.
 * A bare top-level label is never a candidate (normalizeDecisionDomain refuses one).
 */
export function domainCandidates(domain: string): string[] {
  const labels = domain.toLowerCase().split(".").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2 && out.length < 16; i += 1) out.push(labels.slice(i).join("."));
  return out;
}

export interface ScreenFacts {
  senderKey: string | null;
  hasCode: boolean;
  /** `SPOOFED`, or the homograph/display-name check flagged it. */
  spoofed: boolean;
  /** A rule the owner wrote already filed (archived) it. */
  filedByRule: boolean;
}

/** True when the message is never a candidate for the Screener, whatever the sender. */
export function screenerExempt(f: ScreenFacts): boolean {
  return !f.senderKey || f.hasCode || f.spoofed || f.filedByRule;
}

export type ScreenOutcome = "deliver" | "allowed" | "pending" | "blocked";
