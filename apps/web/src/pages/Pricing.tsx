import { SAAS_PLAN_CATALOG, type PlanEntitlements } from "@mailvault/shared";
import { Link } from "../lib/router";
import { t } from "../lib/i18n";
import { PublicFooter, PublicNav } from "../components/PublicNav";

const PLAN_ORDER: Array<"FREE" | "PRO" | "TEAM" | "AGENCY"> = ["FREE", "PRO", "TEAM", "AGENCY"];

function formatVnd(amount: number): string {
  return `${amount.toLocaleString("vi-VN")}₫`;
}

export function Pricing({ authenticated = false }: { authenticated?: boolean }) {
  const plans: PlanEntitlements[] = PLAN_ORDER.map((k) => SAAS_PLAN_CATALOG[k]);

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
              <article
                key={p.tier}
                className={`pricing-card${isPopular ? " is-popular" : ""}`}
              >
                <div className="pricing-head">
                  {isPopular ? (
                    <span className="pill accent">{t("cloud.recommendedBadge")}</span>
                  ) : null}
                  <h2>{p.name}</h2>
                </div>

                <div className="pricing-price">
                  {p.priceUsdMonthly === 0 ? (
                    <>
                      <strong style={{ fontSize: 22 }}>{t("cloud.freePrice")}</strong>
                      <div className="faint" style={{ width: "100%", fontSize: 13 }} aria-hidden="true">
                        &nbsp;
                      </div>
                    </>
                  ) : (
                    <>
                      <strong>${p.priceUsdMonthly}</strong>
                      <span className="faint">{t("cloud.perMonth")}</span>
                      <div className="faint" style={{ width: "100%", fontSize: 13 }}>
                        {formatVnd(p.priceVndMonthly)}
                        {t("cloud.perMonth")}
                      </div>
                    </>
                  )}
                </div>

                <ul className="pricing-features">
                  <li>✓ {t("cloud.featureSeats", { n: p.seatsLimit })}</li>
                  <li>✓ {t("cloud.featureDomains", { n: p.domainsLimit })}</li>
                  <li>✓ {t("cloud.featureSends", { n: p.sendsPerDayLimit })}</li>
                  <li className={p.byocFleetAutoUpdate ? "" : "faint"}>
                    {p.byocFleetAutoUpdate ? "✓" : "—"} {t("cloud.featureFleet")}
                  </li>
                  <li className={p.sharedInbox ? "" : "faint"}>
                    {p.sharedInbox ? "✓" : "—"} {t("cloud.featureShared")}
                  </li>
                  <li>✓ {t("cloud.featureAliases", { n: p.aliasesLimit })}</li>
                  <li>✓ {t("cloud.featureAi", { n: p.aiRequestsPerDay })}</li>
                </ul>

                <div style={{ marginTop: "auto", paddingTop: 8 }}>
                  <Link
                    to={targetUrl}
                    className={`btn block ${isPopular ? "primary" : ""}`}
                    aria-label={p.name}
                  >
                    {p.tier === "FREE" ? t("mkt.planStartFree") : t("mkt.planSelect", { name: p.tier })}
                  </Link>
                </div>
              </article>
            );
          })}
        </div>

        <section className="mkt-faq" aria-label="FAQ">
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

      <PublicFooter />
    </div>
  );
}
