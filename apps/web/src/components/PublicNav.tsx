import { useEffect, useRef, useState } from "react";
import { Link, useRoute } from "../lib/router";
import { lang, setLang, t } from "../lib/i18n";
import { setTheme, theme } from "../lib/theme";
import {
  IconClose,
  IconGlobe,
  IconMenu,
  IconMoon,
  IconSun,
  VaultMark,
} from "./Icons";

export function PublicNav({ authenticated = false }: { authenticated?: boolean }) {
  const { path } = useRoute();
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const currentLang = lang();
  const currentTheme = theme();
  const nextThemeLabel = currentTheme === "paper" ? t("theme.graphite") : t("theme.paper");

  useEffect(() => {
    setMenuOpen(false);
  }, [path]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      if (!headerRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [menuOpen]);

  return (
    <header className="mkt-nav" ref={headerRef}>
      <div className="mkt-nav-inner">
        <Link to="/" className="mkt-brand" onClick={() => setMenuOpen(false)}>
          <VaultMark size={26} />
          <span>MailVault</span>
          <span className="mkt-brand-badge">BYOC</span>
        </Link>

        <nav className="mkt-links" aria-label={t("mkt.primaryNav")}>
          <Link to="/" className={path === "/" ? "active" : ""}>
            {t("mkt.navProduct")}
          </Link>
          <Link to="/pricing" className={path === "/pricing" ? "active" : ""}>
            {t("mkt.navPricing")}
          </Link>
          <a href="/privacy">{t("mkt.navPrivacy")}</a>
        </nav>

        <div className="mkt-actions">
          <button
            type="button"
            className="ghost small mkt-util-btn btn-hide-sm"
            aria-label={t("set.langLabel")}
            onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
          >
            <IconGlobe size={15} />
            <span>{currentLang === "vi" ? "EN" : "VI"}</span>
          </button>
          <button
            type="button"
            className="ghost small mkt-util-btn btn-hide-sm"
            aria-label={`${t("set.themeLabel")}: ${nextThemeLabel}`}
            onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
          >
            {currentTheme === "paper" ? <IconMoon size={15} /> : <IconSun size={15} />}
            <span>{nextThemeLabel}</span>
          </button>
          {authenticated ? (
            <Link to="/console" className="btn primary small mkt-nav-cta">
              {t("mkt.openConsole")}
            </Link>
          ) : (
            <>
              <Link to="/login" className="btn ghost small btn-hide-sm">
                {t("mkt.signIn")}
              </Link>
              <Link to="/register" className="btn primary small mkt-nav-cta">
                {t("mkt.getStarted")}
              </Link>
            </>
          )}
          <button
            type="button"
            className="icon-btn mkt-mobile-menu-btn"
            aria-label={menuOpen ? t("common.close") : t("nav.menu")}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            {menuOpen ? <IconClose size={20} /> : <IconMenu size={20} />}
          </button>
        </div>
      </div>

      {menuOpen ? (
        <nav className="mkt-mobile-drawer fade-in" aria-label={t("mkt.mobileMenu")}>
          <Link
            to="/"
            className={path === "/" ? "active" : ""}
            onClick={() => setMenuOpen(false)}
          >
            {t("mkt.navProduct")}
          </Link>
          <Link
            to="/pricing"
            className={path === "/pricing" ? "active" : ""}
            onClick={() => setMenuOpen(false)}
          >
            {t("mkt.navPricing")}
          </Link>
          <a href="/privacy" onClick={() => setMenuOpen(false)}>
            {t("mkt.navPrivacy")}
          </a>
          {!authenticated ? (
            <>
              <Link to="/login" onClick={() => setMenuOpen(false)}>
                {t("mkt.signIn")}
              </Link>
              <Link to="/register" className="btn primary small" onClick={() => setMenuOpen(false)}>
                {t("mkt.getStarted")}
              </Link>
            </>
          ) : null}
          <div className="mkt-mobile-drawer-controls">
            <button
              type="button"
              onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
            >
              <IconGlobe size={16} />
              <span>{currentLang === "vi" ? "English (EN)" : "Tiếng Việt (VI)"}</span>
            </button>
            <button
              type="button"
              onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
            >
              {currentTheme === "paper" ? <IconMoon size={16} /> : <IconSun size={16} />}
              <span>{nextThemeLabel}</span>
            </button>
          </div>
        </nav>
      ) : null}
    </header>
  );
}

export function PublicFooter({ authenticated = false }: { authenticated?: boolean }) {
  return (
    <footer className="mkt-footer">
      <div className="mkt-footer-inner">
        <div className="mkt-footer-brand">
          <VaultMark size={20} />
          <b>MailVault</b>
          <span className="pill accent">{t("mkt.byocLabel")}</span>
        </div>
        <div className="mkt-footer-links">
          <Link to="/pricing">{t("mkt.navPricing")}</Link>
          {authenticated ? (
            <Link to="/console">{t("mkt.openConsole")}</Link>
          ) : (
            <>
              <Link to="/login">{t("mkt.signIn")}</Link>
              <Link to="/register">{t("mkt.getStarted")}</Link>
            </>
          )}
          <a href="/privacy">{t("mkt.navPrivacy")}</a>
          <a href="/terms">{t("mkt.navTerms")}</a>
          <a href="mailto:support@mailvault.dev">support@mailvault.dev</a>
        </div>
      </div>
    </footer>
  );
}
