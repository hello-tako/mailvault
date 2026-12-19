import type { Env } from "../env";
import { maxSendsPerDay } from "../env";
import { sendOpsThresholdAlert } from "../lib/ops-alert";
import { parsePositiveInt, sweepExpiredRateLimits } from "../lib/rate-limit";
import { nowIso } from "../lib/util";
import { countSuppressions } from "./suppressions";

export interface DeliveryMetrics {
  windowHours: number;
  total: number;
  queued: number;
  delivered: number;
  deferred: number;
  bounced: number;
  complained: number;
  rejected: number;
  suppressed: number;
  failed: number;
  deliveryRatePct: number | null;
  bounceRatePct: number;
  complaintRatePct: number;
  activeSuppressions: number;
}

export interface BacklogSnapshot {
  queues: Record<"ingest" | "delivery" | "scheduler", { count: number; oldestSeconds: number | null } | null>;
  waitingScheduled: number;
  overdueScheduled: number;
  pendingDeletions: number;
  failedDeletions: number;
  stuckInboundStaging: number;
  stuckOutboundStaging: number;
  unknownOutbound: number;
}

export type GuardrailStatus = "ok" | "warn" | "critical";

export interface BudgetMetric {
  used: number;
  limit: number;
  unit: string;
  pct: number;
  status: GuardrailStatus;
}

export interface StorageAndCostSnapshot {
  status: GuardrailStatus;
  warnPct: number;
  critPct: number;
  estimatedMonthlyBaseUsd: number;
  estimatedR2OverageUsd: number;
  dailySends: BudgetMetric;
  r2StorageGb: BudgetMetric;
  d1TotalRows: BudgetMetric;
  rowCounts: {
    messages: number;
    attachments: number;
    users: number;
    userSessions: number;
    aliases: number;
    domains: number;
  };
}

export function evaluateBudgetStatus(
  pct: number,
  warnPct = 75,
  critPct = 90,
): GuardrailStatus {
  if (pct >= critPct) return "critical";
  if (pct >= warnPct) return "warn";
  return "ok";
}

function roundPct(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 1000) / 10;
}

function worstStatus(...statuses: GuardrailStatus[]): GuardrailStatus {
  if (statuses.includes("critical")) return "critical";
  if (statuses.includes("warn")) return "warn";
  return "ok";
}

function firstNumber(batchResult: D1Result<unknown> | undefined, field: string): number {
  const row = batchResult?.results?.[0] as Record<string, unknown> | undefined;
  return Number(row?.[field] ?? 0);
}

export async function getDeliveryMetrics(
  db: D1Database,
  windowHours = 24,
): Promise<DeliveryMetrics> {
  const safeHours = Math.min(Math.max(Math.floor(windowHours), 1), 24 * 90);
  const since = new Date(Date.now() - safeHours * 3_600_000).toISOString();
  const [{ results }, activeSuppressions] = await Promise.all([
    db
      .prepare(
        `SELECT status, COUNT(*) AS c
           FROM message_recipients
          WHERE updated_at >= ?1
          GROUP BY status`,
      )
      .bind(since)
      .all<{ status: string; c: number }>(),
    countSuppressions(db).catch(() => 0),
  ]);

  const counts = new Map<string, number>();
  for (const r of results ?? []) counts.set(r.status.toUpperCase(), Number(r.c ?? 0));

  const queued = counts.get("QUEUED") ?? 0;
  const delivered = counts.get("DELIVERED") ?? 0;
  const deferred = counts.get("DEFERRED") ?? 0;
  const bounced = counts.get("BOUNCED") ?? 0;
  const complained = counts.get("COMPLAINED") ?? 0;
  const rejected = counts.get("REJECTED") ?? 0;
  const suppressed = counts.get("SUPPRESSED") ?? 0;
  const failed = counts.get("FAILED") ?? 0;
  const total = queued + delivered + deferred + bounced + complained + rejected + suppressed + failed;
  const settled = delivered + bounced + complained + rejected + failed;

  return {
    windowHours: safeHours,
    total,
    queued,
    delivered,
    deferred,
    bounced,
    complained,
    rejected,
    suppressed,
    failed,
    deliveryRatePct: settled > 0 ? roundPct(delivered + complained, settled) : null,
    bounceRatePct: roundPct(bounced, settled),
    complaintRatePct: roundPct(complained, settled),
    activeSuppressions,
  };
}

async function queueBacklog(queue?: Pick<Queue, "metrics">) {
  if (!queue?.metrics) return null;
  try {
    const { backlogCount, oldestMessageTimestamp } = await queue.metrics();
    return { count: backlogCount, oldestSeconds: oldestMessageTimestamp
      ? Math.max(0, Math.floor((Date.now() - oldestMessageTimestamp.getTime()) / 1000)) : null };
  } catch {
    return null;
  }
}

