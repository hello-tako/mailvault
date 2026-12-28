/**
 * People-only layer (T1): network-level limits on top of Turnstile + per-IP limits.
 *
 * Attack agents and account farms run from cloud and VPN networks; people mostly come from
 * home and mobile ISPs (CGNAT, so a per-IP key is too coarse there and too fine for a
 * rotating datacenter range). So creates are also limited per network prefix (/24 for IPv4,
 * /48 for IPv6) and per ASN, with a much tighter ASN budget for hosting networks, and
 * hosting networks cannot create at all once the day's budget leaves GREEN.
 *
 * Consumer VPN/privacy relays that many real people use (Cloudflare WARP, iCloud Private
 * Relay) are deliberately NOT listed: they only get the normal per-prefix and per-ASN limits.
 * The list is compiled into the bundle (no row reads) and changed through PRs.
 */

/** Hosting / cloud / VPN-heavy ASNs (largest sources of automated sign-ups). */
export const DATACENTER_ASNS: ReadonlySet<number> = new Set([
  // hyperscalers
  16509, 14618, 8987, // Amazon / AWS
  15169, 396982, 19527, 36040, 139070, // Google / GCP
  8075, 8068, 8069, // Microsoft / Azure
  31898, // Oracle Cloud
  45102, 37963, 134963, // Alibaba Cloud
  132203, 45090, 133478, // Tencent Cloud
  55990, 136907, // Huawei Cloud
  // VPS / dedicated
  14061, // DigitalOcean
  16276, // OVH
  24940, 213230, // Hetzner
  63949, // Linode / Akamai Connected Cloud
  20473, // Vultr (Choopa)
  51167, // Contabo
  12876, // Scaleway
  60781, 28753, // Leaseweb
  9009, // M247 (VPN exits)
  212238, 60068, // Datacamp / CDN77 (VPN exits)
  136787, // TEFINCOM (NordVPN)
  62240, // Clouvider
  49453, 202425, // Global Layer / IP Volume
  53667, // FranTech / BuyVM
  36352, // ColoCrossing
  46606, // Unified Layer
  40021, // Contabo US / Nocix
  398101, // GoDaddy
  35916, // MULTACOM
]);

export interface Network {
  asn: number | null;
  datacenter: boolean;
  /** /24 (IPv4) or /48 (IPv6) prefix of the client IP; never stored, only a rate-limit key */
  prefix: string | null;
}

export function ipPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(":")) {
    // expand "::" just enough to take the first three hextets
    const [head, tail = ""] = ip.toLowerCase().split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    if (full.length < 3) return null;
    return `${full.slice(0, 3).map((x) => x.replace(/^0+(?=.)/, "")).join(":")}::/48`;
  }
  return null;
}

export function networkOf(req: Request): Network {
  const cf = (req as unknown as { cf?: { asn?: number | string } }).cf;
  const asnRaw = cf?.asn;
  const asn = typeof asnRaw === "number" ? asnRaw : typeof asnRaw === "string" && /^\d+$/.test(asnRaw) ? Number(asnRaw) : null;
  return { asn, datacenter: asn !== null && DATACENTER_ASNS.has(asn), prefix: ipPrefix(req.headers.get("cf-connecting-ip")) };
}
