import type { Mode } from "../inbox/protocol";

/** Free-plan daily quotas (DESIGN.md §1). */
export const QUOTA = {
  workerReq: 100_000,
  doReq: 100_000,
  rowsWritten: 100_000,
  rowsRead: 5_000_000,
  gbs: 13_000,
  /** D1 has its own 100k rows written/day; tracked for the control plane, not for modes */
  d1Written: 100_000,
} as const;

export interface Usage {
  workerReq: number;
  doReq: number;
  rowsWritten: number;
  rowsRead: number;
  gbs: number;
  /** rows the purge alarms of today's data will write (DESIGN.md §7.6), reserved up front */
  pendingPurge: number;
  /** D1 rows written today (control plane; informational, gates the waitlist) */
  d1Written?: number;
}

/**
 * Share of the tightest Free quota. DO rows include the purge reserve (REVIEW.md H2): if the
 * account runs out of rows written, SQLite DOs cannot even start, so expiry alarms could not
 * delete anything until 00:00 UTC. Purges must therefore be budgeted before they happen.
 */
export function ratioOf(u: Usage): number {
  return Math.max(
    u.workerReq / QUOTA.workerReq,
    u.doReq / QUOTA.doReq,
    (u.rowsWritten + u.pendingPurge) / QUOTA.rowsWritten,
    u.rowsRead / QUOTA.rowsRead,
    u.gbs / QUOTA.gbs,
  );
}

/**
 * Linear projection to 00:00 UTC from the rate between two snapshots (≈ last 30 min).
 * Returns the projected end-of-day ratio.
 */
export function projectRatio(now: Usage, prev: Usage | null, nowMs: number, prevMs: number | null, msToMidnight: number): number {
  const r = ratioOf(now);
  if (!prev || prevMs === null || nowMs <= prevMs) return r;
  const dr = ratioOf(now) - ratioOf(prev);
  if (dr <= 0) return r;
  return r + (dr / (nowMs - prevMs)) * msToMidnight;
}

/**
 * Threshold table (DESIGN.md §11):
 *   BLACK  rows_written + pending_purge ≥ 95k, or worker ≥ 95%
 *   RED    ratio ≥ 80% that is not BLACK (rows ratio includes the purge reserve)
 *   AMBER  ratio 60–80%, or projection ≥ 100%
 *   GREEN  otherwise
 */
export function computeMode(u: Usage, projected: number): Mode {
  if (u.rowsWritten + u.pendingPurge >= 95_000 || u.workerReq / QUOTA.workerReq >= 0.95) return "BLACK";
  const r = ratioOf(u);
  if (r >= 0.8) return "RED";
  if (r >= 0.6 || projected >= 1) return "AMBER";
  return "GREEN";
}

export const MODE_RANK: Record<Mode, number> = { GREEN: 0, AMBER: 1, RED: 2, BLACK: 3 };

export function worse(a: Mode, b: Mode): Mode {
  return MODE_RANK[a] >= MODE_RANK[b] ? a : b;
}

/** Locale reset labels: 07:00 Vietnam / 09:00 Japan / 00:00 UTC. */
export const RESET_LABEL = { vi: "07:00 (giờ Việt Nam)", ja: "09:00（日本時間）", en: "00:00 UTC" } as const;
