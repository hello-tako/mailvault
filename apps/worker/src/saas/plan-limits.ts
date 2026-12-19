import { PlanRevisionSchema, SAAS_PLAN_CATALOG, type PlanRevisionInput } from "@mailvault/shared";

const fields = PlanRevisionSchema.shape.limits.shape;
type Limits = PlanRevisionInput["limits"];

// Stored revisions only override numeric quotas, never prices, features or plan identity.
export function parsePlanLimits(raw: string | null | undefined, defaults?: Limits): Partial<Limits> {
  const out: Partial<Limits> = {};
  let source: Record<string, unknown>;
  try {
    source = raw ? JSON.parse(raw) : {};
  } catch {
    source = {};
  }
  if (!source || typeof source !== "object") source = {};
  for (const key of Object.keys(fields) as (keyof Limits)[]) {
    if (defaults) out[key] = defaults[key];
    if (source[key] === undefined) continue;
    const parsed = fields[key].safeParse(source[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  return out;
}

// ?1 is the workspace. Recheck at write time, including plan changes mid-request.
export function currentLimit(
  key: "seatsLimit" | "domainsLimit" | "sendsPerDayLimit" | "aiRequestsPerDay",
) {
  const tiers = Object.values(SAAS_PLAN_CATALOG)
    .map((p) => `WHEN '${p.tier}' THEN ${p[key]}`)
    .join(" ");
  const minValue = key === "seatsLimit" || key === "domainsLimit" ? 1 : 0;
  const maxValue = key === "seatsLimit" || key === "domainsLimit" ? 1000 : 5000;
  const revisionValue = `CASE WHEN json_valid(r.limits_json) THEN
      CASE WHEN json_type(r.limits_json, '$.${key}') = 'integer'
        AND json_extract(r.limits_json, '$.${key}') BETWEEN ${minValue} AND ${maxValue}
      THEN json_extract(r.limits_json, '$.${key}') END
    END`;
  return `COALESCE((
    SELECT COALESCE(${revisionValue}, CASE s.plan ${tiers} END)
    FROM workspace_subscriptions s LEFT JOIN plan_revisions r ON r.version = s.plan_version AND r.plan = s.plan
    WHERE s.workspace_id = ?1 AND (
      (s.status IN ('ACTIVE','TRIALING') AND (s.current_period_end IS NULL OR julianday(s.current_period_end) > julianday('now')))
      OR (s.status = 'PAST_DUE' AND CASE WHEN s.grace_until IS NULL THEN julianday(s.current_period_end) + 3
        ELSE julianday(s.grace_until) END > julianday('now'))
    )), ${SAAS_PLAN_CATALOG.FREE[key]})`;
}
