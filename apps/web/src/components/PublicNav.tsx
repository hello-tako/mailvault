import { useEffect, useRef, useState } from "react";
import { Link, useRoute } from "../lib/router";
import { lang, setLang, t } from "../lib/i18n";
import { setTheme, theme } from "../lib/theme";
import { IconMenu, IconMoon, IconSun, VaultMark } from "./Icons";

export function PublicNav({ authenticated = false }: { authenticated?: boolean }) {
  const { path } = useRoute();
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const currentLang = lang();
  const currentTheme = theme();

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
          <VaultMark size={28} />
          <span>MailVault</span>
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
            className="ghost small btn-hide-sm"
            onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
          >
            {currentLang === "vi" ? "EN" : "VI"}
          </button>
          <button
            type="button"
            className="icon-btn btn-hide-sm"
            aria-label={t("set.themeLabel")}
            onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
          >
            {currentTheme === "paper" ? <IconMoon size={18} /> : <IconSun size={18} />}
          </button>
          {authenticated ? (
            <Link to="/console" className="btn primary small">
              {t("mkt.openConsole")}
            </Link>
          ) : (
            <>
              <Link to="/login" className="btn ghost small btn-hide-sm">
                {t("mkt.signIn")}
              </Link>
              <Link to="/register" className="btn primary small">
                {t("mkt.getStarted")}
              </Link>
            </>
          )}
          <button
            type="button"
            className="icon-btn mkt-mobile-menu-btn"
            aria-label={t("nav.menu")}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <IconMenu size={21} />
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
            <Link to="/login" onClick={() => setMenuOpen(false)}>
              {t("mkt.signIn")}
            </Link>
          ) : null}
          <div className="mkt-mobile-drawer-controls">
            <button
              type="button"
              onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
            >
              {currentLang === "vi" ? "English (EN)" : "Tiếng Việt (VI)"}
            </button>
            <button
              type="button"
              onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
            >
              {currentTheme === "paper" ? <IconMoon size={17} /> : <IconSun size={17} />}
              <span>{currentTheme === "paper" ? t("theme.graphite") : t("theme.paper")}</span>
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
        <div className="row" style={{ gap: 8 }}>
          <VaultMark size={20} />
          <b>MailVault</b>
          <span className="faint">{t("mkt.byocLabel")}</span>
        </div>
        <div className="row wrap" style={{ gap: 18 }}>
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
          <a href="mailto:support@tung.codes">support@tung.codes</a>
        </div>
      </div>
    </footer>
  );
}
