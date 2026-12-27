import type { Mode } from "../inbox/protocol";

/** Free-plan daily quotas (DESIGN.md §1). */
export const QUOTA = {
  workerReq: 100_000,
  doReq: 100_000,
  rowsWritten: 100_000,
  rowsRead: 5_000_000,
  gbs: 13_000,
} as const;

export interface Usage {
  workerReq: number;
  doReq: number;
  rowsWritten: number;
  rowsRead: number;
  gbs: number;
  /** rows the pending purge alarms will still write today (DESIGN.md §7.6) */
  pendingPurge: number;
}

export function ratioOf(u: Usage): number {
  return Math.max(
    u.workerReq / QUOTA.workerReq,
    u.doReq / QUOTA.doReq,
    u.rowsWritten / QUOTA.rowsWritten,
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
 *   RED    ratio 80–92%+ (anything ≥ 80% that is not BLACK)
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
