import { t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import { IconCloud, IconInbox, IconSliders, IconSparkles } from "../Icons";

/** Phone navigation: a floating ink-bordered tab bar, lemon pill on the current tab. */
export function MobileTabBar({
  inMailSurface,
  isOnboarding,
  isSettings,
  consoleActive,
  isControlPlaneOnly,
  byocReady,
}: {
  inMailSurface: boolean;
  isOnboarding: boolean;
  isSettings: boolean;
  consoleActive: boolean;
  isControlPlaneOnly: boolean;
  byocReady: boolean;
}) {
  return (
    <nav className="mobile-bottom-nav" aria-label={t("nav.mobileNav")}>
      <Link to="/inbox" className={`mobile-bottom-link${inMailSurface ? " active" : ""}`}>
        <IconInbox size={20} />
        <span>{t("nav.mailShort")}</span>
      </Link>
      {isControlPlaneOnly && !byocReady ? (
        <Link to="/onboarding" className={`mobile-bottom-link${isOnboarding ? " active" : ""}`}>
          <IconSparkles size={20} />
          <span>{t("nav.setupShort")}</span>
        </Link>
      ) : null}
      <Link
        to={isControlPlaneOnly ? "/console/byoc" : "/console"}
        className={`mobile-bottom-link${consoleActive ? " active" : ""}`}
      >
        <IconCloud size={20} />
        <span>{t("nav.consoleShort")}</span>
      </Link>
      <Link to="/settings" className={`mobile-bottom-link${isSettings ? " active" : ""}`}>
        <IconSliders size={20} />
        <span>{t("nav.settings")}</span>
      </Link>
    </nav>
  );
}
