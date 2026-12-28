import type { Env } from "../env";
import { nextUtcMidnight, utcDay } from "../config";
import { meter } from "../state";
import type { Mode } from "../inbox/protocol";
import { type Usage, computeMode, projectRatio, ratioOf } from "./mode";

interface Snapshot {
  at: number;
  u: Usage;
}

/**
 * Optional cross-check against Cloudflare's GraphQL Analytics (read-only token on the temp
 * account). GraphQL can lag or be empty for the current day, so the cron always takes
 * max(metered, GraphQL) (DESIGN.md §11). One subrequest.
 *
 * Field names verified against the published schema (REVIEW.md §B, 2026-12-28):
 *   workersInvocationsAdaptive.sum.requests                 (filter: date)
 *   durableObjectsInvocationsAdaptiveGroups.sum.requests    (filter: date)
 *   durableObjectsPeriodicGroups.sum.{rowsRead,rowsWritten,duration}  duration is GB-s
 *     already weighted by the DO memory limit, so it maps 1:1 to the 13,000 GB-s quota
 *   d1AnalyticsAdaptiveGroups.sum.rowsWritten               (filter: date)
 */
export const GRAPHQL_QUERY = `query($a: String!, $d: Date!) { viewer { accounts(filter: {accountTag: $a}) {
    w: workersInvocationsAdaptive(limit: 1000, filter: {date: $d}) { sum { requests } }
    o: durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: {date: $d}) { sum { requests } }
    p: durableObjectsPeriodicGroups(limit: 1000, filter: {date: $d}) { sum { rowsWritten rowsRead duration } }
    q: d1AnalyticsAdaptiveGroups(limit: 1000, filter: {date: $d}) { sum { rowsWritten } }
  } } }`;

export async function graphqlUsage(env: Env, now = Date.now()): Promise<Partial<Usage> | null> {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) return null;
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: GRAPHQL_QUERY, variables: { a: env.CF_ACCOUNT_ID, d: utcDay(now) } }),
    });
    if (!r.ok) return null;
    type Sum = { sum: Record<string, number> }[];
    const j = (await r.json()) as { data?: { viewer?: { accounts?: { w?: Sum; o?: Sum; p?: Sum; q?: Sum }[] } }; errors?: unknown[] };
    if (j.errors?.length) console.warn("graphql_usage_errors", JSON.stringify(j.errors).slice(0, 300));
    const acc = j.data?.viewer?.accounts?.[0];
    if (!acc) return null;
    const add = (rows: Sum | undefined, k: string) => (rows ?? []).reduce((s, x) => s + (Number(x.sum?.[k]) || 0), 0);
    return {
      workerReq: add(acc.w, "requests"),
      doReq: add(acc.o, "requests"),
      rowsWritten: add(acc.p, "rowsWritten"),
      rowsRead: add(acc.p, "rowsRead"),
      gbs: add(acc.p, "duration"),
      d1Written: add(acc.q, "rowsWritten"),
    };
  } catch {
    return null;
  }
}

