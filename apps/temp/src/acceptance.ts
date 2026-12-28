/**
 * Acceptance Map (T2): which sender sites recently delivered to which pool domain.
 *
 * What is kept: (brand label, sender site, pool domain, UTC day) → number of distinct inboxes
 * that got mail from the site, number of mails, number of "this site rejected the address"
 * reports, and the hour of the last delivery. Never an address, a subject or any content.
 *
 * Only authenticated senders count (DMARC pass, or DKIM pass with d= on the From domain's
 * registrable domain), so a forged From cannot paint a domain as "accepted by bank X".
 *
 * Budget: counts are buffered per isolate and written with the existing meter flush (every
 * 60 s / 200 events) as one D1 batch of upserts, bounded to ACCEPT_MAX_KEYS distinct keys per
 * flush. Writes are metered from D1's own rows_written, so the budget meter stays honest.
 */
import type { Env } from "./env";
import { utcDay } from "./config";
import { registrable, siteLabel } from "./ingest/site";
import type { AuthVerdict } from "./ingest/mime-lite";

export const ACCEPT_MAX_KEYS = 100;
export const ACCEPT_DAYS = 7;
/** hours → bucket shown to people (coarse on purpose; no exact timestamps) */
export type Recency = "6h" | "24h" | "7d";

interface Pending {
  label: string;
  site: string;
  domain: string;
  day: string;
  inboxes: number;
  mails: number;
  rejected: number;
  lastAt: number;
}

let pending = new Map<string, Pending>();
let dropped = 0;

/** Sender site for the map, or null when the sender is not authenticated as that site. */
export function acceptedSite(fromAddr: string | null, auth: AuthVerdict, spoof: boolean): string | null {
  if (spoof) return null;
  const fromDom = (fromAddr || "").split("@")[1]?.toLowerCase() ?? "";
  if (!fromDom || !fromDom.includes(".")) return null;
  const site = registrable(fromDom);
  if (auth.dmarc === "pass") return site;
  if (auth.dkim === "pass" && auth.dkimDomain && registrable(auth.dkimDomain) === site) return site;
  return null;
}

function bump(site: string, domain: string, d: { inboxes?: number; mails?: number; rejected?: number }, now: number): void {
  const day = utcDay(now);
  const k = `${site}|${domain}|${day}`;
  let p = pending.get(k);
  if (!p) {
    if (pending.size >= ACCEPT_MAX_KEYS) {
      dropped++;
      return;
    }
    p = { label: siteLabel(site), site, domain, day, inboxes: 0, mails: 0, rejected: 0, lastAt: 0 };
    pending.set(k, p);
  }
  p.inboxes += d.inboxes ?? 0;
  p.mails += d.mails ?? 0;
  p.rejected += d.rejected ?? 0;
  if (d.mails) p.lastAt = Math.max(p.lastAt, Math.floor(now / 3_600_000) * 3_600_000);
}

export function noteDelivered(site: string, poolDomain: string, firstFromSender: boolean, now = Date.now()): void {
  bump(site, poolDomain, { mails: 1, inboxes: firstFromSender ? 1 : 0 }, now);
}

export function noteRejected(site: string, poolDomain: string, now = Date.now()): void {
  bump(site, poolDomain, { rejected: 1 }, now);
}

export function pendingAcceptance(): number {
  return pending.size;
}

export function resetAcceptance(): void {
  pending = new Map();
  dropped = 0;
}

/**
 * Writes buffered counts (called from maybeFlush). Returns D1 rows written, as reported by
 * D1 itself, for the budget meter. On failure the counts are dropped (best effort, like the
 * meter); they are statistics, not data anyone depends on.
 */
