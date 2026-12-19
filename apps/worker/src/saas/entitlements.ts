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

export interface WorkspaceUsageSnapshot {
  seats: number;
  domains: number;
  sendsToday: number;
  aiRequestsToday: number;
  aliases: {
    used: number;
    limit: number;
  };
}

export async function incrementWorkspaceAiUsage(
  db: D1Database,
  workspaceId: string,
  amount = 1,
  day = utcDayKey(),
): Promise<number> {
  return incrementDailyUsage(db, workspaceId, "ai_requests", amount, day);
}

export async function cacheWorkspaceByocAliasCount(
  db: D1Database,
  workspaceId: string,
  count: number,
): Promise<void> {
  const safeCount = Math.max(0, Math.floor(count));
  await db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    )
    .bind(`byoc_alias_count:${workspaceId}`, String(safeCount), nowIso())
    .run()
    .catch(() => null);
}

export async function countWorkspaceAliases(
  db: D1Database,
  workspaceId: string,
  mode?: "BYOC" | "SELF_HOSTED",
): Promise<number> {
  let wsMode = mode;
  if (!wsMode) {
    const wsRow = await db
      .prepare(`SELECT mode FROM workspaces WHERE id = ?1 LIMIT 1`)
      .bind(workspaceId)
      .first<{ mode: "BYOC" | "SELF_HOSTED" }>()
      .catch(() => null);
    wsMode = wsRow?.mode ?? "BYOC";
  }

  if (wsMode === "SELF_HOSTED") {
    const hostRow = await db
      .prepare(`SELECT COUNT(*) AS c FROM aliases WHERE status = 'ACTIVE'`)
      .first<{ c: number }>()
      .catch(() => null);
    return Number(hostRow?.c ?? 0);
  }

  const [connRow, cachedRow, domainAliasRes] = await Promise.all([
    db
      .prepare(`SELECT primary_alias FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`)
      .bind(workspaceId)
      .first<{ primary_alias: string | null }>()
      .catch(() => null),
    db
      .prepare(`SELECT value FROM app_settings WHERE key = ?1 LIMIT 1`)
      .bind(`byoc_alias_count:${workspaceId}`)
      .first<{ value: string | null }>()
      .catch(() => null),
    db
      .prepare(
        `SELECT LOWER(TRIM(primary_alias)) AS addr
           FROM byoc_domains
          WHERE workspace_id = ?1 AND primary_alias IS NOT NULL AND TRIM(primary_alias) <> ''`,
      )
      .bind(workspaceId)
      .all<{ addr: string }>()
      .catch(() => ({ results: [] as Array<{ addr: string }> })),
  ]);

  const knownAliases = new Set<string>();
  for (const r of domainAliasRes.results ?? []) {
    if (r.addr) knownAliases.add(r.addr);
  }
  const connAlias = connRow?.primary_alias?.trim().toLowerCase();
  if (connAlias) knownAliases.add(connAlias);

  const cachedParsed = cachedRow?.value != null ? Number.parseInt(cachedRow.value, 10) : Number.NaN;
  if (Number.isFinite(cachedParsed) && cachedParsed >= 0) {
    return Math.max(cachedParsed, knownAliases.size);
  }
  if (!connRow && knownAliases.size === 0) {
    return 0;
  }
  return knownAliases.size;
}

function resolveEffectivePlanFromSub(
  subRow: {
    plan: SaasPlanTier;
    status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
    current_period_end: string | null;
    grace_until: string | null;
  } | null,
  nowMs = Date.now(),
): SaasPlanTier {
  const storedPlan: SaasPlanTier = subRow?.plan ?? "FREE";
  if (storedPlan === "FREE") return "FREE";
  const status = subRow?.status ?? "ACTIVE";
  const periodEndMs = subRow?.current_period_end ? Date.parse(subRow.current_period_end) : Number.NaN;
  const graceMs = subRow?.grace_until
    ? Date.parse(subRow.grace_until)
    : Number.isFinite(periodEndMs)
      ? periodEndMs + PAST_DUE_GRACE_MS
      : Number.NaN;
  if (status === "ACTIVE" || status === "TRIALING") {
    return !Number.isFinite(periodEndMs) || periodEndMs > nowMs ? storedPlan : "FREE";
  }
  if (status === "PAST_DUE") {
    return Number.isFinite(graceMs) && graceMs > nowMs ? storedPlan : "FREE";
  }
  return "FREE";
}

