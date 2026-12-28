/**
 * Alias Firewall — the pure half: how sender domains are compared, what state an alias's
 * firewall is in, and the privacy score. Free of the database so it is unit-testable.
 *
 * Domains are compared by their registrable domain (`mail.shopee.vn` and `shopee.vn` are
 * the same site), so a site that sends from a subdomain is not a "leak" of itself.
 */
import type { FirewallLevel, FirewallScore, FirewallState } from "@mailvault/shared";
import { sanitizeServicePrefix } from "@mailvault/shared";
import { registrableDomain } from "./auth";
import { canonicalDomain } from "./screener";

/** How long after the first authenticated mail the alias keeps learning its rightful senders. */
export const LEARN_WINDOW_MS = 72 * 60 * 60 * 1000;
/** At most this many domains are learned automatically; more than that is a mailing list, not a site. */
export const MAX_LEARNED_OWNERS = 6;

/** The site a domain belongs to: `news.mail.shopee.vn` → `shopee.vn`. */
export function siteOf(domain: string | null | undefined): string | null {
  if (!domain) return null;
  const d = canonicalDomain(domain);
  if (!d) return null;
  return registrableDomain(d) ?? d;
}

export function sameSite(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = siteOf(a);
  const y = siteOf(b);
  return !!x && x === y;
}

/**
 * What the owner typed for "made for": a domain, a URL or an address. Returns the site's
 * registrable domain, or null when it is not a usable hostname.
 */
export function normalizeSiteInput(input: string | null | undefined): string | null {
  if (!input) return null;
  let v = input.trim().toLowerCase();
  if (!v) return null;
  if (v.includes("@") && !v.includes("/")) v = v.slice(v.lastIndexOf("@") + 1);
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(v)) {
    try {
      v = new URL(v).hostname;
    } catch {
      return null;
    }
  } else {
    v = v.split(/[/?#]/)[0] ?? "";
  }
  v = v.replace(/^www\./, "").replace(/:\d+$/, "");
  const site = siteOf(v);
  if (!site || !/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(site) || site.includes("..")) return null;
  return site;
}

export interface FirewallConfig {
  enabled: boolean;
  learnUntil: string | null;
  burnedAt: string | null;
}

export function firewallState(cfg: FirewallConfig | null, now: number = Date.now()): FirewallState {
  if (!cfg) return "learning";
  if (cfg.burnedAt) return "burned";
  if (!cfg.enabled) return "off";
  if (!cfg.learnUntil) return "learning";
  return Date.parse(cfg.learnUntil) > now ? "learning" : "armed";
}

/**
 * The per-alias privacy score. Starts at 100 and loses points for every site that wrote to
 * the alias without being one it was made for: 25 for a stranger still unreviewed, 35 for one
 * the owner confirmed by sending it to Trash. A stranger the owner let in costs nothing.
 */
export function firewallScore(input: {
  state: FirewallState;
  foreign: number;
  blocked: number;
  held: number;
  owners: number;
}): FirewallScore {
  const leaks = input.foreign + input.blocked;
  if (input.state === "off") return { score: null, level: "unknown", leaks, held: input.held };
  if (input.state === "learning" && input.owners === 0 && leaks === 0) {
    return { score: null, level: "unknown", leaks, held: input.held };
  }
  const score = Math.max(0, Math.min(100, 100 - 25 * input.foreign - 35 * input.blocked));
  const level: FirewallLevel = leaks === 0 ? "clean" : score >= 60 ? "watch" : "leaked";
  return { score, level, leaks, held: input.held };
}

/** The prefix for a replacement address: the site's first label (`shopee`) or the old prefix. */
export function replacementPrefix(madeFor: string | null, oldLocalPart: string): string {
  const fromSite = madeFor ? sanitizeServicePrefix((madeFor.split(".")[0] ?? "").slice(0, 20)) : "";
  if (fromSite) return fromSite;
  const dash = oldLocalPart.lastIndexOf("-");
  return dash > 0 ? sanitizeServicePrefix(oldLocalPart.slice(0, dash).slice(0, 20)) : "";
}