export async function getBacklogSnapshot(env: Env): Promise<BacklogSnapshot> {
  const db = env.DB;
  const [ingest, delivery, scheduler] = await Promise.all([
    queueBacklog(env.MAIL_INGEST_QUEUE), queueBacklog(env.DELIVERY_METRICS), queueBacklog(env.SCHEDULER_Q),
  ]);
  const now = nowIso();
  const overdueCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const staleStagingCutoff = new Date(Date.now() - 60 * 60_000).toISOString();

  const res = await db.batch([
    db.prepare(`SELECT COUNT(*) AS c FROM scheduled_sends WHERE state = 'WAITING'`),
    db.prepare(`SELECT COUNT(*) AS c FROM scheduled_sends WHERE state = 'WAITING' AND send_at <= ?1`).bind(overdueCutoff),
    db.prepare(`SELECT COUNT(*) AS c FROM deletion_jobs WHERE state IN ('PENDING', 'PROCESSING')`),
    db.prepare(`SELECT COUNT(*) AS c FROM deletion_jobs WHERE state = 'FAILED'`),
    db.prepare(`SELECT COUNT(*) AS c FROM inbound_staging WHERE state IN ('WRITING', 'STAGED') AND updated_at <= ?1`).bind(staleStagingCutoff),
    db.prepare(`SELECT COUNT(*) AS c FROM outbound_staging WHERE lease_expires_at IS NOT NULL AND lease_expires_at <= ?1`).bind(now),
    db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE direction = 'OUT' AND send_status = 'UNKNOWN'`),
  ]);

  return {
    queues: { ingest, delivery, scheduler },
    waitingScheduled: firstNumber(res[0], "c"),
    overdueScheduled: firstNumber(res[1], "c"),
    pendingDeletions: firstNumber(res[2], "c"),
    failedDeletions: firstNumber(res[3], "c"),
    stuckInboundStaging: firstNumber(res[4], "c"),
    stuckOutboundStaging: firstNumber(res[5], "c"),
    unknownOutbound: firstNumber(res[6], "c"),
  };
}

export async function getStorageAndCostSnapshot(
  env: Env,
  db: D1Database,
): Promise<StorageAndCostSnapshot> {
  const warnPct = parsePositiveInt(env.COST_WARN_PCT, 75, 10, 99);
  const critPct = parsePositiveInt(env.COST_CRIT_PCT, 90, Math.min(warnPct + 1, 99), 100);
  const r2BudgetGb = parsePositiveInt(env.R2_BUDGET_GB, 10, 1, 10_000);
  const sendLimit = maxSendsPerDay(env);
  const dayStart = `${nowIso().slice(0, 10)}T00:00:00.000Z`;
  const d1RowBudget = 5_000_000;

  const res = await db.batch([
    db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(raw_size), 0) AS bytes FROM messages`),
    db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS bytes FROM attachments`),
    db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes FROM staged_attachments WHERE claimed_message_id IS NULL`),
    db.prepare(`SELECT COUNT(*) AS c FROM users`),
    db.prepare(`SELECT COUNT(*) AS c FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?1`).bind(nowIso()),
    db.prepare(`SELECT COUNT(*) AS c FROM aliases`),
    db.prepare(`SELECT COUNT(*) AS c FROM domains`),
    db.prepare(`SELECT COUNT(*) AS c FROM outbound_jobs WHERE created_at >= ?1 AND quota_charged = 1`).bind(dayStart),
  ]);

  const messages = firstNumber(res[0], "c");
  const rawBytes = firstNumber(res[0], "bytes");
  const attachments = firstNumber(res[1], "c");
  const attBytes = firstNumber(res[1], "bytes");
  const stagedBytes = firstNumber(res[2], "bytes");
  const users = firstNumber(res[3], "c");
  const userSessions = firstNumber(res[4], "c");
  const aliases = firstNumber(res[5], "c");
  const domains = firstNumber(res[6], "c");
  const sentToday = firstNumber(res[7], "c");

  const r2UsedGb = Math.round(((rawBytes + attBytes + stagedBytes) / 1024 ** 3) * 10_000) / 10_000;
  const r2Pct = roundPct(r2UsedGb, r2BudgetGb);
  const sendsPct = roundPct(sentToday, sendLimit);
  const totalRows = messages + attachments + users + userSessions + aliases + domains;
  const d1Pct = roundPct(totalRows, d1RowBudget);

  const dailySends: BudgetMetric = {
    used: sentToday,
    limit: sendLimit,
    unit: "messages/day",
    pct: sendsPct,
    status: evaluateBudgetStatus(sendsPct, warnPct, critPct),
  };
  const r2StorageGb: BudgetMetric = {
    used: r2UsedGb,
    limit: r2BudgetGb,
    unit: "GiB",
    pct: r2Pct,
    status: evaluateBudgetStatus(r2Pct, warnPct, critPct),
  };
  const d1TotalRows: BudgetMetric = {
    used: totalRows,
    limit: d1RowBudget,
    unit: "rows",
    pct: d1Pct,
    status: evaluateBudgetStatus(d1Pct, warnPct, critPct),
  };

  // Workers Paid base is $5/mo (includes 10 GiB R2; $0.015/GiB-mo beyond included tier).
  const estimatedR2OverageUsd = Math.round(Math.max(0, r2UsedGb - 10) * 0.015 * 100) / 100;

  return {
    status: worstStatus(dailySends.status, r2StorageGb.status, d1TotalRows.status),
    warnPct,
    critPct,
    estimatedMonthlyBaseUsd: 5,
    estimatedR2OverageUsd,
    dailySends,
    r2StorageGb,
    d1TotalRows,
    rowCounts: { messages, attachments, users, userSessions, aliases, domains },
  };
}