export async function getWorkspaceUsageSnapshot(
  db: D1Database,
  workspaceId: string,
): Promise<WorkspaceUsageSnapshot> {
  const day = utcDayKey();
  const [wsRow, subRow, seats, domains, sendsToday, aiRequestsToday] = await Promise.all([
    db
      .prepare(`SELECT mode, plan FROM workspaces WHERE id = ?1 LIMIT 1`)
      .bind(workspaceId)
      .first<{ mode: "BYOC" | "SELF_HOSTED"; plan: SaasPlanTier }>()
      .catch(() => null),
    db
      .prepare(
        `SELECT plan, status, current_period_end, grace_until
           FROM workspace_subscriptions
          WHERE workspace_id = ?1 LIMIT 1`,
      )
      .bind(workspaceId)
      .first<{
        plan: SaasPlanTier;
        status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
        current_period_end: string | null;
        grace_until: string | null;
      }>()
      .catch(() => null),
    countWorkspaceSeatsAndInvites(db, workspaceId).then((r) => r.total),
    countWorkspaceByocDomains(db, workspaceId),
    getDailyUsage(db, workspaceId, "sends", day),
    getDailyUsage(db, workspaceId, "ai_requests", day),
  ]);
  const mode = wsRow?.mode ?? "BYOC";
  const effectivePlan = resolveEffectivePlanFromSub(subRow);
  const aliasesUsed = await countWorkspaceAliases(db, workspaceId, mode);
  const aliasesLimit =
    mode === "SELF_HOSTED"
      ? SELF_HOSTED_OPERATOR_ENTITLEMENTS.aliasesLimit
      : SAAS_PLAN_CATALOG[effectivePlan].aliasesLimit;

  return {
    seats,
    domains,
    sendsToday,
    aiRequestsToday,
    aliases: {
      used: aliasesUsed,
      limit: aliasesLimit,
    },
  };
}

export async function assertWorkspaceLimit(
  env: Env,
  workspaceId: string,
  actor: Actor | null,
  resource: "domains" | "seats",
  opts: { targetZoneId?: string | null } = {},
): Promise<EffectiveEntitlements> {
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  if (eff.isSelfHostedExempt) return eff;

  if (resource === "domains") {
    if (opts.targetZoneId) {
      const alreadyTracked = await env.DB.prepare(
        `SELECT 1 FROM byoc_domains WHERE workspace_id = ?1 AND cf_zone_id = ?2
         UNION ALL
         SELECT 1 FROM byoc_connections WHERE workspace_id = ?1 AND zone_id = ?2
         LIMIT 1`,
      )
        .bind(workspaceId, opts.targetZoneId)
        .first();
      if (alreadyTracked) return eff;
    }
    const currentDomains = await countWorkspaceByocDomains(env.DB, workspaceId);
    if (currentDomains >= eff.entitlements.domainsLimit) {
      throw planLimitError(
        `Domain limit reached (${currentDomains}/${eff.entitlements.domainsLimit}) for your ${eff.effectivePlan} plan.`,
        {
          feature: "domainsLimit",
          currentPlan: eff.effectivePlan,
          requiredPlan: requiredPlanFor((e) => e.domainsLimit > currentDomains),
          limit: eff.entitlements.domainsLimit,
          current: currentDomains,
        },
      );
    }
    return eff;
  }

  const counts = await countWorkspaceSeatsAndInvites(env.DB, workspaceId);
  if (counts.total >= eff.entitlements.seatsLimit) {
    throw planLimitError(
      `Seat limit reached (${counts.total}/${eff.entitlements.seatsLimit}) for your ${eff.effectivePlan} plan.`,
      {
        feature: "seatsLimit",
        currentPlan: eff.effectivePlan,
        requiredPlan: requiredPlanFor((e) => e.seatsLimit > counts.total),
        limit: eff.entitlements.seatsLimit,
        current: counts.total,
      },
    );
  }
  return eff;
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
