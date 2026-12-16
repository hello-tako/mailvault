import { useEffect, useMemo, useRef, useState } from "react";
import type { SaasSessionView } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { lang, setLang, t } from "../lib/i18n";
import { Link, navigate, useRoute } from "../lib/router";
import { setTheme, theme } from "../lib/theme";
import {
  IconCheckCircle,
  IconEye,
  IconEyeOff,
  IconGoogle,
  IconMoon,
  IconSun,
  VaultMark,
} from "../components/Icons";

type AuthMode = "login" | "register" | "forgot" | "reset" | "verify";

function modeFromPath(path: string): AuthMode {
  if (path === "/register") return "register";
  if (path === "/forgot-password") return "forgot";
  if (path === "/reset-password") return "reset";
  if (path === "/verify-email") return "verify";
  return "login";
}

function resolveAuthError(raw: string | null): string | null {
  if (!raw) return null;
  const code = raw.trim().toLowerCase();
  if (!code) return null;
  if (code === "access_denied" || code === "oauth_denied" || code === "cancelled") {
    return t("auth.errOauthDenied");
  }
  if (code === "signup_closed" || code === "registration_closed") {
    return t("auth.errSignupClosed");
  }
  if (code === "oauth_failed" || code === "invalid_state" || code === "google_error") {
    return t("auth.errOauthFailed");
  }
  return t("auth.errGeneric", { reason: raw });
}

/**
 * Pure, distraction-free Authentication screen modeled after accounts.google.com and Linear.
 * Strictly zero pricing tables, zero marketing sidebars, zero clutter.
 */
