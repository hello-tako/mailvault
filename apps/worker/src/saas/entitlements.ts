import {
  SAAS_PLAN_CATALOG,
  type PlanEntitlements,
  type SaasPlanTier,
} from "@mailvault/shared";
import type { Actor } from "../auth";
import { isDataPlaneOwner } from "../auth";
import type { Env } from "../env";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/util";

export type DailyUsageMetric = "sends" | "ai_requests" | "test_emails";

export interface EffectiveEntitlements {
  workspaceId: string;
  mode: "BYOC" | "SELF_HOSTED";
  storedPlan: SaasPlanTier;
  effectivePlan: SaasPlanTier;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
  provider: "manual" | "dodo" | "sepay" | "stripe" | "polar";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  externalCustomerId: string | null;
  externalSubscriptionId: string | null;
  isSelfHostedExempt: boolean;
  entitlements: PlanEntitlements;
}

const PLAN_RANK: Record<SaasPlanTier, number> = {
  FREE: 0,
  PRO: 1,
  TEAM: 2,
  AGENCY: 3,
};

export const SELF_HOSTED_OPERATOR_ENTITLEMENTS: PlanEntitlements = {
  tier: "AGENCY",
  name: "Self-Hosted Operator",
  priceUsdMonthly: 0,
  priceVndMonthly: 0,
  seatsLimit: 1000,
  domainsLimit: 1000,
  aliasesLimit: 10000,
  sendsPerDayLimit: 5000,
  aiRequestsPerDay: 5000,
  byocFleetAutoUpdate: true,
  sharedInbox: true,
  doSqliteSharding: false,
};

const PAST_DUE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

export function utcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function requiredPlanFor(
  check: (e: PlanEntitlements) => boolean,
): SaasPlanTier {
  const ordered: SaasPlanTier[] = ["FREE", "PRO", "TEAM", "AGENCY"];
  return ordered.find((tier) => check(SAAS_PLAN_CATALOG[tier])) ?? "AGENCY";
}

export function planLimitError(
  message: string,
  details: {
    feature: string;
    currentPlan: SaasPlanTier;
    requiredPlan: SaasPlanTier;
    limit?: number;
    current?: number;
  },
): AppError {
  return new AppError(402, "PLAN_LIMIT_EXCEEDED", message, details);
}

export function hasPlanAtLeast(plan: SaasPlanTier, minimum: SaasPlanTier): boolean {
  return PLAN_RANK[plan] >= PLAN_RANK[minimum];
}

export async function getEffectiveWorkspaceEntitlements(
  env: Env,
  workspaceId: string,
  actor?: Actor | null,
  nowMs = Date.now(),
): Promise<EffectiveEntitlements> {
  const [wsRow, subRow] = await Promise.all([
    env.DB.prepare(`SELECT mode, plan FROM workspaces WHERE id = ?1 LIMIT 1`)
      .bind(workspaceId)
      .first<{ mode: "BYOC" | "SELF_HOSTED"; plan: SaasPlanTier }>(),
    env.DB.prepare(
      `SELECT plan, provider, status, external_customer_id, external_subscription_id,
              current_period_end, cancel_at_period_end, grace_until
         FROM workspace_subscriptions
        WHERE workspace_id = ?1 LIMIT 1`,
    )
      .bind(workspaceId)
      .first<{
        plan: SaasPlanTier;
        provider: "manual" | "dodo" | "sepay" | "stripe" | "polar";
        status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
        external_customer_id: string | null;
        external_subscription_id: string | null;
        current_period_end: string | null;
        cancel_at_period_end: number | null;
        grace_until: string | null;
      }>(),
  ]);

  const mode = wsRow?.mode ?? "BYOC";
  const storedPlan: SaasPlanTier = subRow?.plan ?? "FREE";
  const status = subRow?.status ?? "ACTIVE";
  const provider = subRow?.provider ?? "manual";
  const currentPeriodEnd = subRow?.current_period_end ?? null;
  const cancelAtPeriodEnd = Boolean(subRow?.cancel_at_period_end);
  const graceUntil = subRow?.grace_until ?? null;

  const isSelfHostedExempt = Boolean(
    mode === "SELF_HOSTED" && actor && isDataPlaneOwner(env, actor),
  );

  let effectivePlan: SaasPlanTier = "FREE";
  if (storedPlan !== "FREE") {
    const periodEndMs = currentPeriodEnd ? Date.parse(currentPeriodEnd) : Number.NaN;
    const graceMs = graceUntil
      ? Date.parse(graceUntil)
      : Number.isFinite(periodEndMs)
        ? periodEndMs + PAST_DUE_GRACE_MS
        : Number.NaN;

    if (status === "ACTIVE" || status === "TRIALING") {
      if (!Number.isFinite(periodEndMs) || periodEndMs > nowMs) {
        effectivePlan = storedPlan;
      }
    } else if (status === "PAST_DUE") {
      if (Number.isFinite(graceMs) && graceMs > nowMs) {
        effectivePlan = storedPlan;
      }
    }
    // CANCELLED -> FREE immediately (scheduled cancellations stay ACTIVE with cancel_at_period_end=1 until expiry).
  }

  return {
    workspaceId,
    mode,
    storedPlan,
    effectivePlan: isSelfHostedExempt ? "AGENCY" : effectivePlan,
    status,
    provider,
    currentPeriodEnd,
    cancelAtPeriodEnd,
    graceUntil,
    externalCustomerId: subRow?.external_customer_id ?? null,
    externalSubscriptionId: subRow?.external_subscription_id ?? null,
    isSelfHostedExempt,
    entitlements: isSelfHostedExempt
      ? SELF_HOSTED_OPERATOR_ENTITLEMENTS
      : SAAS_PLAN_CATALOG[effectivePlan],
  };
}

