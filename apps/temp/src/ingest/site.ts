/**
 * Registrable-domain helper shared by the worker (Acceptance Map) and the browser app (safe
 * link opener). A compiled "PSL-lite": the second-level suffixes that matter for the VI/JA/EN
 * audience. Not a full Public Suffix List on purpose: no row reads, no 200 KB table.
 */
const SLD = new Set([
  "co", "com", "ne", "or", "ac", "go", "gov", "edu", "net", "org", "lg", "ed", "ad", "gr", "mil", "biz", "info", "name", "int", "nic",
]);
/** ccTLDs whose registrations normally sit under a second-level label (com.vn, co.jp, co.uk…). */
const CC2 = new Set(["vn", "jp", "uk", "au", "nz", "th", "id", "my", "sg", "ph", "br", "mx", "ar", "tw", "hk", "kr", "in", "za", "tr", "il", "cn", "pk", "eg", "ua", "kh", "la", "mm", "np", "bd", "lk"]);

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export function normHost(host: string | null | undefined): string {
  return String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
}

export function isHostname(host: string): boolean {
  return HOST_RE.test(host);
}

/** eTLD+1 under PSL-lite: mail.notion.so → notion.so, foo.shopee.co.th → shopee.co.th. */
export function registrable(host: string): string {
  const h = normHost(host);
  const p = h.split(".").filter(Boolean);
  if (p.length <= 2) return p.join(".");
  const tld = p[p.length - 1]!;
  const sld = p[p.length - 2]!;
  if (CC2.has(tld) && SLD.has(sld)) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
}

/** The brand label of a registrable domain: shopee.co.th → shopee, notion.so → notion. */
export function siteLabel(site: string): string {
  return registrable(site).split(".")[0] ?? "";
}

/**
 * Normalises what a person types into the "where are you signing up?" box:
 * "Shopee VN" → { label: "shopee" }, "https://www.discord.com/register" → { site: "discord.com", label: "discord" }.
 */
export function parseSiteQuery(q: string | null | undefined): { label: string; site: string | null } | null {
  let s = String(q ?? "").trim().toLowerCase().slice(0, 120);
  if (!s) return null;
  s = s.replace(/^[a-z]+:\/\//, "").replace(/^www\./, "");
  s = s.split(/[/?#\s]/)[0] ?? "";
  if (s.includes("@")) s = s.split("@").pop() ?? "";
  if (s.includes(".")) {
    const host = normHost(s.replace(/[^a-z0-9.-]/g, ""));
    if (!isHostname(host)) return null;
    const site = registrable(host);
    const label = siteLabel(site);
    return label ? { label, site } : null;
  }
  const label = s.replace(/[^a-z0-9-]/g, "");
  return label.length >= 1 && label.length <= 63 ? { label, site: null } : null;
}
