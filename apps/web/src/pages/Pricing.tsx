import { useState } from "react";
import { SAAS_PLAN_CATALOG, SAAS_PLAN_ORDER } from "@mailvault/shared/constants";
import type { PlanEntitlements } from "@mailvault/shared";
import { api } from "../lib/api";
import { formatVnd } from "../lib/format";
import { lang, t } from "../lib/i18n";
import { Link } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import {
  IconCheck,
  IconCheckCircle,
  IconCloud,
  IconCreditCard,
  IconShieldCheck,
} from "../components/Icons";
import { PricingCard } from "../components/PricingCard";
import { PublicFooter, PublicNav } from "../components/PublicNav";

const TIER_TAGLINES: Record<string, { en: string; vi: string }> = {
  FREE: {
    en: "Personal sovereign domain on your Cloudflare Free tier.",
    vi: "Tên miền chủ quyền cá nhân chạy ngay trên Cloudflare Free.",
  },
  PRO: {
    en: "For builders and founders running multiple domains with Fleet auto-updates.",
    vi: "Dành cho nhà phát triển và founder quản lý nhiều tên miền kèm Fleet auto-update.",
  },
  TEAM: {
    en: "Shared Team Inbox, internal notes, and higher sending quotas.",
    vi: "Hộp thư nhóm dùng chung, ghi chú nội bộ và hạn mức gửi thư cao.",
  },
  AGENCY: {
    en: "Multi-client BYOC infrastructure up to 250 custom domains.",
    vi: "Hạ tầng BYOC đa khách hàng mở rộng tới 250 tên miền riêng.",
  },
};

