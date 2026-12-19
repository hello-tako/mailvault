import { SAAS_PLAN_CATALOG, type PlanEntitlements, type SaasPlanTier } from "@mailvault/shared";
import type { Actor } from "../auth";
import { isDataPlaneOwner } from "../auth";
import type { Env } from "../env";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/util";
import { checkOperation } from "./guards";

export type DailyUsageMetric = "sends" | "ai_requests" | "test_emails";

export interface EffectiveEntitlements {
  workspaceId: string;
  mode: "BYOC" | "SELF_HOSTED";
  storedPlan: SaasPlanTier;
  effectivePlan: SaasPlanTier;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
  provider: "manual" | "dodo" | "sepay" | "stripe" | "polar";
  currentPeriodEnd: string | null;
  planVersion: string | null;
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

export const PAST_DUE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

// ?1 is the workspace. Recheck at write time, including plan changes mid-request.
export function currentLimit(
  key: "seatsLimit" | "domainsLimit" | "sendsPerDayLimit" | "aiRequestsPerDay",
) {
  const tiers = Object.values(SAAS_PLAN_CATALOG)
    .map((p) => `WHEN '${p.tier}' THEN ${p[key]}`)
    .join(" ");
  return `COALESCE((
    SELECT COALESCE(json_extract(r.limits_json, '$.${key}'), CASE s.plan ${tiers} END)
    FROM workspace_subscriptions s LEFT JOIN plan_revisions r ON r.version = s.plan_version AND r.plan = s.plan
    WHERE s.workspace_id = ?1 AND (
      (s.status IN ('ACTIVE','TRIALING') AND (s.current_period_end IS NULL OR julianday(s.current_period_end) > julianday('now')))
      OR (s.status = 'PAST_DUE' AND CASE WHEN s.grace_until IS NULL THEN julianday(s.current_period_end) + 3
        ELSE julianday(s.grace_until) END > julianday('now'))
    )), ${SAAS_PLAN_CATALOG.FREE[key]})`;
}

export function utcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function requiredPlanFor(check: (e: PlanEntitlements) => boolean): SaasPlanTier {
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
  const subRow = await env.DB.prepare(
    `SELECT w.mode, COALESCE(s.plan,'FREE') AS plan, COALESCE(s.provider,'manual') AS provider,
            COALESCE(s.status,'ACTIVE') AS status, s.external_customer_id, s.external_subscription_id,
            s.current_period_end, s.plan_version, s.cancel_at_period_end, s.grace_until, r.limits_json
       FROM workspaces w
       LEFT JOIN workspace_subscriptions s ON s.workspace_id = w.id
       LEFT JOIN plan_revisions r ON r.version = s.plan_version AND r.plan = s.plan
      WHERE w.id = ?1`,
  )
    .bind(workspaceId)
    .first<{
      mode: "BYOC" | "SELF_HOSTED";
      plan: SaasPlanTier;
      provider: "manual" | "dodo" | "sepay" | "stripe" | "polar";
      status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
      external_customer_id: string | null;
      external_subscription_id: string | null;
      plan_version: string | null;
      limits_json: string | null;
      current_period_end: string | null;
      cancel_at_period_end: number | null;
      grace_until: string | null;
    }>();

  const mode = subRow?.mode ?? "BYOC";
  const storedPlan: SaasPlanTier = subRow?.plan ?? "FREE";
  const status = subRow?.status ?? "ACTIVE";
  const provider = subRow?.provider ?? "manual";
  const currentPeriodEnd = subRow?.current_period_end ?? null;
  const cancelAtPeriodEnd = Boolean(subRow?.cancel_at_period_end);
  const graceUntil = subRow?.grace_until ?? null;

  const isSelfHostedExempt = Boolean(
    mode === "SELF_HOSTED" && actor && isDataPlaneOwner(env, actor),
  );

  const effectivePlan = resolveEffectivePlanFromSub(subRow, nowMs);
  const pinned = subRow?.limits_json && effectivePlan === storedPlan && !isSelfHostedExempt;
  const limits = pinned ? JSON.parse(subRow.limits_json!) : {};

  return {
    workspaceId,
    mode,
    storedPlan,
    effectivePlan: isSelfHostedExempt ? "AGENCY" : effectivePlan,
    status,
    provider,
    currentPeriodEnd,
    planVersion: pinned ? subRow.plan_version : null,
    cancelAtPeriodEnd,
    graceUntil,
    externalCustomerId: subRow?.external_customer_id ?? null,
    externalSubscriptionId: subRow?.external_subscription_id ?? null,
    isSelfHostedExempt,
    entitlements: isSelfHostedExempt
      ? SELF_HOSTED_OPERATOR_ENTITLEMENTS
      : { ...SAAS_PLAN_CATALOG[effectivePlan], ...limits },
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

// Older connections stored the name before a zone ID was available.
const configuredZones = `
  SELECT cf_zone_id AS zone_id FROM byoc_domains WHERE workspace_id = ?1
  UNION SELECT COALESCE(c.zone_id, d.cf_zone_id, 'name:' || lower(c.primary_domain))
    FROM byoc_connections c
    LEFT JOIN byoc_domains d ON d.workspace_id = c.workspace_id AND d.name = c.primary_domain COLLATE NOCASE
    WHERE c.workspace_id = ?1 AND (c.zone_id IS NOT NULL OR length(c.primary_domain) > 0)`;

export async function countWorkspaceByocDomains(
  db: D1Database,
  workspaceId: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM (
      ${configuredZones}
      UNION
      SELECT zone_id FROM domain_reservations WHERE workspace_id = ?1 AND expires_at > ?2
    )`,
    )
    .bind(workspaceId, nowIso())
    .first<{ c: number }>();
  return Number(row?.c ?? 0);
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
  const periodEndMs = subRow?.current_period_end
    ? Date.parse(subRow.current_period_end)
    : Number.NaN;
  const graceMs = subRow?.grace_until
    ? Date.parse(subRow.grace_until)
    : Number.isFinite(periodEndMs)
      ? periodEndMs + PAST_DUE_GRACE_MS
      : Number.NaN;
  if (status === "ACTIVE" || status === "TRIALING") {
    return !subRow?.current_period_end || periodEndMs > nowMs ? storedPlan : "FREE";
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
      : ((await db
          .prepare(
            `SELECT json_extract(r.limits_json, '$.aliasesLimit') AS quota
          FROM plan_revisions r JOIN workspace_subscriptions s ON s.plan_version=r.version
          WHERE s.workspace_id=?1 AND r.plan=?2`,
          )
          .bind(workspaceId, effectivePlan)
          .first<number>("quota")) ?? SAAS_PLAN_CATALOG[effectivePlan].aliasesLimit);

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

/** Claim a short-lived domain slot before a multi-step Cloudflare operation. */
export async function reserveWorkspaceDomain(
  env: Env,
  workspaceId: string,
  zoneId: string,
  actor: Actor | null,
  ttlMs = 15 * 60_000,
): Promise<void> {
  await checkOperation(env.DB, workspaceId, "dns");
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  if (eff.isSelfHostedExempt) return;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const row = await env.DB.prepare(
    `
    INSERT INTO domain_reservations(workspace_id, zone_id, expires_at)
    SELECT ?1, ?2, ?3
     WHERE EXISTS (
       SELECT 1 FROM byoc_domains WHERE workspace_id = ?1 AND cf_zone_id = ?2
       UNION ALL SELECT 1 FROM byoc_connections WHERE workspace_id = ?1 AND zone_id = ?2

     ) OR (
       SELECT COUNT(*) FROM (
         ${configuredZones}
         UNION SELECT zone_id FROM domain_reservations WHERE workspace_id = ?1 AND expires_at > ?4 AND zone_id <> ?2
       )
     ) < MIN(?5, ${currentLimit("domainsLimit")})
    ON CONFLICT(workspace_id, zone_id) DO UPDATE SET expires_at = excluded.expires_at
    RETURNING zone_id
  `,
  )
    .bind(workspaceId, zoneId, expiresAt, nowIso(), eff.entitlements.domainsLimit)
    .first<{ zone_id: string }>();
  if (!row) {
    const current = await countWorkspaceByocDomains(env.DB, workspaceId);
    throw planLimitError(
      `Domain limit reached (${current}/${eff.entitlements.domainsLimit}) for your ${eff.effectivePlan} plan.`,
      {
        feature: "domainsLimit",
        currentPlan: eff.effectivePlan,
        requiredPlan: requiredPlanFor((e) => e.domainsLimit > current),
        limit: eff.entitlements.domainsLimit,
        current,
      },
    );
  }
}

export async function releaseWorkspaceDomainReservation(
  db: D1Database,
  workspaceId: string,
  zoneId: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM domain_reservations WHERE workspace_id = ?1 AND zone_id = ?2")
    .bind(workspaceId, zoneId)
    .run();
}

export async function withDailyQuota<T extends object>(
  env: Env,
  workspaceId: string,
  actor: Actor | null,
  metric: DailyUsageMetric,
  action: () => Promise<T>,
): Promise<T> {
  const eff = await getEffectiveWorkspaceEntitlements(env, workspaceId, actor);
  const limit =
    metric === "sends"
      ? eff.entitlements.sendsPerDayLimit
      : metric === "ai_requests"
        ? eff.entitlements.aiRequestsPerDay
        : eff.isSelfHostedExempt
          ? 200
          : 15;
  await checkOperation(env.DB, workspaceId, metric === "ai_requests" ? "ai" : "send");
  const ceiling =
    eff.isSelfHostedExempt || metric === "test_emails"
      ? "?5"
      : `MIN(?5, ${currentLimit(metric === "sends" ? "sendsPerDayLimit" : "aiRequestsPerDay")})`;
  const day = utcDayKey();
  const reserved = await env.DB.prepare(
    `INSERT INTO workspace_usage_daily (workspace_id, day, metric, count, updated_at)
     SELECT ?1, ?2, ?3, 1, ?4 WHERE ${ceiling} > 0
     ON CONFLICT(workspace_id, day, metric) DO UPDATE SET
       count = count + 1, updated_at = excluded.updated_at
     WHERE count < ${ceiling} RETURNING count`,
  )
    .bind(workspaceId, day, metric, nowIso(), limit)
    .first();
  if (!reserved) {
    const current = await getDailyUsage(env.DB, workspaceId, metric, day);
    const reqPlan =
      metric === "sends"
        ? requiredPlanFor((e) => e.sendsPerDayLimit > current)
        : metric === "ai_requests"
          ? requiredPlanFor((e) => e.aiRequestsPerDay > current)
          : "PRO";
    throw planLimitError(
      `Daily ${metric.replace("_", " ")} limit reached (${current}/${limit}) for your ${eff.effectivePlan} plan.`,
      { feature: metric, currentPlan: eff.effectivePlan, requiredPlan: reqPlan, limit, current },
    );
  }

  let release = false;
  try {
    const result = await action();
    release = "sent" in result && result.sent === false;
    return result;
  } catch (err) {
    // ponytail: a lost send acknowledgement holds one slot until UTC reset. Reconcile by send ID once available.
    release = metric !== "sends" || (err instanceof AppError && err.status < 500);
    throw err;
  } finally {
    if (release) {
      await env.DB.prepare(
        `UPDATE workspace_usage_daily SET count = count - 1, updated_at = ?4
         WHERE workspace_id = ?1 AND day = ?2 AND metric = ?3 AND count > 0`,
      )
        .bind(workspaceId, day, metric, nowIso())
        .run();
    }
  }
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