export async function flushAcceptance(env: Env): Promise<number> {
  if (!pending.size) return 0;
  const rows = [...pending.values()];
  pending = new Map();
  const db = env.TEMP_DB;
  try {
    const res = await db.batch(
      rows.map((r) =>
        db
          .prepare(
            `INSERT INTO acceptance (label, site, domain, day, inboxes, mails, rejected, last_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(label, site, domain, day) DO UPDATE SET inboxes = inboxes + ?5, mails = mails + ?6, rejected = rejected + ?7, last_at = max(last_at, ?8)`,
          )
          .bind(r.label, r.site, r.domain, r.day, r.inboxes, r.mails, r.rejected, r.lastAt),
      ),
    );
    return res.reduce((n, x) => n + (Number(x.meta?.rows_written) || 1), 0);
  } catch {
    return rows.length; // assume one write each was attempted
  }
}

export interface SiteAcceptance {
  site: string;
  domains: { domain: string; inboxes: number; mails: number; rejected: number; recency: Recency | null }[];
  /** best active pool domain for this site, or null when no active domain has proof */
  recommend: string | null;
}

function recency(lastAt: number, now: number): Recency | null {
  if (!lastAt) return null;
  const h = (now - lastAt) / 3_600_000;
  return h <= 6 ? "6h" : h <= 24 ? "24h" : "7d";
}

const qCache = new Map<string, { at: number; v: SiteAcceptance[] }>();

/** Lookup by brand label (prefix match from 3 chars, exact below). Reads only, cached 60 s. */
export async function lookupAcceptance(env: Env, q: { label: string; site: string | null }, active: string[], now = Date.now(), ttlMs = 60_000): Promise<SiteAcceptance[]> {
  const key = `${q.label}|${q.site ?? ""}|${[...new Set(active)].sort().join(",")}`;
  const hit = qCache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.v;
  const since = utcDay(now - (ACCEPT_DAYS - 1) * 86_400_000);
  const prefix = q.site === null && q.label.length >= 3;
  const stmt = prefix
    ? env.TEMP_DB.prepare(
        "SELECT site, domain, sum(inboxes) AS inboxes, sum(mails) AS mails, sum(rejected) AS rejected, max(last_at) AS last_at FROM acceptance WHERE label >= ?1 AND label < ?2 AND day >= ?3 GROUP BY site, domain LIMIT 60",
      ).bind(q.label, `${q.label}\u{10FFFF}`, since)
    : env.TEMP_DB.prepare(
        "SELECT site, domain, sum(inboxes) AS inboxes, sum(mails) AS mails, sum(rejected) AS rejected, max(last_at) AS last_at FROM acceptance WHERE label = ?1 AND day >= ?2 GROUP BY site, domain LIMIT 60",
      ).bind(q.label, since);
  const rows = (await stmt.all<{ site: string; domain: string; inboxes: number; mails: number; rejected: number; last_at: number }>()).results;
  const live = new Set(active);
  const bySite = new Map<string, SiteAcceptance>();
  for (const r of rows) {
    if (q.site && r.site !== q.site) continue;
    if (!live.has(r.domain)) continue; // retired / blocked pool domains are never shown
    let s = bySite.get(r.site);
    if (!s) bySite.set(r.site, (s = { site: r.site, domains: [], recommend: null }));
    s.domains.push({ domain: r.domain, inboxes: r.inboxes, mails: r.mails, rejected: r.rejected, recency: recency(r.last_at, now) });
  }
  const score = (d: SiteAcceptance["domains"][number]) => d.inboxes + (d.mails > 0 ? 1 : 0) - 2 * d.rejected + (d.recency === "6h" ? 2 : d.recency === "24h" ? 1 : 0);
  const out = [...bySite.values()]
    .map((s) => {
      s.domains.sort((a, b) => score(b) - score(a));
      const best = s.domains[0];
      s.recommend = best && best.mails > 0 && score(best) > 0 ? best.domain : null;
      return s;
    })
    .sort((a, b) => b.domains.reduce((n, d) => n + d.inboxes, 0) - a.domains.reduce((n, d) => n + d.inboxes, 0))
    .slice(0, 5);
  if (qCache.size > 300) qCache.clear();
  qCache.set(key, { at: now, v: out });
  return out;
}

export function clearAcceptanceCache(): void {
  qCache.clear();
}
