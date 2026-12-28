/**
 * Connection and brute-force guard, in memory (the Worker keeps the durable lockout + audit).
 *  - caps concurrent connections per IP and in total;
 *  - counts auth failures per IP; past GW_AUTH_FAILS_BEFORE_BLOCK in the window the IP is refused
 *    at connect time for GW_BLOCK_MINUTES (fail2ban then bans it at the firewall);
 *  - a small delay after each failure (tarpit) slows online guessing further.
 */
export class Guard {
  private conns = new Map<string, number>();
  private total = 0;
  private fails = new Map<string, number[]>();
  private blocked = new Map<string, number>();

  constructor(
    private readonly perIp: number,
    private readonly maxTotal: number,
    private readonly failLimit: number,
    private readonly blockMs: number,
    private readonly windowMs = 15 * 60_000,
  ) {}

  /** Returns a reason string when the connection must be refused. */
  admit(ip: string): string | null {
    const until = this.blocked.get(ip);
    if (until && until > Date.now()) return "blocked";
    if (until) this.blocked.delete(ip);
    if (this.total >= this.maxTotal) return "busy";
    if ((this.conns.get(ip) ?? 0) >= this.perIp) return "too_many_connections";
    this.conns.set(ip, (this.conns.get(ip) ?? 0) + 1);
    this.total += 1;
    return null;
  }

  release(ip: string): void {
    const n = (this.conns.get(ip) ?? 1) - 1;
    if (n <= 0) this.conns.delete(ip);
    else this.conns.set(ip, n);
    this.total = Math.max(0, this.total - 1);
  }

  /** Record a failure; returns the tarpit delay in ms and whether the IP is now blocked. */
  fail(ip: string): { delayMs: number; blocked: boolean } {
    const now = Date.now();
    const list = (this.fails.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    list.push(now);
    this.fails.set(ip, list);
    const blocked = list.length >= this.failLimit;
    if (blocked) this.blocked.set(ip, now + this.blockMs);
    return { delayMs: Math.min(5000, 500 * list.length), blocked };
  }

  succeed(ip: string): void {
    this.fails.delete(ip);
  }

  stats(): { connections: number; blockedIps: number } {
    const now = Date.now();
    let blockedIps = 0;
    for (const until of this.blocked.values()) if (until > now) blockedIps += 1;
    return { connections: this.total, blockedIps };
  }
}

/** A "::ffff:1.2.3.4" mapped address is the IPv4 client it wraps. */
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return "unknown";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}
