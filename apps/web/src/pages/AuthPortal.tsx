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

type AuthMode = "login" | "register" | "forgot" | "reset" | "verify" | "accept-invite";

const PLAN_INTENT_KEY = "mailvault-plan-intent";

function modeFromPath(path: string): AuthMode {
  if (path === "/register") return "register";
  if (path === "/forgot-password") return "forgot";
  if (path === "/reset-password") return "reset";
  if (path === "/verify-email") return "verify";
  if (path === "/accept-invite") return "accept-invite";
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
  if (code === "forbidden") {
    return t("auth.errSignupClosed");
  }
  if (code === "validation_error" || code === "rate_limited") {
    return t("auth.errOauthFailed");
  }
  // Never reflect arbitrary query strings verbatim (prevents content spoofing).
  return t("auth.errOauthFailed");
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
  const storedPlan = useMemo(() => {
    try {
      const v = sessionStorage.getItem(PLAN_INTENT_KEY)?.trim().toUpperCase() ?? "";
      return v === "PRO" || v === "TEAM" || v === "AGENCY" ? v : "";
    } catch {
      return "";
    }
  }, [path]);
  const rawPlan = (query.get("plan") ?? searchParams.get("plan") ?? "").trim().toUpperCase();
  const planIntent =
    rawPlan === "PRO" || rawPlan === "TEAM" || rawPlan === "AGENCY" ? rawPlan : storedPlan;
  const rawNext = (query.get("next") ?? searchParams.get("next") ?? "").trim();
  const nextIntent = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "";
  const oauthError = resolveAuthError(query.get("authError") ?? searchParams.get("authError"));

  useEffect(() => {
    if (rawPlan === "PRO" || rawPlan === "TEAM" || rawPlan === "AGENCY") {
      try {
        sessionStorage.setItem(PLAN_INTENT_KEY, rawPlan);
      } catch {
        /* ignore */
      }
    }
  }, [rawPlan]);

  function consumePlanIntent(): string {
    const p = planIntent;
    try {
      sessionStorage.removeItem(PLAN_INTENT_KEY);
    } catch {
      /* ignore */
    }
    return p;
  }

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [inviteDisplayName, setInviteDisplayName] = useState("");
  const [invitePassword, setInvitePassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [emailSent, setEmailSent] = useState(true);
  const [resendBusy, setResendBusy] = useState(false);
  const [resendFeedback, setResendFeedback] = useState<{
    tone: "ok" | "warn" | "error";
    text: string;
  } | null>(null);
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

  function authQuerySuffix(): string {
    const p = new URLSearchParams();
    if (planIntent) p.set("plan", planIntent);
    if (nextIntent) p.set("next", nextIntent);
    const s = p.toString();
    return s ? `?${s}` : "";
  }

  function switchMode(next: AuthMode) {
    setMode(next);
    setError(null);
    setRegisteredEmail(null);
    setEmailSent(true);
    setResendFeedback(null);
    setForgotSentTo(null);
    setResetDone(false);
    setShowPassword(false);
    setShowConfirmPassword(false);
    const suffix = authQuerySuffix();
    if (next === "login") navigate(`/login${suffix}`);
    else if (next === "register") navigate(`/register${suffix}`);
    else if (next === "forgot") navigate("/forgot-password");
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.saasLogin({ email: email.trim(), password });
      const chosenPlan = consumePlanIntent();
      const dest = chosenPlan
        ? `/console/billing?plan=${chosenPlan}`
        : nextIntent || undefined;
      onAuthenticated(dest);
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
      const res = await api.saasRegister({
        email: cleanEmail,
        password,
        workspaceName: workspaceName.trim() || undefined,
      });
      setEmailSent((res as { verificationEmailSent?: boolean }).verificationEmailSent !== false);
      setResendFeedback(null);
      setRegisteredEmail(cleanEmail);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleResendVerification() {
    if (resendBusy) return;
    setResendBusy(true);
    setResendFeedback(null);
    try {
      const res = await api.saasResendVerification();
      if (res.alreadyVerified) {
        setEmailSent(true);
        setResendFeedback({ tone: "ok", text: t("auth.resendVerifyAlready") });
      } else if (res.cooldown) {
        setResendFeedback({ tone: "warn", text: t("auth.resendVerifyCooldown") });
      } else if (res.sent) {
        setEmailSent(true);
        setResendFeedback({ tone: "ok", text: t("auth.resendVerifySent") });
      } else {
        setResendFeedback({
          tone: "error",
          text: "Could not send the verification email yet. Please try again shortly.",
        });
      }
    } catch (err) {
      setResendFeedback({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setResendBusy(false);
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

  async function handleAcceptInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!token) {
      setError(t("auth.acceptInviteMissingToken"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.acceptWorkspaceInvitation({
        token,
        ...(inviteDisplayName.trim() ? { displayName: inviteDisplayName.trim() } : {}),
        ...(invitePassword ? { password: invitePassword } : {}),
      });
      consumePlanIntent();
      onAuthenticated("/inbox");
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
            : mode === "accept-invite"
              ? "auth.acceptInviteTitle"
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
          ) : mode === "accept-invite" ? (
            <p>{t("auth.acceptInviteSub")}</p>
          ) : null}
          {planIntent && (mode === "login" || mode === "register" || mode === "verify") ? (
            <span className="pill accent" style={{ marginTop: 6 }}>
              {t("auth.selectedPlan", { plan: planIntent })}
            </span>
          ) : null}
        </div>

        {oauthError ? (
          <div className="banner error" role="alert">
            {oauthError}
          </div>
        ) : null}

        {mode === "accept-invite" ? (
          <form onSubmit={(e) => void handleAcceptInvite(e)} className="stack">
            {!token ? (
              <div className="banner error" role="alert">
                {t("auth.acceptInviteMissingToken")}
              </div>
            ) : (
              <>
                <div className="field">
                  <label htmlFor="auth-inv-name">{t("auth.acceptInviteDisplayName")}</label>
                  <input
                    id="auth-inv-name"
                    type="text"
                    autoComplete="name"
                    value={inviteDisplayName}
                    onChange={(e) => setInviteDisplayName(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="auth-inv-pw">{t("auth.acceptInvitePasswordHint")}</label>
                  <div className="pw-wrap">
                    <input
                      id="auth-inv-pw"
                      type={showPassword ? "text" : "password"}
                      minLength={8}
                      autoComplete="new-password"
                      placeholder="••••••••"
                      value={invitePassword}
                      onChange={(e) => setInvitePassword(e.target.value)}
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
                <button type="submit" className="primary block auth-submit-btn" disabled={busy}>
                  {busy ? t("common.working") : t("auth.acceptInviteBtn")}
                </button>
              </>
            )}
            <button type="button" className="ghost small" onClick={() => switchMode("login")}>
              {t("auth.backToLogin")}
            </button>
          </form>
        ) : mode === "verify" ? (
          <div className="stack">
            {verifyState === "checking" || verifyState === "idle" ? (
              <div className="loading">
                <span className="spinner" /> {t("auth.verifyChecking")}
              </div>
            ) : verifyState === "ok" ? (
              <>
                <div className="banner ok">{t("auth.verifySuccess")}</div>
                {session?.authenticated ? (
                  <button
                    type="button"
                    className="primary block"
                    onClick={() => {
                      const chosenPlan = consumePlanIntent();
                      onAuthenticated(
                        chosenPlan ? `/console/billing?plan=${chosenPlan}` : nextIntent || "/onboarding",
                      );
                    }}
                  >
                    {t("auth.continueToSetup")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary block"
                    onClick={() => switchMode("login")}
                  >
                    {t("auth.backToLogin")}
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="banner error" role="alert">{verifyError ?? t("auth.verifyFailed")}</div>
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
                <div className="pw-wrap">
                  <input
                    id="auth-new-pw"
                    type={showPassword ? "text" : "password"}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="••••••••"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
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
                <label htmlFor="auth-confirm-pw">{t("auth.confirmPassword")}</label>
                <div className="pw-wrap">
                  <input
                    id="auth-confirm-pw"
                    type={showConfirmPassword ? "text" : "password"}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="••••••••"
                    value={confirmPassword}
                    aria-invalid={Boolean(confirmPassword && newPassword !== confirmPassword) || undefined}
                    aria-describedby={
                      confirmPassword && newPassword !== confirmPassword
                        ? "auth-confirm-pw-err"
                        : undefined
                    }
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pw-toggle"
                    aria-label={showConfirmPassword ? t("auth.hidePassword") : t("auth.showPassword")}
                    onClick={() => setShowConfirmPassword((v) => !v)}
                  >
                    {showConfirmPassword ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                  </button>
                </div>
                {confirmPassword && newPassword !== confirmPassword ? (
                  <div className="field-problem" id="auth-confirm-pw-err" role="alert">
                    {t("auth.passwordMismatch")}
                  </div>
                ) : null}
              </div>
              {error ? <div className="banner error" role="alert">{error}</div> : null}
              <button
                type="submit"
                className="primary block"
                disabled={
                  busy ||
                  newPassword.length < 8 ||
                  !confirmPassword ||
                  newPassword !== confirmPassword
                }
              >
                {busy ? t("common.working") : t("auth.resetSubmit")}
              </button>
            </form>
          )
        ) : registeredEmail ? (
          <div className="stack">
            {emailSent ? (
              <div className="banner ok">
                <span className="row" style={{ gap: 8 }}>
                  <IconCheckCircle size={18} />
                  <span>{t("auth.registerSuccessBody", { email: registeredEmail })}</span>
                </span>
              </div>
            ) : (
              <div className="banner warn" role="alert">
                <span>
                  {t("auth.registerSuccessTitle")}. We could not send the verification email to{" "}
                  {registeredEmail} yet. Click “{t("auth.resendVerifyBtn")}” below to try again.
                </span>
              </div>
            )}
            {resendFeedback ? (
              <div
                className={`banner ${resendFeedback.tone}`}
                role={resendFeedback.tone === "ok" ? "status" : "alert"}
              >
                {resendFeedback.text}
              </div>
            ) : null}
            <button
              type="button"
              className="primary block"
              onClick={() => {
                const chosenPlan = consumePlanIntent();
                onAuthenticated(
                  chosenPlan ? `/console/billing?plan=${chosenPlan}` : nextIntent || "/onboarding",
                );
              }}
            >
              {t("auth.continueToSetup")}
            </button>
            <button
              type="button"
              className="block"
              disabled={resendBusy}
              onClick={() => void handleResendVerification()}
            >
              {resendBusy ? t("common.working") : t("auth.resendVerifyBtn")}
            </button>
            <button type="button" className="ghost small" onClick={() => switchMode("login")}>
              {t("auth.backToLogin")}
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
              {error ? <div className="banner error" role="alert">{error}</div> : null}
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
                <a
                  href={`/api/saas/auth/google/start${authQuerySuffix()}`}
                  className="btn auth-google-btn block"
                >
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
                    <Link to={`/register${authQuerySuffix()}`} onClick={() => setError(null)}>
                      <b>{t("saas.tabRegister")}</b>
                    </Link>
                  </>
                ) : (
                  <>
                    {t("auth.haveAccount")}{" "}
                    <Link to={`/login${authQuerySuffix()}`} onClick={() => setError(null)}>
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
