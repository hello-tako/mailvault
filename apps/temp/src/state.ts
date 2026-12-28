import { type Env, isDev } from "./env";
import { isForbiddenPoolDomain, isReservedDomain, isValidDomain, utcDay } from "./config";
import type { Mode } from "./inbox/protocol";
import { flushAcceptance } from "./acceptance";

/**
 * Per-isolate caches over the D1 control plane. Reads are bounded:
 * mode ≤ 1 read / 30 s, domains and bans ≤ 1 read / 5 min per isolate.
 */
const MODE_TTL = 30_000;
const LIST_TTL = 300_000;

export interface Control {
  mode: Mode;
  killSwitch: "off" | "readonly" | null;
}

let control: { v: Control; at: number } | null = null;
let domains: { v: { active: string[]; receiving: Set<string> }; at: number } | null = null;
let bans: { v: Set<string>; at: number } | null = null;

export function resetCaches(): void {
  control = null;
  domains = null;
  bans = null;
}

export async function getControl(env: Env, now = Date.now()): Promise<Control> {
  if (control && now - control.at < (isDev(env) ? 0 : MODE_TTL)) return control.v;
  try {
    const rows = await env.TEMP_DB.prepare("SELECT k, v FROM settings WHERE k IN ('mode','mode_override','kill_switch')").all<{
      k: string;
      v: string;
    }>();
    const m = new Map(rows.results.map((r) => [r.k, r.v]));
    const pick = (v: string | undefined): Mode | null => (v === "GREEN" || v === "AMBER" || v === "RED" || v === "BLACK" ? v : null);
    const ks = m.get("kill_switch");
    const v: Control = {
      mode: pick(m.get("mode_override")) ?? pick(m.get("mode")) ?? "GREEN",
      killSwitch: ks === "off" || ks === "readonly" ? ks : null,
    };
    control = { v, at: now };
    return v;
  } catch {
    // fail-static: keep the cached mode; with no cache, assume AMBER (DESIGN.md §11)
    return control?.v ?? { mode: "AMBER", killSwitch: null };
  }
}

/** Active pool (create) + receiving set (active + cooldown). Never the owner's domains. */
export async function getDomains(env: Env, now = Date.now()): Promise<{ active: string[]; receiving: Set<string> }> {
  if (domains && now - domains.at < (isDev(env) ? 0 : LIST_TTL)) return domains.v;
  let active: string[] = [];
  const receiving = new Set<string>();
  try {
    const rows = await env.TEMP_DB.prepare(
      "SELECT domain, status, weight FROM domains WHERE pool = 'public' AND status IN ('active','cooldown')",
    ).all<{ domain: string; status: string; weight: number }>();
    for (const r of rows.results) {
      const d = r.domain.toLowerCase();
      if (isForbiddenPoolDomain(d) || !isValidDomain(d) || (!isDev(env) && isReservedDomain(d))) continue;
      receiving.add(d);
      if (r.status === "active") for (let i = 0; i < Math.max(1, Math.round((r.weight ?? 100) / 25)); i++) active.push(d);
    }
  } catch {
    /* fall through to env */
  }
  if (!receiving.size) {
    for (const d of (env.POOL_DOMAINS || "").split(",").map((s) => s.trim().toLowerCase())) {
      if (!d || isForbiddenPoolDomain(d) || !isValidDomain(d) || (!isDev(env) && isReservedDomain(d))) continue;
      receiving.add(d);
      active.push(d);
    }
  }
  active = active.filter((d) => receiving.has(d));
  const v = { active, receiving };
  domains = { v, at: now };
  return v;
}

export function uniqueDomains(active: string[]): string[] {
  return [...new Set(active)];
}

export async function getBans(env: Env, now = Date.now()): Promise<Set<string>> {
  if (bans && now - bans.at < (isDev(env) ? 0 : LIST_TTL)) return bans.v;
  const v = new Set<string>();
  try {
    const rows = await env.TEMP_DB.prepare("SELECT subject FROM bans WHERE until > ?").bind(new Date(now).toISOString()).all<{ subject: string }>();
    for (const r of rows.results) v.add(r.subject.toLowerCase());
  } catch {
    /* fail-open for bans */
  }
  bans = { v, at: now };
  return v;
}

// ---------------------------------------------------------------------------------------
// Budget meter: per-isolate counters flushed as one additive D1 upsert (and one AE point)
// every 60 s or 200 events (DESIGN.md §11; REVIEW.md M3: each flush is itself a D1 row
// write, so N warm isolates cost up to 1,440·N writes/day; the flush counts itself).

export interface Counters {
  workerReq: number;
  doReq: number;
  rowsWritten: number;
  /** rows the eventual purge alarms of today's data will write (REVIEW.md H2) */
  purgeReserve: number;
  inboxes: number;
  mails: number;
  /** D1 row writes made by this isolate (waitlist, reports, the flush itself) */
  d1Writes: number;
  waitlist: number;
}

const ZERO: Counters = { workerReq: 0, doReq: 0, rowsWritten: 0, purgeReserve: 0, inboxes: 0, mails: 0, d1Writes: 0, waitlist: 0 };
let pending: Counters = { ...ZERO };
let events = 0;
let lastFlush = Date.now();
export const FLUSH_MS = 60_000;
export const FLUSH_EVENTS = 200;

export function meter(c: Partial<Counters>): void {
  for (const k of Object.keys(ZERO) as (keyof Counters)[]) pending[k] += c[k] ?? 0;
  events++;
}

/** Unflushed counters of this isolate (tests, and the waitlist soft cap). */
export function pendingCounters(): Readonly<Counters> {
  return pending;
}

export async function maybeFlush(env: Env, force = false, now = Date.now()): Promise<void> {
  if (!force && !isDev(env) && events < FLUSH_EVENTS && now - lastFlush < FLUSH_MS) return;
  if (!events) return;
  const c = pending;
  c.d1Writes += 1; // this upsert
  pending = { ...ZERO };
  events = 0;
  lastFlush = now;
  // Acceptance Map counts ride the same flush; D1 reports the rows they wrote (T2).
  c.d1Writes += await flushAcceptance(env);
  try {
    env.TEMP_EVENTS?.writeDataPoint({
      blobs: ["budget"],
      doubles: [c.workerReq, c.doReq, c.rowsWritten, c.inboxes, c.mails, c.purgeReserve, c.d1Writes, c.waitlist],
      indexes: ["budget"],
    });
  } catch {
    /* AE optional */
  }
  try {
    await env.TEMP_DB.prepare(
      `INSERT INTO budget_day (day, worker_req, do_req, rows_written, rows_read, gbs, inboxes, mails, mode, updated_at, purge_reserve, d1_writes, waitlist)
       VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, ?6, NULL, ?7, ?8, ?9, ?10)
       ON CONFLICT(day) DO UPDATE SET worker_req = coalesce(worker_req,0) + ?2, do_req = coalesce(do_req,0) + ?3,
         rows_written = coalesce(rows_written,0) + ?4, inboxes = coalesce(inboxes,0) + ?5, mails = coalesce(mails,0) + ?6, updated_at = ?7,
         purge_reserve = coalesce(purge_reserve,0) + ?8, d1_writes = coalesce(d1_writes,0) + ?9, waitlist = coalesce(waitlist,0) + ?10`,
    )
      .bind(utcDay(now), c.workerReq, c.doReq, c.rowsWritten, c.inboxes, c.mails, new Date(now).toISOString(), c.purgeReserve, c.d1Writes, c.waitlist)
      .run();
  } catch {
    /* metering is best effort; GraphQL cross-check covers gaps */
  }
}
