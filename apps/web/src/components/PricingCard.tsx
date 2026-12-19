import type { ReactNode } from "react";
import type { PlanEntitlements } from "@mailvault/shared/constants";
import { formatVnd } from "../lib/format";
import { lang, t } from "../lib/i18n";
import { IconCheck } from "./Icons";

export interface PricingCardProps {
  plan: PlanEntitlements;
  /** Compact heading/spacing for the in-console billing grid. */
  variant?: "marketing" | "console";
  /** Display currency emphasis; secondary currency is always shown beneath. */
  currency?: "USD" | "VND";
  /** Short positioning subtitle rendered on the public pricing grid. */
  tagline?: string;
  isPopular?: boolean;
  isCurrent?: boolean;
  isSelected?: boolean;
  /** Optional custom badge replacing the default current/selected/recommended pill. */
  badge?: ReactNode;
  children?: ReactNode;
}

function FeatureRow({ included, label }: { included: boolean; label: string }) {
  return (
    <li className={included ? "pricing-feat-item" : "pricing-feat-item is-muted"}>
      {included ? (
        <span className="pricing-feat-icon is-ok" aria-hidden="true">
          <IconCheck size={13} />
        </span>
      ) : (
        <span className="pricing-feat-icon is-off" aria-hidden="true">
          <span className="pricing-feat-dash" />
        </span>
      )}
      <span>{label}</span>
    </li>
  );
}

/** Shared plan card for both the public `/pricing` page and `/console/billing`. */
export function PricingCard({
  plan,
  variant = "marketing",
  currency = "USD",
  tagline,
  isPopular = false,
  isCurrent = false,
  isSelected = false,
  badge,
  children,
}: PricingCardProps) {
  const isConsole = variant === "console";
  const isVi = lang() === "vi";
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
    isConsole ? "is-console" : "",
    isCurrent ? "is-current" : "",
    isSelected ? "is-selected" : "",
    isPopular && !isSelected ? "is-popular" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const freeSubLabel = isConsole
    ? "\u00A0"
    : isVi
      ? "Chạy trực tiếp trên Cloudflare Free"
      : "Runs directly on Cloudflare Free";

  return (
    <article className={className}>
      {isConsole ? (
        <div className="row spread wrap" style={{ gap: 6 }}>
          <h3 style={{ fontSize: 16, margin: 0 }}>{plan.name}</h3>
          {resolvedBadge}
        </div>
      ) : (
        <div className="pricing-head">
          <div className="pricing-head-top">
            <span className="pricing-tier-code">{plan.tier}</span>
            {resolvedBadge}
          </div>
          <h2>{plan.name}</h2>
          {tagline ? <p className="pricing-tagline">{tagline}</p> : null}
        </div>
      )}

      <div className="pricing-price">
        {plan.priceUsdMonthly === 0 ? (
          <>
            <div className="pricing-price-main">
              <strong className="pricing-amount pricing-amount--free">{t("cloud.freePrice")}</strong>
            </div>
            <div className="pricing-price-sub" aria-hidden={isConsole || undefined}>
              {freeSubLabel}
            </div>
          </>
        ) : currency === "VND" ? (
          <>
            <div className="pricing-price-main">
              <strong className="pricing-amount pricing-amount--vnd">
                {formatVnd(plan.priceVndMonthly)}
              </strong>
              <span className="pricing-period">{t("cloud.perMonth")}</span>
            </div>
            <div className="pricing-price-sub">
              ${plan.priceUsdMonthly}
              {t("cloud.perMonth")}
            </div>
          </>
        ) : (
          <>
            <div className="pricing-price-main">
              <strong className="pricing-amount">${plan.priceUsdMonthly}</strong>
              <span className="pricing-period">{t("cloud.perMonth")}</span>
            </div>
            <div className="pricing-price-sub">
              {formatVnd(plan.priceVndMonthly)}
              {t("cloud.perMonth")}
            </div>
          </>
        )}
      </div>

      <ul className="pricing-features">
        <FeatureRow included label={t("cloud.featureSeats", { n: plan.seatsLimit })} />
        <FeatureRow included label={t("cloud.featureDomains", { n: plan.domainsLimit })} />
        <FeatureRow included label={t("cloud.featureAliases", { n: plan.aliasesLimit })} />
        <FeatureRow included label={t("cloud.featureSends", { n: plan.sendsPerDayLimit })} />
        <FeatureRow included label={t("cloud.featureAi", { n: plan.aiRequestsPerDay })} />
        <FeatureRow included={plan.byocFleetAutoUpdate} label={t("cloud.featureFleet")} />
        <FeatureRow included={plan.sharedInbox} label={t("cloud.featureShared")} />
      </ul>

      {children}
    </article>
  );
}
