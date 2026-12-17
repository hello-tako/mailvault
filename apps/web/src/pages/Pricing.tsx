import { SAAS_PLAN_CATALOG, SAAS_PLAN_ORDER } from "@mailvault/shared/constants";
import type { PlanEntitlements } from "@mailvault/shared";
import { api } from "../lib/api";
import { Link } from "../lib/router";
import { t } from "../lib/i18n";
import { useAsync } from "../lib/useAsync";
import { PricingCard } from "../components/PricingCard";
import { PublicFooter, PublicNav } from "../components/PublicNav";

export function Pricing({ authenticated = false }: { authenticated?: boolean }) {
  const plansReq = useAsync(() => api.billingPlans(), []);
  const plans: PlanEntitlements[] =
    plansReq.data?.plans?.length ? plansReq.data.plans : SAAS_PLAN_ORDER.map((k) => SAAS_PLAN_CATALOG[k]);

  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />

      <main className="mkt-container" style={{ paddingTop: 56, paddingBottom: 72 }}>
        <div className="mkt-section-head">
          <h1>{t("mkt.pricingTitle")}</h1>
          <p>{t("mkt.pricingSubtitle")}</p>
        </div>

        <div className="mkt-pricing-grid">
          {plans.map((p) => {
            const isPopular = p.tier === "PRO";
            const targetUrl = authenticated
              ? p.tier === "FREE"
                ? "/console/billing"
                : `/console/billing?plan=${p.tier}`
              : p.tier === "FREE"
                ? "/register"
                : `/register?plan=${p.tier}`;

            return (
              <PricingCard key={p.tier} plan={p} variant="marketing" isPopular={isPopular}>
                <div style={{ marginTop: "auto", paddingTop: 8 }}>
                  <Link
                    to={targetUrl}
                    className={`btn block ${isPopular ? "primary" : ""}`}
                    aria-label={p.name}
                  >
                    {p.tier === "FREE" ? t("mkt.planStartFree") : t("mkt.planSelect", { name: p.tier })}
                  </Link>
                </div>
              </PricingCard>
            );
          })}
        </div>

        <section className="mkt-faq" aria-label={t("mkt.faqLabel")}>
          <h2 style={{ textAlign: "center", marginBottom: 12 }}>{t("mkt.faqTitle")}</h2>
          <details className="fold">
            <summary>{t("mkt.faq1Q")}</summary>
            <div className="fold-body">
              <p className="muted" style={{ margin: 0 }}>{t("mkt.faq1A")}</p>
            </div>
          </details>
          <details className="fold">
            <summary>{t("mkt.faq2Q")}</summary>
            <div className="fold-body">
              <p className="muted" style={{ margin: 0 }}>{t("mkt.faq2A")}</p>
            </div>
          </details>
          <details className="fold">
            <summary>{t("mkt.faq3Q")}</summary>
            <div className="fold-body">
              <p className="muted" style={{ margin: 0 }}>{t("mkt.faq3A")}</p>
            </div>
          </details>
          <details className="fold">
            <summary>{t("mkt.faq4Q")}</summary>
            <div className="fold-body">
              <p className="muted" style={{ margin: 0 }}>{t("mkt.faq4A")}</p>
            </div>
          </details>
        </section>
      </main>

      <PublicFooter authenticated={authenticated} />
    </div>
  );
}