export function AuthPortal({
  session,
  onAuthenticated,
}: {
  session: SaasSessionView | null;
  onAuthenticated: (targetPath?: string) => void;
}) {
  const { path, query } = useRoute();
  const [mode, setMode] = useState<AuthMode>(() => modeFromPath(path));

  useEffect(() => {
    setMode(modeFromPath(path));
  }, [path]);

  const searchParams = useMemo(() => {
    if (typeof window === "undefined") return new URLSearchParams();
    return new URLSearchParams(window.location.search);
  }, [path, query]);

  const token = query.get("token") ?? searchParams.get("token") ?? "";
  const planIntent = query.get("plan") ?? "";
  const oauthError = resolveAuthError(query.get("authError") ?? searchParams.get("authError"));

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [forgotSentTo, setForgotSentTo] = useState<string | null>(null);
  const [resetDone, setResetDone] = useState(false);

  const [verifyState, setVerifyState] = useState<"idle" | "checking" | "ok" | "error">("idle");
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const verifiedTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (mode !== "verify") return;
    if (!token) {
      setVerifyState("error");
      setVerifyError(t("auth.verifyMissingToken"));
      return;
    }
    if (verifiedTokenRef.current === token) return;
    verifiedTokenRef.current = token;
    setVerifyState("checking");
    void api
      .saasVerifyEmail(token)
      .then((res) => {
        if (res.verified) setVerifyState("ok");
        else {
          setVerifyState("error");
          setVerifyError(t("auth.verifyFailed"));
        }
      })
      .catch((err: unknown) => {
        setVerifyState("error");
        setVerifyError(err instanceof ApiClientError ? err.message : t("auth.verifyFailed"));
      });
  }, [mode, token]);

  const googleEnabled = Boolean(session?.googleOAuthEnabled);
  const signupOpen = session ? session.saasRegistrationOpen : true;
  const currentLang = lang();
  const currentTheme = theme();

  function switchMode(next: AuthMode) {
    setMode(next);
    setError(null);
    setForgotSentTo(null);
    setResetDone(false);
    if (next === "login") navigate("/login");
    else if (next === "register") navigate("/register");
    else if (next === "forgot") navigate("/forgot-password");
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.saasLogin({ email: email.trim(), password });
      onAuthenticated(planIntent ? "/console/billing" : undefined);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const cleanEmail = email.trim();
      await api.saasRegister({
        email: cleanEmail,
        password,
        workspaceName: workspaceName.trim() || undefined,
      });
      setRegisteredEmail(cleanEmail);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.saasForgotPassword(email.trim());
      setForgotSentTo(email.trim());
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault();
    if (!token) {
      setError(t("auth.resetMissingToken"));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t("auth.passwordMismatch"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.saasResetPassword(token, newPassword);
      setResetDone(true);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  const titleKey =
    mode === "register"
      ? "auth.headingRegister"
      : mode === "forgot"
        ? "auth.forgotTitle"
        : mode === "reset"
          ? "auth.resetTitle"
          : mode === "verify"
            ? "auth.verifyTitle"
            : "auth.headingLogin";

  return (
    <div className="auth-page">
      <div className="auth-topbar-mini">
        <Link to="/" className="mkt-brand">
          <VaultMark size={24} />
          <span>MailVault</span>
        </Link>
        <div className="row" style={{ gap: 4 }}>
          <button
            type="button"
            className="ghost small"
            onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
          >
            {currentLang === "vi" ? "EN" : "VI"}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("set.themeLabel")}
            onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
          >
            {currentTheme === "paper" ? <IconMoon size={18} /> : <IconSun size={18} />}
          </button>
        </div>
      </div>

      <main className="auth-box fade-in">
        <div className="auth-head">
          <VaultMark size={38} />
          <h1>{t(titleKey)}</h1>
          {mode === "login" || mode === "register" ? (
            <p>{t(mode === "register" ? "auth.subRegister" : "auth.subLogin")}</p>
          ) : null}
        </div>

        {oauthError ? (
          <div className="banner error" role="alert">
            {oauthError}
          </div>
        ) : null}

        {mode === "verify" ? (
          <div className="stack">
            {verifyState === "checking" || verifyState === "idle" ? (
              <div className="loading">
                <span className="spinner" /> {t("auth.verifyChecking")}
              </div>
            ) : verifyState === "ok" ? (
              <>
                <div className="banner ok">{t("auth.verifySuccess")}</div>
                <button
                  type="button"
                  className="primary block"
                  onClick={() => onAuthenticated("/onboarding")}
                >
                  {t("auth.continueToSetup")}
                </button>
              </>
            ) : (
              <>
                <div className="banner error">{verifyError ?? t("auth.verifyFailed")}</div>
                <button
                  type="button"
                  className="primary block"
                  onClick={() => switchMode("login")}
                >
                  {t("auth.backToLogin")}
                </button>
              </>
            )}
          </div>
        ) : mode === "reset" ? (
          resetDone ? (
            <div className="stack">
              <div className="banner ok">{t("auth.resetSuccess")}</div>
              <button type="button" className="primary block" onClick={() => switchMode("login")}>
                {t("auth.backToLogin")}
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void handleReset(e)} className="stack">
              <div className="field">
                <label htmlFor="auth-new-pw">{t("auth.newPassword")}</label>
                <input
                  id="auth-new-pw"
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="••••••••"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-confirm-pw">{t("auth.confirmPassword")}</label>
                <input
                  id="auth-confirm-pw"
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="••••••••"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
              {error ? <div className="banner error">{error}</div> : null}
              <button type="submit" className="primary block" disabled={busy || newPassword.length < 8}>
                {busy ? t("common.working") : t("auth.resetSubmit")}
              </button>
            </form>
          )
        ) : registeredEmail ? (
          <div className="stack">
            <div className="banner ok">
              <span className="row" style={{ gap: 8 }}>
                <IconCheckCircle size={18} />
                <span>{t("auth.registerSuccessBody", { email: registeredEmail })}</span>
              </span>
            </div>
            <button
              type="button"
              className="primary block"
              onClick={() => onAuthenticated(planIntent ? "/console/billing" : "/onboarding")}
            >
              {t("auth.continueToSetup")}
            </button>
          </div>
        ) : mode === "forgot" ? (
          forgotSentTo ? (
            <div className="stack">
              <div className="banner ok">{t("auth.forgotSent", { email: forgotSentTo })}</div>
              <button type="button" className="primary block" onClick={() => switchMode("login")}>
                {t("auth.backToLogin")}
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void handleForgot(e)} className="stack">
              <div className="field">
                <label htmlFor="auth-forgot-email">{t("saas.email")}</label>
                <input
                  id="auth-forgot-email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              {error ? <div className="banner error">{error}</div> : null}
              <button type="submit" className="primary block" disabled={busy || !email.trim()}>
                {busy ? t("common.working") : t("auth.forgotSubmit")}
              </button>
              <button type="button" className="ghost small" onClick={() => switchMode("login")}>
                {t("auth.backToLogin")}
              </button>
            </form>
          )
        ) : (
          <div className="stack" style={{ gap: 14 }}>
            {googleEnabled ? (
              <>
                <a href="/api/saas/auth/google/start" className="btn auth-google-btn block">
                  <IconGoogle size={18} />
                  <span>{t("auth.continueGoogle")}</span>
                </a>
                <div className="auth-divider" role="separator">
                  <span>{t("auth.orEmail")}</span>
                </div>
              </>
            ) : null}

            {mode === "register" && !signupOpen ? (
              <div className="banner">{t("saas.signupClosed")}</div>
            ) : mode === "login" ? (
              <form onSubmit={(e) => void handleLogin(e)} className="stack">
                <div className="field">
                  <label htmlFor="auth-login-email">{t("saas.email")}</label>
                  <input
                    id="auth-login-email"
                    type="email"
                    required
                    autoComplete="email"
                    enterKeyHint="next"
                    placeholder="you@company.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="field">
                  <div className="row spread">
                    <label htmlFor="auth-login-pw">{t("saas.password")}</label>
                    <button
                      type="button"
                      className="ghost small"
                      style={{ minHeight: 30, padding: "0 6px", fontSize: 13 }}
                      onClick={() => switchMode("forgot")}
                    >
                      {t("auth.forgotLink")}
                    </button>
                  </div>
                  <div className="pw-wrap">
                    <input
                      id="auth-login-pw"
                      type={showPassword ? "text" : "password"}
                      required
                      autoComplete="current-password"
                      enterKeyHint="go"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="pw-toggle"
                      aria-label={showPassword ? t("auth.hidePassword") : t("auth.showPassword")}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                    </button>
                  </div>
                </div>
                {error ? <div className="banner error" role="alert">{error}</div> : null}
                <button
                  type="submit"
                  className="primary block auth-submit-btn"
                  disabled={busy}
                >
                  {busy ? t("common.working") : t("saas.submitLogin")}
                </button>
              </form>
            ) : (
              <form onSubmit={(e) => void handleRegister(e)} className="stack">
                <div className="field">
                  <label htmlFor="auth-reg-email">{t("saas.email")}</label>
                  <input
                    id="auth-reg-email"
                    type="email"
                    required
                    autoComplete="email"
                    enterKeyHint="next"
                    placeholder="you@company.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="auth-reg-pw">{t("saas.password")}</label>
                  <div className="pw-wrap">
                    <input
                      id="auth-reg-pw"
                      type={showPassword ? "text" : "password"}
                      required
                      minLength={8}
                      autoComplete="new-password"
                      enterKeyHint="next"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="pw-toggle"
                      aria-label={showPassword ? t("auth.hidePassword") : t("auth.showPassword")}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="auth-reg-ws">{t("saas.workspaceName")}</label>
                  <input
                    id="auth-reg-ws"
                    type="text"
                    enterKeyHint="go"
                    placeholder="Acme Mail"
                    value={workspaceName}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                  />
                </div>
                {error ? <div className="banner error" role="alert">{error}</div> : null}
                <button
                  type="submit"
                  className="primary block auth-submit-btn"
                  disabled={busy}
                >
                  {busy ? t("common.working") : t("saas.submitRegister")}
                </button>
              </form>
            )}

            {signupOpen ? (
              <div style={{ textAlign: "center", fontSize: 13.5, color: "var(--muted)" }}>
                {mode === "login" ? (
                  <>
                    {t("auth.noAccount")}{" "}
                    <Link to="/register">
                      <b>{t("saas.tabRegister")}</b>
                    </Link>
                  </>
                ) : (
                  <>
                    {t("auth.haveAccount")}{" "}
                    <Link to="/login">
                      <b>{t("saas.tabLogin")}</b>
                    </Link>
                  </>
                )}
              </div>
            ) : null}
          </div>
        )}
      </main>

      <div className="auth-footer-links">
        <a href="/privacy">{t("mkt.navPrivacy")}</a>
        <a href="/terms">{t("mkt.navTerms")}</a>
      </div>
    </div>
  );
}
