/**
 * SSRF guard for the importer. The owner types the source host; the Worker only accepts public
 * DNS names, and here — where the TCP connection actually starts — the name is resolved and
 * every address checked, then the connection goes to that exact address (TLS still verifies
 * the certificate against the host name via SNI). A DNS answer that points at the VPS itself,
 * its LAN, loopback, link-local, CGNAT, multicast or documentation ranges is refused, so DNS
 * rebinding cannot turn the importer into a probe of the gateway's own network.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class BlockedHostError extends Error {
  constructor(readonly host: string, readonly address: string) {
    super(`refusing to connect to ${host} (${address}): not a public address`);
    this.name = "BlockedHostError";
  }
}

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}

const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4ToInt(ip);
    return !V4_BLOCKED.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (n & mask) === (v4ToInt(base) & mask);
    });
  }
  if (kind === 6) {
    const a = ip.toLowerCase();
    if (a === "::" || a === "::1") return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped?.[1]) return isPublicIp(mapped[1]);
    const first = parseInt(a.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    if (a.startsWith("2001:db8:") || a.startsWith("64:ff9b:") || a.startsWith("100::")) return false;
    return true;
  }
  return false;
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

const defaultResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

/** Resolve and vet a source host; returns the address to connect to. */
export async function resolvePublic(host: string, resolver: Resolver = defaultResolver): Promise<string> {
  if (isIP(host)) throw new BlockedHostError(host, host);
  const answers = await resolver(host);
  if (answers.length === 0) throw new Error(`no address for ${host}`);
  for (const a of answers) {
    if (!isPublicIp(a.address)) throw new BlockedHostError(host, a.address);
  }
  // Prefer IPv4: the VPS has both, many mail hosts publish AAAA that is slower to reach.
  return (answers.find((a) => a.family === 4) ?? answers[0]!).address;
}