const DAY_MS = 86_400_000;

/** Sweep expired sessions, auth tokens, OAuth states, rate-limit buckets, and aged operational rows. */
export async function sweepExpiredAuthArtifacts(
  db: D1Database,
  nowMs = Date.now(),
): Promise<{
  sessions: number;
  authTokens: number;
  oauthStates: number;
  rateLimits: number;
  stepUpGrants: number;
  syncLog: number;
  billingWebhookEvents: number;
  inboundStaging: number;
}> {
  const cutoffIso = new Date(nowMs).toISOString();
  const sevenDaysAgoIso = new Date(nowMs - 7 * DAY_MS).toISOString();
  const thirtyDaysAgoIso = new Date(nowMs - 30 * DAY_MS).toISOString();
  const ninetyDaysAgoIso = new Date(nowMs - 90 * DAY_MS).toISOString();

  const res = await db.batch([
    db
      .prepare(
        `DELETE FROM user_sessions
          WHERE expires_at <= ?1 OR (revoked_at IS NOT NULL AND revoked_at <= ?2)`,
      )
      .bind(cutoffIso, sevenDaysAgoIso),
    db
      .prepare(
        `DELETE FROM auth_tokens
          WHERE expires_at <= ?1 OR (used_at IS NOT NULL AND used_at <= ?2)`,
      )
      .bind(cutoffIso, sevenDaysAgoIso),
    db.prepare(`DELETE FROM oauth_states WHERE expires_at <= ?1`).bind(cutoffIso),
  ]);

  const [rateLimits, stepUpGrants, syncLog, billingWebhookEvents, inboundStaging] = await Promise.all([
    sweepExpiredRateLimits(db, nowMs).catch(() => 0),
    db
      .prepare(`DELETE FROM step_up_grants WHERE expires_at <= ?1`)
      .bind(cutoffIso)
      .run()
      .then((r) => Number(r.meta?.changes ?? 0))
      .catch(() => 0),
    db
      .prepare(
        `DELETE FROM sync_log
          WHERE changed_at <= ?1
            AND seq < COALESCE((SELECT MAX(seq) FROM sync_log), 0) - 1000`,
      )
      .bind(thirtyDaysAgoIso)
      .run()
      .then((r) => Number(r.meta?.changes ?? 0))
      .catch(() => 0),
    db
      .prepare(`DELETE FROM billing_webhook_events WHERE received_at <= ?1`)
      .bind(ninetyDaysAgoIso)
      .run()
      .then((r) => Number(r.meta?.changes ?? 0))
      .catch(() => 0),
    db
      .prepare(
        `DELETE FROM inbound_staging
          WHERE updated_at <= ?1
            AND (
              state = 'COMMITTED'
              OR (state = 'TOMBSTONED' AND writes_settled = 1 AND cleanup_confirmed = 1)
            )`,
      )
      .bind(sevenDaysAgoIso)
      .run()
      .then((r) => Number(r.meta?.changes ?? 0))
      .catch(() => 0),
  ]);

  return {
    sessions: Number(res[0]?.meta?.changes ?? 0),
    authTokens: Number(res[1]?.meta?.changes ?? 0),
    oauthStates: Number(res[2]?.meta?.changes ?? 0),
    rateLimits,
    stepUpGrants,
    syncLog,
    billingWebhookEvents,
    inboundStaging,
  };
}

