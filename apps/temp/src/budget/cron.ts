import type { Env } from "../env";
import { nextUtcMidnight, utcDay } from "../config";
import type { Mode } from "../inbox/protocol";
import { type Usage, computeMode, projectRatio, ratioOf } from "./mode";

interface Snapshot {
  at: number;
  u: Usage;
}

/**
 * Optional cross-check against Cloudflare's GraphQL Analytics (read-only token on the temp
 * account). GraphQL can lag or be empty for the current day, so the cron always takes
 * max(metered, GraphQL) (DESIGN.md §11). Two subrequests at most.
 */
export async function graphqlUsage(env: Env, now = Date.now()): Promise<Partial<Usage> | null> {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) return null;
  const day = utcDay(now);
  const query = `query($a: String!, $d: Date!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) {
    w: workersInvocationsAdaptive(limit: 100, filter: {date: $d}) { sum { requests } }
    o: durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: {date: $d}) { sum { requests } }
    p: durableObjectsPeriodicGroups(limit: 100, filter: {datetimeMinute_geq: $s, datetimeMinute_lt: $e}) { sum { rowsWritten rowsRead activeTime } }
  } } }`;
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        query,
        variables: { a: env.CF_ACCOUNT_ID, d: day, s: `${day}T00:00:00Z`, e: new Date(nextUtcMidnight(now)).toISOString() },
      }),
    });
    if (!r.ok) return null;
    type Sum = { sum: Record<string, number> }[];
    const j = (await r.json()) as { data?: { viewer?: { accounts?: { w: Sum; o: Sum; p: Sum }[] } } };
    const acc = j.data?.viewer?.accounts?.[0];
    if (!acc) return null;
    const add = (rows: Sum, k: string) => rows.reduce((s, x) => s + (x.sum[k] ?? 0), 0);
    return {
      workerReq: add(acc.w, "requests"),
      doReq: add(acc.o, "requests"),
      rowsWritten: add(acc.p, "rowsWritten"),
      rowsRead: add(acc.p, "rowsRead"),
      // activeTime is µs; Free DO duration is GB-s at 128 MB
      gbs: (add(acc.p, "activeTime") / 1e6) * 0.125,
    };
  } catch {
    return null;
  }
}

export async function runCron(env: Env, now = Date.now()): Promise<{ mode: Mode; ratio: number; projected: number; usage: Usage }> {
  const day = utcDay(now);
  const db = env.TEMP_DB;
  const row = await db
    .prepare("SELECT worker_req, do_req, rows_written, inboxes, mails FROM budget_day WHERE day = ?")
    .bind(day)
    .first<{ worker_req: number | null; do_req: number | null; rows_written: number | null; inboxes: number | null; mails: number | null }>();
  const inboxes = row?.inboxes ?? 0;
  const mails = row?.mails ?? 0;
  const metered: Usage = {
    // +288 cron invocations/day and alarms (1 DO request per inbox) are not metered inline
    workerReq: (row?.worker_req ?? 0) + Math.ceil((now - Date.parse(`${day}T00:00:00Z`)) / 300_000),
    doReq: (row?.do_req ?? 0) + inboxes,
    rowsWritten: row?.rows_written ?? 0,
    rowsRead: 0,
    gbs: 0,
    // every inbox row + its alarm + every message row will be deleted by a purge alarm
    pendingPurge: inboxes * 2 + mails,
  };
  const gq = await graphqlUsage(env, now);
  const usage: Usage = {
    workerReq: Math.max(metered.workerReq, gq?.workerReq ?? 0),
    doReq: Math.max(metered.doReq, gq?.doReq ?? 0),
    rowsWritten: Math.max(metered.rowsWritten, gq?.rowsWritten ?? 0),
    rowsRead: Math.max(metered.rowsRead, gq?.rowsRead ?? 0),
    gbs: Math.max(metered.gbs, gq?.gbs ?? 0),
    pendingPurge: metered.pendingPurge,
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
  await db.batch(writes);
  return { mode, ratio: ratioOf(usage), projected, usage };
}
