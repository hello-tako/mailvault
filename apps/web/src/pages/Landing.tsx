import { SAAS_PLAN_CATALOG, type SaasPlanTier } from "@mailvault/shared/constants";
import { lang, t } from "../lib/i18n";
import { formatVnd } from "../lib/format";
import { Link } from "../lib/router";
import { PublicFooter, PublicNav } from "../components/PublicNav";
import { TempMailSection } from "../components/temp/TempMailCard";

/**
 * Landing v2 ("Letter"): one calm column. Hero with one headline and one primary action,
 * the tempmail card as a small quiet try-it, six one-line feature rows, a pricing strip,
 * footer. Paper/ink with a single lemon accent and 1px hairlines; styles in landing.css.
 */

const FEATURES = [
  { title: "lp.f1Title", desc: "lp.f1Desc" },
  { title: "lp.f2Title", desc: "lp.f2Desc" },
  { title: "lp.f3Title", desc: "lp.f3Desc" },
  { title: "lp.f4Title", desc: "lp.f4Desc" },
  { title: "lp.f5Title", desc: "lp.f5Desc", to: "/gmail-exit" },
  { title: "lp.f6Title", desc: "lp.f6Desc" },
] as const;

const PLANS: Array<{ tier: SaasPlanTier; name: string; note: string }> = [
  { tier: "FREE", name: "lp.planFree", note: "lp.planFreeNote" },
  { tier: "PRO", name: "lp.planPro", note: "lp.planProNote" },
  { tier: "TEAM", name: "lp.planTeam", note: "lp.planTeamNote" },
  { tier: "AGENCY", name: "lp.planAgency", note: "lp.planAgencyNote" },
];

function PlanPrice({ tier }: { tier: SaasPlanTier }) {
  const plan = SAAS_PLAN_CATALOG[tier];
  if (plan.priceUsdMonthly === 0)
    return <b className="lp-price-amt">{lang() === "vi" ? "0₫" : "$0"}</b>;
  const amount = lang() === "vi" ? formatVnd(plan.priceVndMonthly) : `$${plan.priceUsdMonthly}`;
  return (
    <b className="lp-price-amt">
      {amount}
      <small>{t("lp.perMonth")}</small>
    </b>
  );
}

export function Landing({ authenticated = false }: { authenticated?: boolean }) {
  const startTo = authenticated ? "/inbox" : "/register";
  const startLabel = authenticated ? t("lp.openInbox") : t("lp.heroCta");

  return (
    <div className="mkt-shell lp">
      <PublicNav authenticated={authenticated} />

      <main>
        <section className="lp-hero">
          <div className="lp-col">
            <h1 aria-label={`${t("lp.heroTitleA")} ${t("lp.heroTitleB")}`}>
              <span aria-hidden="true">{t("lp.heroTitleA")}</span>{" "}
              <span className="lp-mark" aria-hidden="true">
                {t("lp.heroTitleB")}
              </span>
            </h1>
            <p className="lp-lead">{t("lp.heroLead")}</p>
            <div className="lp-hero-cta">
              <Link to={startTo} className="lp-btn">
                {startLabel}
              </Link>
              {authenticated ? null : <span className="lp-fine">{t("lp.heroFine")}</span>}
            </div>
          </div>
        </section>

        {/* Tempmail: the temp plane's only UI, kept small and quiet under the hero. */}
        <TempMailSection />

        <section className="lp-sec" aria-labelledby="lp-feat-title">
          <div className="lp-col">
            <h2 id="lp-feat-title">{t("lp.featTitle")}</h2>
            <p className="lp-sub">{t("lp.featSub")}</p>
            <ul className="lp-feats">
              {FEATURES.map((f) => (
                <li key={f.title}>
                  {"to" in f ? (
                    <Link to={f.to} className="lp-feat-link">
                      <b>{t(f.title)} →</b>
                    </Link>
                  ) : (
                    <b>{t(f.title)}</b>
                  )}
                  <span>{t(f.desc)}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="lp-sec" aria-labelledby="lp-price-title">
          <div className="lp-col">
            <h2 id="lp-price-title">{t("lp.priceTitle")}</h2>
            <p className="lp-sub">{t("lp.priceSub")}</p>
            <div className="lp-prices">
              {PLANS.map((p) => (
                <div key={p.tier} className="lp-price">
                  <PlanPrice tier={p.tier} />
                  <span className="lp-price-note">
                    <em>{t(p.name)}</em> · {t(p.note)}
                  </span>
                </div>
              ))}
            </div>
            <div className="lp-after">
              <Link to={startTo} className="lp-btn">
                {startLabel}
              </Link>
              <Link to="/pricing" className="lp-text-link">
                {t("lp.priceCompare")}
              </Link>
            </div>
          </div>
        </section>
      </main>

      <PublicFooter authenticated={authenticated} />
    </div>
  );
}