export async function getDailyUsage(
  db: D1Database,
  workspaceId: string,
  metric: DailyUsageMetric,
  day = utcDayKey(),
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT count FROM workspace_usage_daily
        WHERE workspace_id = ?1 AND day = ?2 AND metric = ?3 LIMIT 1`,
    )
    .bind(workspaceId, day, metric)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

export async function incrementDailyUsage(
  db: D1Database,
  workspaceId: string,
  metric: DailyUsageMetric,
  amount = 1,
  day = utcDayKey(),
): Promise<number> {
  const delta = Math.max(1, Math.floor(amount));
  const row = await db
    .prepare(
      `INSERT INTO workspace_usage_daily (workspace_id, day, metric, count, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(workspace_id, day, metric) DO UPDATE SET
         count = workspace_usage_daily.count + excluded.count,
         updated_at = excluded.updated_at
       RETURNING count`,
    )
    .bind(workspaceId, day, metric, delta, nowIso())
    .first<{ count: number }>();
  return Number(row?.count ?? delta);
}

export async function countWorkspaceSeatsAndInvites(
  db: D1Database,
  workspaceId: string,
): Promise<{ members: number; pendingInvites: number; total: number }> {
  const now = nowIso();
  const [mRow, iRow] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .first<{ c: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM workspace_invitations
          WHERE workspace_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
      )
      .bind(workspaceId, now)
      .first<{ c: number }>(),
  ]);
  const members = Number(mRow?.c ?? 0);
  const pendingInvites = Number(iRow?.c ?? 0);
  return { members, pendingInvites, total: members + pendingInvites };
}

export async function countWorkspaceByocDomains(
  db: D1Database,
  workspaceId: string,
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS c FROM byoc_domains WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .first<{ c: number }>();
  const count = Number(row?.c ?? 0);
  if (count > 0) return count;
  const legacy = await db
    .prepare(`SELECT primary_domain FROM byoc_connections WHERE workspace_id = ?1 AND primary_domain IS NOT NULL LIMIT 1`)
    .bind(workspaceId)
    .first<{ primary_domain: string | null }>();
  return legacy?.primary_domain ? 1 : 0;
}

export async function getWorkspaceUsageSnapshot(
  db: D1Database,
  workspaceId: string,
): Promise<{ seats: number; domains: number; sendsToday: number; aiRequestsToday: number }> {
  const day = utcDayKey();
  const [seats, domains, sendsToday, aiRequestsToday] = await Promise.all([
    countWorkspaceSeatsAndInvites(db, workspaceId).then((r) => r.total),
    countWorkspaceByocDomains(db, workspaceId),
    getDailyUsage(db, workspaceId, "sends", day),
    getDailyUsage(db, workspaceId, "ai_requests", day),
  ]);
  return { seats, domains, sendsToday, aiRequestsToday };
}

export async function assertDailyQuota(
  env: Env,
  workspaceId: string,
  actor: Actor | null,
  metric: DailyUsageMetric,
  amount = 1,
): Promise<EffectiveEntitlements> {
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  const limit =
    metric === "sends"
      ? eff.entitlements.sendsPerDayLimit
      : metric === "ai_requests"
        ? eff.entitlements.aiRequestsPerDay
        : eff.isSelfHostedExempt
          ? 200
          : 15;
  const current = await getDailyUsage(env.DB, workspaceId, metric);
  if (current + amount > limit) {
    const reqPlan =
      metric === "sends"
        ? requiredPlanFor((e) => e.sendsPerDayLimit >= current + amount)
        : metric === "ai_requests"
          ? requiredPlanFor((e) => e.aiRequestsPerDay >= current + amount)
          : "PRO";
    throw planLimitError(
      `Daily ${metric.replace("_", " ")} limit reached (${current}/${limit}) for your ${eff.effectivePlan} plan.`,
      { feature: metric, currentPlan: eff.effectivePlan, requiredPlan: reqPlan, limit, current },
    );
  }
  return eff;
}

export async function assertFeatureEntitlement(
  env: Env,
  workspaceId: string,
  actor: Actor | null,
  feature: "sharedInbox" | "byocFleetAutoUpdate",
): Promise<EffectiveEntitlements> {
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  if (!eff.entitlements[feature]) {
    const reqPlan = requiredPlanFor((e) => e[feature]);
    throw new AppError(
      402,
      "FEATURE_NOT_IN_PLAN",
      `This feature requires the ${reqPlan} plan or higher.`,
      { feature, currentPlan: eff.effectivePlan, requiredPlan: reqPlan },
    );
  }
  return eff;
}