/** Five-minute ticks read only latency-sensitive queues. Hourly ticks reuse the full job snapshot. */
export async function evaluateQueueGuardrail(env: Env, backlog?: BacklogSnapshot): Promise<boolean> {
  const [ingest, delivery] = backlog
    ? [backlog.queues.ingest, backlog.queues.delivery]
    : await Promise.all([queueBacklog(env.MAIL_INGEST_QUEUE), queueBacklog(env.DELIVERY_METRICS)]);
  const stalled = [ingest, delivery].some((q) => q && q.count > 0 && (q.oldestSeconds ?? 0) >= 900);
  // Scheduled messages may be old by design. Only past-due sends count.
  const stuckJobs = backlog && (backlog.stuckInboundStaging || backlog.stuckOutboundStaging ||
    backlog.overdueScheduled >= 5 || backlog.pendingDeletions >= 25 || backlog.failedDeletions >= 3);
  if (!stalled && !stuckJobs) return false;

  const metaRows = [
    { label: "Oldest ingest (s)", value: String(ingest?.oldestSeconds ?? "n/a") },
    { label: "Oldest delivery event (s)", value: String(delivery?.oldestSeconds ?? "n/a") },
  ];
  if (backlog) metaRows.push(
    { label: "Stuck staging jobs", value: String(backlog.stuckInboundStaging + backlog.stuckOutboundStaging) },
    { label: "Overdue scheduled sends", value: String(backlog.overdueScheduled) },
    { label: "Pending deletion jobs", value: String(backlog.pendingDeletions) },
    { label: "Failed deletion jobs", value: String(backlog.failedDeletions) },
    { label: "Unknown outbound sends", value: String(backlog.unknownOutbound) },
  );
  return sendOpsThresholdAlert(env, "queue-backlog", {
    severity: backlog && backlog.failedDeletions >= 3 ? "danger" : "warning",
    subject: "[MailVault] Queue or background job backlog detected",
    summaryLines: ["One or more asynchronous background queues/jobs exceeded normal operational thresholds."],
    metaRows,
  });
}

/** Evaluate backlog, bounce-rate, and cost guardrails during the hourly cron (24h alert cooldown). */
export async function evaluateOpsGuardrails(env: Env): Promise<{
  alertsTriggered: string[];
}> {
  const alertsTriggered: string[] = [];
  const [backlog, delivery24h, cost] = await Promise.all([
    getBacklogSnapshot(env),
    getDeliveryMetrics(env.DB, 24),
    getStorageAndCostSnapshot(env, env.DB),
  ]);

  if (await evaluateQueueGuardrail(env, backlog)) alertsTriggered.push("queue-backlog");

  const settled24h = delivery24h.delivered + delivery24h.bounced + delivery24h.complained + delivery24h.rejected + delivery24h.failed;
  if (settled24h >= 10 && (delivery24h.bounceRatePct >= 5 || delivery24h.complaintRatePct >= 0.5)) {
    const sent = await sendOpsThresholdAlert(env, "bounce-rate", {
      severity: delivery24h.bounceRatePct >= 10 || delivery24h.complaintRatePct >= 1 ? "danger" : "warning",
      subject: "[MailVault] Elevated outbound bounce or complaint rate (24h)",
      summaryLines: ["Sender reputation may degrade if bounces or spam complaints remain elevated."],
      metaRows: [
        { label: "Settled (24h)", value: String(settled24h) },
        { label: "Bounce rate", value: `${delivery24h.bounceRatePct}% (${delivery24h.bounced})` },
        { label: "Complaint rate", value: `${delivery24h.complaintRatePct}% (${delivery24h.complained})` },
        { label: "Active suppressions", value: String(delivery24h.activeSuppressions) },
      ],
    });
    if (sent) alertsTriggered.push("bounce-rate");
  }

  if (cost.status !== "ok") {
    const sent = await sendOpsThresholdAlert(env, "cost-guardrail", {
      severity: cost.status === "critical" ? "danger" : "warning",
      subject: `[MailVault] Cloudflare usage ${cost.status.toUpperCase()} guardrail`,
      summaryLines: ["Estimated usage crossed the configured warning/critical budget threshold."],
      metaRows: [
        { label: "Daily sends", value: `${cost.dailySends.used}/${cost.dailySends.limit} (${cost.dailySends.pct}%)` },
        { label: "R2 storage", value: `${cost.r2StorageGb.used}/${cost.r2StorageGb.limit} GiB (${cost.r2StorageGb.pct}%)` },
        { label: "D1 core rows", value: `${cost.d1TotalRows.used}/${cost.d1TotalRows.limit} (${cost.d1TotalRows.pct}%)` },
        { label: "Est. monthly total", value: `$${(cost.estimatedMonthlyBaseUsd + cost.estimatedR2OverageUsd).toFixed(2)}` },
      ],
    });
    if (sent) alertsTriggered.push("cost-guardrail");
  }

  return { alertsTriggered };
}