export function Pricing({ authenticated = false }: { authenticated?: boolean }) {
  const isVi = lang() === "vi";
  const [currency, setCurrency] = useState<"USD" | "VND">(() => (lang() === "vi" ? "VND" : "USD"));
  const plansReq = useAsync(() => api.billingPlans(), []);
  const plans: PlanEntitlements[] =
    plansReq.data?.plans?.length ? plansReq.data.plans : SAAS_PLAN_ORDER.map((k) => SAAS_PLAN_CATALOG[k]);

  const startTo = authenticated ? "/onboarding" : "/register";

  const copy = isVi
    ? {
        eyebrow: "Minh bạch và chủ quyền dữ liệu",
        currencyLabel: "Đơn vị hiển thị",
        billingMonthly: "Thanh toán theo tháng, huỷ bất kỳ lúc nào",
        billingMethods: "Hỗ trợ thẻ quốc tế Dodo Payments và SePay VietQR",
        billingZeroMarkup: "Không thu phí lưu trữ trên Cloudflare D1 / R2 của bạn",
        compareTitle: "So sánh chi tiết giới hạn và tính năng",
        compareSubtitle:
          "Mọi gói đều triển khai 100% trên tài khoản Cloudflare của bạn với mã hoá phong bì AES-256-GCM và hộp thư an toàn.",
        colFeature: "Hạng mục",
        rowPrice: "Cước hàng tháng",
        rowSeats: "Thành viên nhóm",
        rowDomains: "Tên miền riêng",
        rowAliases: "Bí danh nhận thư",
        rowSends: "Email gửi đi / ngày",
        rowAi: "Lượt AI Song Não / ngày",
        rowFleet: "Cập nhật Cụm Worker 1 chạm",
        rowShared: "Hộp thư Dùng chung và ghi chú nội bộ",
        rowStorage: "Lưu trữ D1 & R2 trên Cloudflare của bạn",
        included: "Tất cả gói",
        faqSub: "Mọi thắc mắc về hạ tầng Cloudflare BYOC, thanh toán và quyền sở hữu dữ liệu.",
      }
    : {
        eyebrow: "Transparent, sovereign pricing",
        currencyLabel: "Display currency",
        billingMonthly: "Monthly billing, cancel anytime",
        billingMethods: "Card checkout via Dodo Payments and SePay VietQR",
        billingZeroMarkup: "Zero storage markup on your Cloudflare D1 / R2",
        compareTitle: "Compare quotas and capabilities",
        compareSubtitle:
          "Every plan runs 100% inside your own Cloudflare account with AES-256-GCM token protection and sandboxed rendering.",
        colFeature: "Capability",
        rowPrice: "Monthly price",
        rowSeats: "Team seats",
        rowDomains: "Custom domains",
        rowAliases: "Domain aliases",
        rowSends: "Outbound emails / day",
        rowAi: "Dual-Brain AI requests / day",
        rowFleet: "1-click BYOC Fleet auto-updates",
        rowShared: "Shared Team Inbox & internal notes",
        rowStorage: "Your Cloudflare D1 & R2 storage",
        included: "Included",
        faqSub: "Everything you need to know about Cloudflare BYOC ownership, billing, and limits.",
      };

  function formatPlanPrice(plan: PlanEntitlements): string {
    if (plan.priceUsdMonthly === 0) return t("cloud.freePrice");
    return currency === "VND"
      ? `${formatVnd(plan.priceVndMonthly)}${t("cloud.perMonth")}`
      : `$${plan.priceUsdMonthly}${t("cloud.perMonth")}`;
  }

  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />

      <main>
        <section className="mkt-pricing-hero">
          <div className="mkt-container">
            <div className="mkt-section-head mkt-pricing-head">
              <span className="mkt-eyebrow">
                <span>{copy.eyebrow}</span>
              </span>
              <h1>{t("mkt.pricingTitle")}</h1>
              <p>{t("mkt.pricingSubtitle")}</p>
            </div>

            <div className="mkt-pricing-controls">
              <div className="seg" role="group" aria-label={copy.currencyLabel}>
                <button
                  type="button"
                  className={currency === "USD" ? "active" : ""}
                  aria-pressed={currency === "USD"}
                  onClick={() => setCurrency("USD")}
                >
                  USD ($)
                </button>
                <button
                  type="button"
                  className={currency === "VND" ? "active" : ""}
                  aria-pressed={currency === "VND"}
                  onClick={() => setCurrency("VND")}
                >
                  VND (₫)
                </button>
              </div>

              <div className="mkt-billing-clarity">
                <span className="mkt-clarity-item">
                  <IconCreditCard size={15} />
                  <span>{copy.billingMethods}</span>
                </span>
                <span className="mkt-clarity-item">
                  <IconCheckCircle size={15} />
                  <span>{copy.billingMonthly}</span>
                </span>
                <span className="mkt-clarity-item">
                  <IconCloud size={15} />
                  <span>{copy.billingZeroMarkup}</span>
                </span>
              </div>
            </div>

            <div className="mkt-pricing-grid">
              {plans.map((p) => {
                const isPopular = p.tier === "PRO";
                const tagline = TIER_TAGLINES[p.tier]?.[isVi ? "vi" : "en"];
                const targetUrl = authenticated
                  ? p.tier === "FREE"
                    ? "/settings/billing"
                    : `/settings/billing?plan=${p.tier}`
                  : p.tier === "FREE"
                    ? "/register"
                    : `/register?plan=${p.tier}`;

                return (
                  <PricingCard
                    key={p.tier}
                    plan={p}
                    variant="marketing"
                    currency={currency}
                    tagline={tagline}
                    isPopular={isPopular}
                  >
                    <div className="pricing-cta-wrap">
                      <Link
                        to={targetUrl}
                        className={`btn block pricing-cta ${isPopular ? "primary" : ""}`}
                      >
                        {p.tier === "FREE"
                          ? t("mkt.planStartFree")
                          : t("mkt.planSelect", { name: p.tier })}
                      </Link>
                    </div>
                  </PricingCard>
                );
              })}
            </div>
          </div>
        </section>

        <section className="mkt-section">
          <div className="mkt-container">
            <div className="mkt-section-head">
              <h2>{copy.compareTitle}</h2>
              <p>{copy.compareSubtitle}</p>
            </div>

            <div className="table-wrap mkt-compare-wrap" role="region" aria-label={copy.compareTitle} tabIndex={0}>
              <table className="mkt-compare-table">
                <thead>
                  <tr>
                    <th scope="col">{copy.colFeature}</th>
                    {plans.map((p) => (
                      <th
                        key={p.tier}
                        scope="col"
                        className={p.tier === "PRO" ? "mkt-compare-pop" : ""}
                      >
                        {p.tier}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">{copy.rowPrice}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        <strong>{formatPlanPrice(p)}</strong>
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowSeats}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.seatsLimit}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowDomains}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.domainsLimit}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowAliases}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.aliasesLimit.toLocaleString("en-US")}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowSends}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.sendsPerDayLimit.toLocaleString("en-US")}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowAi}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.aiRequestsPerDay.toLocaleString("en-US")}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowFleet}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.byocFleetAutoUpdate ? (
                          <span className="mkt-compare-check" role="img" aria-label={t("status.ready")}>
                            <IconCheck size={15} />
                          </span>
                        ) : (
                          <span className="faint" aria-hidden="true">
                            —
                          </span>
                        )}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowShared}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        {p.sharedInbox ? (
                          <span className="mkt-compare-check" role="img" aria-label={t("status.ready")}>
                            <IconCheck size={15} />
                          </span>
                        ) : (
                          <span className="faint" aria-hidden="true">
                            —
                          </span>
                        )}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <th scope="row">{copy.rowStorage}</th>
                    {plans.map((p) => (
                      <td key={p.tier} className={p.tier === "PRO" ? "mkt-compare-pop" : ""}>
                        <span className="mkt-compare-included">
                          <IconShieldCheck size={14} />
                          <span>{copy.included}</span>
                        </span>
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section className="mkt-section is-tinted" aria-label={t("mkt.faqLabel")}>
          <div className="mkt-container">
            <div className="mkt-section-head">
              <h2>{t("mkt.faqTitle")}</h2>
              <p>{copy.faqSub}</p>
            </div>
            <div className="mkt-faq">
              <details className="fold" open>
                <summary>{t("mkt.faq1Q")}</summary>
                <div className="fold-body">
                  <p className="muted mkt-faq-answer">{t("mkt.faq1A")}</p>
                </div>
              </details>
              <details className="fold">
                <summary>{t("mkt.faq2Q")}</summary>
                <div className="fold-body">
                  <p className="muted mkt-faq-answer">{t("mkt.faq2A")}</p>
                </div>
              </details>
              <details className="fold">
                <summary>{t("mkt.faq3Q")}</summary>
                <div className="fold-body">
                  <p className="muted mkt-faq-answer">{t("mkt.faq3A")}</p>
                </div>
              </details>
              <details className="fold">
                <summary>{t("mkt.faq4Q")}</summary>
                <div className="fold-body">
                  <p className="muted mkt-faq-answer">{t("mkt.faq4A")}</p>
                </div>
              </details>
            </div>
          </div>
        </section>

        <section className="mkt-cta-band">
          <div className="mkt-container">
            <div className="mkt-cta-card">
              <h2>{t("mkt.bottomCtaTitle")}</h2>
              <p>{t("mkt.bottomCtaDesc")}</p>
              <div className="mkt-hero-cta centered">
                <Link to={startTo} className="btn primary lg">
                  {t("mkt.heroPrimaryCta")} →
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <PublicFooter authenticated={authenticated} />
    </div>
  );
}
