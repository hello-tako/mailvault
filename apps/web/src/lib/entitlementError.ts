import { ApiClientError } from "./api";

/**
 * Structured representation of a commercial 402 plan-limit or feature-gate error
 * returned by the MailVault SaaS worker (`PLAN_LIMIT_EXCEEDED` / `FEATURE_NOT_IN_PLAN`).
 */
export interface ParsedEntitlementError {
  feature: string;
  currentPlan: string;
  requiredPlan: string;
  limit?: number;
  current?: number;
  message: string;
  upgradeUrl: string;
}

const ENTITLEMENT_CODES = new Set(["PLAN_LIMIT_EXCEEDED", "FEATURE_NOT_IN_PLAN"]);

export function isEntitlementError(err: unknown): err is ApiClientError {
  if (!(err instanceof ApiClientError)) return false;
  return err.status === 402 || ENTITLEMENT_CODES.has(err.code);
}

export function buildUpgradeUrl(requiredPlan: string, feature?: string): string {
  const plan = encodeURIComponent(requiredPlan.trim().toUpperCase() || "PRO");
  const from = feature && feature.trim() ? `&from=${encodeURIComponent(feature.trim())}` : "";
  return `/settings/billing?plan=${plan}${from}`;
}

export function parseEntitlementError(err: unknown): ParsedEntitlementError | null {
  if (!isEntitlementError(err)) return null;
  const details =
    err.details && typeof err.details === "object"
      ? (err.details as Record<string, unknown>)
      : {};

  const feature =
    typeof details.feature === "string" && details.feature.trim()
      ? details.feature.trim()
      : "upgrade";
  const currentPlan =
    typeof details.currentPlan === "string" && details.currentPlan.trim()
      ? details.currentPlan.trim().toUpperCase()
      : "FREE";
  const requiredPlan =
    typeof details.requiredPlan === "string" && details.requiredPlan.trim()
      ? details.requiredPlan.trim().toUpperCase()
      : "PRO";
  const limit =
    typeof details.limit === "number" && Number.isFinite(details.limit)
      ? details.limit
      : undefined;
  const current =
    typeof details.current === "number" && Number.isFinite(details.current)
      ? details.current
      : undefined;

  return {
    feature,
    currentPlan,
    requiredPlan,
    ...(limit !== undefined ? { limit } : {}),
    ...(current !== undefined ? { current } : {}),
    message: err.message,
    upgradeUrl: buildUpgradeUrl(requiredPlan, feature),
  };
}
