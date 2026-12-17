import { Link } from "../lib/router";
import { t } from "../lib/i18n";
import { PublicFooter, PublicNav } from "../components/PublicNav";
import {
  IconCheckCircle,
  IconCloud,
  IconShieldCheck,
  IconSparkles,
} from "../components/Icons";

export function Landing({ authenticated = false }: { authenticated?: boolean }) {
  const startTo = authenticated ? "/onboarding" : "/register";

  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />

      <main>
        {/* Flagship 2-Column Hero with Studio 3D Illustration */}
        <section className="mkt-hero">
          <div className="mkt-container">
            <div className="mkt-hero-grid">
              <div className="mkt-hero-copy">
                <span className="mkt-eyebrow">
                  <span className="mkt-live-dot" aria-hidden="true" />
                  <span>{t("mkt.eyebrow")}</span>
                </span>

                <h1>{t("mkt.heroTitle")}</h1>
                <p>{t("mkt.heroSubtitle")}</p>

                <div className="mkt-hero-cta">
                  <Link to={startTo} className="btn primary">
                    {t("mkt.heroPrimaryCta")} →
                  </Link>
                  <Link to="/pricing" className="btn">
                    {t("mkt.heroSecondaryCta")}
                  </Link>
                </div>

                <div className="mkt-proof-row">
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof1")}</span>
                  </span>
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof2")}</span>
                  </span>
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof3")}</span>
                  </span>
                </div>
              </div>

              <div className="mkt-hero-visual">
                <img
                  src="/images/hero-workspace.webp"
                  alt={t("mkt.heroVisualAlt")}
                  width={1344}
                  height={756}
                  loading="eager"
                  decoding="async"
                  fetchPriority="high"
                />
                <div className="mkt-floating-badge">
                  <span className="mkt-live-dot" aria-hidden="true" />
                  <span>{t("mkt.heroBadge")}</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Trust Metrics Band */}
        <section className="mkt-stats-band" aria-label={t("mkt.highlights")}>
          <div className="mkt-container">
            <div className="mkt-stats-grid">
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat1Val")}</strong>
                <span>{t("mkt.stat1Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat2Val")}</strong>
                <span>{t("mkt.stat2Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat3Val")}</strong>
                <span>{t("mkt.stat3Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat4Val")}</strong>
                <span>{t("mkt.stat4Label")}</span>
              </div>
            </div>
          </div>
        </section>

        {/* 3 Alternating Editorial Showcases with Real Nano Banana 3D Illustrations */}
        <section className="mkt-showcase-section">
          <div className="mkt-container">
            <div className="mkt-showcase-stack">
              {/* Showcase 1: BYOC Data Sovereignty */}
              <div className="mkt-showcase-row">
                <div className="mkt-showcase-media">
                  <img
                    src="/images/byoc-sovereign.webp"
                    alt={t("mkt.show1Title")}
                    width={1152}
                    height={864}
                    loading="lazy"
                    decoding="async"
                  />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill">
                    <IconCloud size={13} />
                    <span>{t("mkt.show1Tag")}</span>
                  </span>
                  <h2>{t("mkt.show1Title")}</h2>
                  <p>{t("mkt.show1Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Showcase 2: Dual-Brain AI Copilot */}
              <div className="mkt-showcase-row is-reversed">
                <div className="mkt-showcase-media">
                  <img
                    src="/images/ai-dual-brain.webp"
                    alt={t("mkt.show2Title")}
                    width={1152}
                    height={864}
                    loading="lazy"
                    decoding="async"
                  />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill">
                    <IconSparkles size={13} />
                    <span>{t("mkt.show2Tag")}</span>
                  </span>
                  <h2>{t("mkt.show2Title")}</h2>
                  <p>{t("mkt.show2Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Showcase 3: Enterprise Security */}
              <div className="mkt-showcase-row">
                <div className="mkt-showcase-media">
                  <img
                    src="/images/enterprise-security.webp"
                    alt={t("mkt.show3Title")}
                    width={1152}
                    height={864}
                    loading="lazy"
                    decoding="async"
                  />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill">
                    <IconShieldCheck size={13} />
                    <span>{t("mkt.show3Tag")}</span>
                  </span>
                  <h2>{t("mkt.show3Title")}</h2>
                  <p>{t("mkt.show3Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3-Step 60-Second Automated Setup */}
        <section className="mkt-section is-tinted">
          <div className="mkt-container">
            <div className="mkt-section-head">
              <h2>{t("mkt.howTitle")}</h2>
              <p>{t("mkt.howSubtitle")}</p>
            </div>
            <div className="mkt-grid-3">
              <div className="mkt-feature-card">
                <div className="mkt-step-num">01</div>
                <h3>{t("mkt.step1Title")}</h3>
                <p className="muted" style={{ margin: 0, fontSize: 14.5, lineHeight: 1.55 }}>
                  {t("mkt.step1Desc")}
                </p>
              </div>
              <div className="mkt-feature-card">
                <div className="mkt-step-num">02</div>
                <h3>{t("mkt.step2Title")}</h3>
                <p className="muted" style={{ margin: 0, fontSize: 14.5, lineHeight: 1.55 }}>
                  {t("mkt.step2Desc")}
                </p>
              </div>
              <div className="mkt-feature-card">
                <div className="mkt-step-num">03</div>
                <h3>{t("mkt.step3Title")}</h3>
                <p className="muted" style={{ margin: 0, fontSize: 14.5, lineHeight: 1.55 }}>
                  {t("mkt.step3Desc")}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* High-Contrast Dark Flagship Bottom CTA Banner */}
        <section className="mkt-cta-band">
          <div className="mkt-container">
            <div className="mkt-cta-card">
              <h2>{t("mkt.bottomCtaTitle")}</h2>
              <p>{t("mkt.bottomCtaDesc")}</p>
              <div className="mkt-hero-cta centered">
                <Link to={startTo} className="btn btn-cta-light">
                  {t("mkt.heroPrimaryCta")} →
                </Link>
                <Link to="/pricing" className="btn btn-cta-glass">
                  {t("mkt.heroSecondaryCta")}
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