export async function runCron(env: Env, now = Date.now()): Promise<{ mode: Mode; ratio: number; projected: number; usage: Usage }> {
  const day = utcDay(now);
  const db = env.TEMP_DB;
  const row = await db
    .prepare("SELECT worker_req, do_req, rows_written, inboxes, mails, purge_reserve, d1_writes FROM budget_day WHERE day = ?")
    .bind(day)
    .first<{ worker_req: number | null; do_req: number | null; rows_written: number | null; inboxes: number | null; mails: number | null; purge_reserve: number | null; d1_writes: number | null }>();
  const inboxes = row?.inboxes ?? 0;
  const metered: Usage = {
    // +288 cron invocations/day and alarms (1 DO request per inbox) are not metered inline
    workerReq: (row?.worker_req ?? 0) + Math.ceil((now - Date.parse(`${day}T00:00:00Z`)) / 300_000),
    doReq: (row?.do_req ?? 0) + inboxes,
    rowsWritten: row?.rows_written ?? 0,
    rowsRead: 0,
    gbs: 0,
    // reserved by init()/deliver() for the purge alarms (REVIEW.md H2)
    pendingPurge: row?.purge_reserve ?? 0,
    d1Written: row?.d1_writes ?? 0,
  };
  const gq = await graphqlUsage(env, now);
  const usage: Usage = {
    workerReq: Math.max(metered.workerReq, gq?.workerReq ?? 0),
    doReq: Math.max(metered.doReq, gq?.doReq ?? 0),
    rowsWritten: Math.max(metered.rowsWritten, gq?.rowsWritten ?? 0),
    rowsRead: Math.max(metered.rowsRead, gq?.rowsRead ?? 0),
    gbs: Math.max(metered.gbs, gq?.gbs ?? 0),
    // GraphQL rowsWritten already contains purges that ran; adding the full reserve on top
    // double-counts those, which errs on the safe side.
    pendingPurge: metered.pendingPurge,
    d1Written: Math.max(metered.d1Written ?? 0, gq?.d1Written ?? 0),
  };

  const settings = await db.prepare("SELECT k, v FROM settings WHERE k IN ('mode','budget_snapshot')").all<{ k: string; v: string }>();
  const m = new Map(settings.results.map((r) => [r.k, r.v]));
  let prev: Snapshot | null = null;
  try {
    prev = m.get("budget_snapshot") ? (JSON.parse(m.get("budget_snapshot")!) as Snapshot) : null;
    if (prev && utcDay(prev.at) !== day) prev = null;
  } catch {
    prev = null;
  }
  const projected = projectRatio(usage, prev?.u ?? null, now, prev?.at ?? null, nextUtcMidnight(now) - now);
  const mode = computeMode(usage, projected);
  const iso = new Date(now).toISOString();
  const writes: D1PreparedStatement[] = [];
  if (m.get("mode") !== mode) {
    writes.push(db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('mode', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at").bind(mode, iso));
    writes.push(db.prepare("UPDATE budget_day SET mode = ? WHERE day = ?").bind(mode, day));
  }
  if (!prev || now - prev.at >= 30 * 60_000) {
    writes.push(
      db
        .prepare("INSERT INTO settings (k, v, updated_at) VALUES ('budget_snapshot', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at")
        .bind(JSON.stringify({ at: now, u: usage } satisfies Snapshot), iso),
    );
  }
  // Retention, in small batches (DESIGN.md §7.5)
  const d30 = new Date(now - 30 * 86_400_000).toISOString();
  const d90 = new Date(now - 90 * 86_400_000).toISOString();
  writes.push(db.prepare("DELETE FROM waitlist WHERE rowid IN (SELECT rowid FROM waitlist WHERE confirmed_at IS NULL AND created_at < ? LIMIT 50)").bind(d30));
  writes.push(db.prepare("DELETE FROM reports WHERE rowid IN (SELECT rowid FROM reports WHERE created_at < ? LIMIT 50)").bind(d90));
  writes.push(db.prepare("DELETE FROM bans WHERE rowid IN (SELECT rowid FROM bans WHERE until < ? LIMIT 50)").bind(iso));
  // Acceptance Map keeps 8 UTC days (T2); WITHOUT ROWID, so batch by primary key.
  writes.push(
    db
      .prepare("DELETE FROM acceptance WHERE (label, site, domain, day) IN (SELECT label, site, domain, day FROM acceptance WHERE day < ? LIMIT 200)")
      .bind(utcDay(now - 8 * 86_400_000)),
  );
  const res = await db.batch(writes);
  // meter what D1 says it wrote (deletes bill as writes), at least one per statement
  meter({ d1Writes: res.reduce((n, r) => n + Math.max(1, Number(r.meta?.rows_written) || 0), 0) });
  await redrivePurges(env, now);
  return { mode, ratio: ratioOf(usage), projected, usage };
}

/**
 * Re-drive purges whose alarm failed (REVIEW.md M6). Few rows in normal operation (zero);
 * at most 20 per run so the cron stays far below 50 subrequests.
 */
export async function redrivePurges(env: Env, now = Date.now()): Promise<{ purged: number; failed: number }> {
  let purged = 0;
  let failed = 0;
  let rows: { address: string; tries: number }[] = [];
  try {
    rows = (await env.TEMP_DB.prepare("SELECT address, tries FROM purge_retry WHERE due_at <= ? ORDER BY due_at LIMIT 20").bind(now).all<{ address: string; tries: number }>()).results;
  } catch {
    return { purged, failed };
  }
  for (const r of rows) {
    try {
      meter({ doReq: 1 });
      await env.TEMP_INBOX.get(env.TEMP_INBOX.idFromName(r.address)).forcePurge();
      await env.TEMP_DB.prepare("DELETE FROM purge_retry WHERE address = ?").bind(r.address).run();
      purged++;
    } catch {
      failed++;
      try {
        await env.TEMP_DB.prepare("UPDATE purge_retry SET tries = tries + 1, due_at = ? WHERE address = ?").bind(now + 15 * 60_000, r.address).run();
      } catch {
        /* next run */
      }
    }
  }
  if (rows.length) meter({ d1Writes: rows.length });
  return { purged, failed };
}
