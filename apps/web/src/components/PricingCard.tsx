import type { ReactNode } from "react";
import type { PlanEntitlements } from "@mailvault/shared/constants";
import { formatVnd } from "../lib/format";
import { t } from "../lib/i18n";

export interface PricingCardProps {
  plan: PlanEntitlements;
  /** Compact heading/spacing for the in-console billing grid. */
  variant?: "marketing" | "console";
  isPopular?: boolean;
  isCurrent?: boolean;
  isSelected?: boolean;
  /** Optional custom badge replacing the default current/selected/recommended pill. */
  badge?: ReactNode;
  children?: ReactNode;
}

/** Shared plan card for both the public `/pricing` page and `/console/billing`. */
export function PricingCard({
  plan,
  variant = "marketing",
  isPopular = false,
  isCurrent = false,
  isSelected = false,
  badge,
  children,
}: PricingCardProps) {
  const isConsole = variant === "console";
  const resolvedBadge =
    badge !== undefined
      ? badge
      : isCurrent
        ? <span className="pill ready">{t("cloud.currentPlanBadge")}</span>
        : isSelected
          ? <span className="pill accent">{t("billing.selectedPlanBadge", { plan: plan.tier })}</span>
          : isPopular
            ? <span className="pill accent">{t("cloud.recommendedBadge")}</span>
            : null;

  const className = [
    "pricing-card",
    isCurrent ? "is-current" : "",
    isSelected ? "is-selected" : "",
    isPopular && !isSelected ? "is-popular" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const subFontSize = isConsole ? 12.5 : 13;

  return (
    <article className={className}>
      {isConsole ? (
        <div className="row spread wrap" style={{ gap: 6 }}>
          <h3 style={{ fontSize: 16, margin: 0 }}>{plan.name}</h3>
          {resolvedBadge}
        </div>
      ) : (
        <div className="pricing-head">
          {resolvedBadge}
          <h2>{plan.name}</h2>
        </div>
      )}

      <div className="pricing-price">
        {plan.priceUsdMonthly === 0 ? (
          <>
            <strong style={isConsole ? undefined : { fontSize: 22 }}>{t("cloud.freePrice")}</strong>
            <div className="faint" style={{ width: "100%", fontSize: subFontSize }} aria-hidden="true">
              &nbsp;
            </div>
          </>
        ) : (
          <>
            <strong>${plan.priceUsdMonthly}</strong>
            <span className="faint">{t("cloud.perMonth")}</span>
            <div className="faint" style={{ width: "100%", fontSize: subFontSize }}>
              {formatVnd(plan.priceVndMonthly)}
              {t("cloud.perMonth")}
            </div>
          </>
        )}
      </div>

      <ul className="pricing-features">
        <li>✓ {t("cloud.featureSeats", { n: plan.seatsLimit })}</li>
        <li>✓ {t("cloud.featureDomains", { n: plan.domainsLimit })}</li>
        <li>✓ {t("cloud.featureAliases", { n: plan.aliasesLimit })}</li>
        <li>✓ {t("cloud.featureSends", { n: plan.sendsPerDayLimit })}</li>
        <li>✓ {t("cloud.featureAi", { n: plan.aiRequestsPerDay })}</li>
        <li className={plan.byocFleetAutoUpdate ? "" : "faint"}>
          {plan.byocFleetAutoUpdate ? "✓" : "—"} {t("cloud.featureFleet")}
        </li>
        <li className={plan.sharedInbox ? "" : "faint"}>
          {plan.sharedInbox ? "✓" : "—"} {t("cloud.featureShared")}
        </li>
      </ul>

      {children}
    </article>
  );
}
