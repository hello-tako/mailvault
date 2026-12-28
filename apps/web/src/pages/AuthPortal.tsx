import { useEffect, useMemo, useRef, useState } from "react";
import type { SaasSessionView, WorkspaceInvitationPreview } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { lang, setLang, t } from "../lib/i18n";
import { Link, navigate, useRoute } from "../lib/router";
import { setTheme, theme } from "../lib/theme";
import { DomainBadge } from "../components/ui";
import {
  IconCheckCircle,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconGoogle,
  IconMoon,
  IconShieldCheck,
  IconSun,
  VaultMark,
} from "../components/Icons";

type AuthMode = "login" | "register" | "forgot" | "reset" | "verify" | "accept-invite";

const PLAN_INTENT_KEY = "mailvault-plan-intent";
/** Suggested local part from a verified MailVault Temp claim ticket (read by onboarding later). */
const TEMP_CLAIM_KEY = "mailvault-temp-claim";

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

  // MailVault Temp claim link: /register?src=temp&claim=<signed ticket>. The worker verifies
  // the HMAC (TEMP_CLAIM_SECRET); unconfigured, invalid or expired tickets show nothing.
  const tempTicket =
    (query.get("src") ?? searchParams.get("src")) === "temp"
      ? (query.get("claim") ?? searchParams.get("claim") ?? "").trim()
      : "";
  const [tempClaimName, setTempClaimName] = useState<string | null>(null);
  useEffect(() => {
    if (!tempTicket || mode !== "register") return;
    let live = true;
    api
      .tempClaim(tempTicket)
      .then((r) => {
        if (!live || !r.enabled || !r.valid || !r.local) return;
        setTempClaimName(r.local);
        try {
          sessionStorage.setItem(TEMP_CLAIM_KEY, JSON.stringify({ local: r.local, locale: r.locale, expiresAt: r.expiresAt }));
        } catch {
          /* ignore */
        }
      })
      .catch(() => {
        /* a bad or expired ticket simply shows no suggestion */
      });
    return () => {
      live = false;
    };
  }, [tempTicket, mode]);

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
  const [switchingAccount, setSwitchingAccount] = useState(false);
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

  const [invitePreview, setInvitePreview] = useState<WorkspaceInvitationPreview | null>(null);
  const [invitePreviewLoading, setInvitePreviewLoading] = useState(false);
  const [invitePreviewError, setInvitePreviewError] = useState<string | null>(null);
  const [invitePreviewNonce, setInvitePreviewNonce] = useState(0);
  const [fallbackSession, setFallbackSession] = useState<SaasSessionView | null>(null);
  const [signedOutOverride, setSignedOutOverride] = useState(false);

  const effectiveSession = signedOutOverride ? null : (session ?? fallbackSession);

  useEffect(() => {
    if (session?.authenticated) {
      setSignedOutOverride(false);
    }
  }, [session?.authenticated, session?.user?.email]);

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

  useEffect(() => {
    if (mode !== "accept-invite") return;
    setError(null);
    if (!token) {
      setInvitePreview(null);
      setInvitePreviewLoading(false);
      setInvitePreviewError(null);
      return;
    }
    let cancelled = false;
    setInvitePreviewLoading(true);
    setInvitePreviewError(null);

    const previewReq = api.previewWorkspaceInvitation(token);
    const sessionReq =
      session === null && !signedOutOverride
        ? api.saasSession().catch(() => null)
        : Promise.resolve(null);

    void Promise.all([previewReq, sessionReq])
      .then(([preview, loadedSession]) => {
        if (cancelled) return;
        setInvitePreview(preview);
        if (loadedSession) setFallbackSession(loadedSession);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setInvitePreview(null);
        setInvitePreviewError(
          err instanceof ApiClientError ? err.message : t("common.error"),
        );
      })
      .finally(() => {
        if (!cancelled) setInvitePreviewLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [mode, token, session, signedOutOverride, invitePreviewNonce]);

  const googleEnabled = Boolean(effectiveSession?.googleOAuthEnabled ?? session?.googleOAuthEnabled);
  const signupOpen = effectiveSession ? effectiveSession.saasRegistrationOpen : true;
  const currentLang = lang();
  const isVi = currentLang === "vi";
  const emailLang: "en" | "vi" = isVi ? "vi" : "en";
  const currentTheme = theme();
  const nextThemeLabel = currentTheme === "paper" ? t("theme.graphite") : t("theme.paper");

  const copy = isVi
    ? {
        emailPlaceholder: "ban@congty.vn",
        workspacePlaceholder: "VD: Acme Mail",
        namePlaceholder: "Nguyễn Minh",
        resendFailed: "Chưa thể gửi email xác minh lúc này. Vui lòng thử lại sau ít phút.",
        registerNoMailBody: (target: string) =>
          `${t("auth.registerSuccessTitle")}. Chúng tôi chưa thể gửi email xác minh tới ${target}. Hãy bấm “${t("auth.resendVerifyBtn")}” bên dưới để thử lại.`,
        inviteWorkspaceLabel: "Lời mời tham gia workspace",
        inviteEmailLabel: "Email được mời",
        inviteLoading: "Đang kiểm tra liên kết lời mời…",
        inviteExpiredTitle: "Liên kết lời mời đã hết hạn",
        inviteExpiredDesc:
          "Liên kết này đã hết hiệu lực. Hãy nhờ quản trị viên workspace gửi lại một liên kết mời mới.",
        inviteInvalidTitle: "Liên kết lời mời không hợp lệ",
        inviteInvalidDesc:
          "Liên kết lời mời này không tồn tại, đã bị thu hồi hoặc đã được sử dụng trước đó.",
        inviteSignedInMatch: (addr: string) =>
          `Đang đăng nhập bằng ${addr}. Bấm nút bên dưới để tham gia ngay chỉ với 1 chạm.`,
        inviteSignedInMismatch: (currentAddr: string, invitedAddr: string) =>
          `Bạn đang đăng nhập bằng ${currentAddr}, nhưng lời mời này dành cho ${invitedAddr}.`,
        inviteSwitchAccount: "Đăng xuất và đổi tài khoản",
        inviteExistingHint: (addr: string) =>
          `Tài khoản MailVault cho ${addr} đã tồn tại. Hãy đăng nhập trước để chấp nhận lời mời chỉ với 1 chạm.`,
        inviteSignInToAccept: "Đăng nhập để chấp nhận lời mời",
        inviteNewPasswordLabel: "Tạo mật khẩu cho tài khoản mới (tối thiểu 8 ký tự)",
        inviteNewUserHint: (addr: string) =>
          `Tài khoản mới sẽ được tạo cho ${addr} và tự động xác minh email.`,
      }
    : {
        emailPlaceholder: "you@company.com",
        workspacePlaceholder: "Acme Mail",
        namePlaceholder: "Alex Rivera",
        resendFailed: "Could not send the verification email yet. Please try again shortly.",
        registerNoMailBody: (target: string) =>
          `${t("auth.registerSuccessTitle")}. We could not send the verification email to ${target} yet. Click “${t("auth.resendVerifyBtn")}” below to try again.`,
        inviteWorkspaceLabel: "Workspace invitation",
        inviteEmailLabel: "Invited email",
        inviteLoading: "Checking your invitation link…",
        inviteExpiredTitle: "Invitation link expired",
        inviteExpiredDesc:
          "This invitation link has expired. Ask your workspace admin to resend a fresh link.",
        inviteInvalidTitle: "Invalid invitation link",
        inviteInvalidDesc:
          "This invitation link is invalid, was revoked, or has already been used.",
        inviteSignedInMatch: (addr: string) =>
          `Signed in as ${addr}. Click below to join immediately with 1 click.`,
        inviteSignedInMismatch: (currentAddr: string, invitedAddr: string) =>
          `You are currently signed in as ${currentAddr}, but this invitation belongs to ${invitedAddr}.`,
        inviteSwitchAccount: "Sign out and switch account",
        inviteExistingHint: (addr: string) =>
          `An account already exists for ${addr}. Sign in first to accept this invitation with 1 click.`,
        inviteSignInToAccept: "Sign in to accept invitation",
        inviteNewPasswordLabel: "Create password for your new account (min 8 chars)",
        inviteNewUserHint: (addr: string) =>
          `A new account will be created for ${addr} with verified access to this workspace.`,
      };

  function authQuerySuffix(): string {
    const p = new URLSearchParams();
    if (planIntent) p.set("plan", planIntent);
    if (nextIntent) p.set("next", nextIntent);
    const s = p.toString();
    return s ? `?${s}` : "";
  }

  function switchMode(next: AuthMode, customSuffix?: string) {
    setMode(next);
    setError(null);
    setRegisteredEmail(null);
    setEmailSent(true);
    setResendFeedback(null);
    setForgotSentTo(null);
    setResetDone(false);
    setShowPassword(false);
    setShowConfirmPassword(false);
    const suffix = customSuffix !== undefined ? customSuffix : authQuerySuffix();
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
      if (nextIntent.startsWith("/accept-invite")) {
        onAuthenticated(nextIntent);
        return;
      }
      const chosenPlan = consumePlanIntent();
      const dest = chosenPlan
        ? `/settings/billing?plan=${chosenPlan}`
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
        lang: emailLang,
      });
      setEmailSent(res.verificationEmailSent !== false);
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
          text: copy.resendFailed,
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
      await api.saasForgotPassword(email.trim(), emailLang);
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

  async function handleSwitchInviteAccount() {
    setSwitchingAccount(true);
    setError(null);
    try {
      await api.saasLogout();
      setSignedOutOverride(true);
      setFallbackSession(null);
      if (invitePreview?.existingAccount) {
        if (invitePreview.invitedEmail) setEmail(invitePreview.invitedEmail);
        const returnPath = `/accept-invite?token=${encodeURIComponent(token)}`;
        switchMode("login", `?next=${encodeURIComponent(returnPath)}`);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setSwitchingAccount(false);
    }
  }

  function handleSignInForExistingInvite() {
    if (invitePreview?.invitedEmail) {
      setEmail(invitePreview.invitedEmail);
    }
    const returnPath = `/accept-invite?token=${encodeURIComponent(token)}`;
    switchMode("login", `?next=${encodeURIComponent(returnPath)}`);
  }

  const isSignedIn = Boolean(effectiveSession?.authenticated);
  const signedInEmail = effectiveSession?.user?.email?.trim().toLowerCase() ?? "";
  const invitedEmailLower = invitePreview?.invitedEmail?.trim().toLowerCase() ?? "";
  const isDifferentSignedInAccount =
    isSignedIn && Boolean(invitedEmailLower) && Boolean(signedInEmail) && signedInEmail !== invitedEmailLower;
  const canOneClickAccept = isSignedIn && !isDifferentSignedInAccount;
  const invitedRoleLabel =
    invitePreview?.role === "admin" ? t("console.roleAdmin") : t("console.roleMember");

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
        <div className="row g-6">
          <button
            type="button"
            className="ghost small mkt-util-btn"
            aria-label={`${currentLang === "vi" ? "EN" : "VI"} · ${t("set.langLabel")}`}
            onClick={() => setLang(currentLang === "vi" ? "en" : "vi")}
          >
            <IconGlobe size={15} />
            <span>{currentLang === "vi" ? "EN" : "VI"}</span>
          </button>
          <button
            type="button"
            className="ghost small mkt-util-btn"
            aria-label={`${t("set.themeLabel")}: ${nextThemeLabel}`}
            onClick={() => setTheme(currentTheme === "paper" ? "graphite" : "paper")}
          >
            {currentTheme === "paper" ? <IconMoon size={15} /> : <IconSun size={15} />}
            <span>{nextThemeLabel}</span>
          </button>
        </div>
      </div>

      <div className="auth-split">
        <aside className="auth-showcase" aria-hidden="true">
          <Link to="/" className="mkt-brand auth-showcase-brand" tabIndex={-1}>
            <VaultMark size={34} className="brand-mark" />
            <span>MailVault</span>
          </Link>
          <span className="auth-blob auth-blob--coral" />
          <span className="auth-blob auth-blob--mint" />
          <span className="auth-blob auth-blob--violet" />
          <div className="auth-showcase-top">
            <span className="auth-showcase-kicker">
              {isVi ? "KIẾN TRÚC CHỦ QUYỀN BYOC" : "SOVEREIGN BYOC ARCHITECTURE"}
            </span>
            <h2>
              {t(mode === "register" ? "auth.splitHello" : "auth.splitWelcome")}{" "}
              <span className="auth-wave">👋</span>
            </h2>
            <p className="auth-showcase-desc">{t("auth.splitTagline")}</p>
          </div>
          <ul className="auth-showcase-list">
            <li>
              <IconShieldCheck size={16} />
              <span>
                {isVi
                  ? "Xác thực SPF / DKIM / DMARC & Passkey WebAuthn mặc định"
                  : "SPF / DKIM / DMARC verification & WebAuthn Passkeys built in"}
              </span>
            </li>
            <li>
              <IconCheckCircle size={16} />
              <span>
                {isVi
                  ? "Đa tên miền Catch-All và bí danh tức thì trong một không gian"
                  : "Multi-domain Catch-All routing & instant aliases in one studio"}
              </span>
            </li>
          </ul>
        </aside>

        <main className="auth-box">
          <div className="auth-head">
            <h1>{t(titleKey)}</h1>
          {mode === "login" || mode === "register" ? (
            <p>{t(mode === "register" ? "auth.subRegister" : "auth.subLogin")}</p>
          ) : mode === "accept-invite" ? (
            <p>{t("auth.acceptInviteSub")}</p>
          ) : mode === "forgot" ? (
            <p>{t("auth.forgotIntro")}</p>
          ) : mode === "reset" ? (
            <p>{t("auth.resetIntro")}</p>
          ) : null}
          {tempClaimName && mode === "register" ? (
            <div className="banner ok mt-4" role="status" data-testid="temp-claim">
              {t("auth.tempClaim", { name: tempClaimName })}
            </div>
          ) : null}
          {planIntent && (mode === "login" || mode === "register" || mode === "verify") ? (
            <span className="pill accent mt-4">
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
          <div className="stack">
            {!token ? (
              <div className="banner error" role="alert">
                {t("auth.acceptInviteMissingToken")}
              </div>
            ) : invitePreviewLoading ? (
              <div className="auth-invite-card" aria-busy="true" aria-label={copy.inviteLoading}>
                <div className="auth-invite-skel-row">
                  <div className="skeleton auth-invite-skel-badge" />
                  <div className="stack grow g-6">
                    <div className="skeleton auth-invite-skel-line" />
                    <div className="skeleton auth-invite-skel-line is-short" />
                  </div>
                </div>
                <div className="faint t-sm">
                  {copy.inviteLoading}
                </div>
              </div>
            ) : invitePreviewError ? (
              <div className="stack">
                <div className="banner error" role="alert">
                  {invitePreviewError}
                </div>
                <button
                  type="button"
                  className="primary block"
                  onClick={() => setInvitePreviewNonce((n) => n + 1)}
                >
                  {t("common.retry")}
                </button>
              </div>
            ) : invitePreview && !invitePreview.valid ? (
              <div className="auth-invite-invalid" role="alert">
                <strong>
                  {invitePreview.expired ? copy.inviteExpiredTitle : copy.inviteInvalidTitle}
                </strong>
                <p>
                  {invitePreview.expired ? copy.inviteExpiredDesc : copy.inviteInvalidDesc}
                </p>
              </div>
            ) : invitePreview && invitePreview.valid ? (
              <form onSubmit={(e) => void handleAcceptInvite(e)} className="stack">
                <div className="auth-invite-card">
                  <div className="auth-invite-head">
                    <DomainBadge
                      name={invitePreview.workspaceName ?? "MailVault"}
                      size="md"
                    />
                    <div className="auth-invite-meta">
                      <span className="auth-invite-kicker">{copy.inviteWorkspaceLabel}</span>
                      <strong className="auth-invite-ws">
                        {invitePreview.workspaceName ?? t("console.workspaceDefault")}
                      </strong>
                    </div>
                    <span className="pill accent">{invitedRoleLabel}</span>
                  </div>

                  {invitePreview.invitedEmail ? (
                    <div className="auth-invite-email-row">
                      <IconShieldCheck size={15} />
                      <span className="faint">{copy.inviteEmailLabel}:</span>
                      <code className="auth-invite-email">{invitePreview.invitedEmail}</code>
                    </div>
                  ) : null}
                </div>

                {isDifferentSignedInAccount ? (
                  <>
                    <div className="banner warn" role="alert">
                      {copy.inviteSignedInMismatch(
                        effectiveSession?.user?.email ?? "",
                        invitePreview.invitedEmail ?? "",
                      )}
                    </div>
                    {error ? (
                      <div className="banner error" role="alert">
                        {error}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      className="primary block auth-submit-btn"
                      disabled={switchingAccount}
                      onClick={() => void handleSwitchInviteAccount()}
                    >
                      {switchingAccount ? t("common.working") : copy.inviteSwitchAccount}
                    </button>
                  </>
                ) : canOneClickAccept ? (
                  <>
                    <div className="banner ok" role="status">
                      <span className="row g-8">
                        <IconCheckCircle size={17} />
                        <span>
                          {copy.inviteSignedInMatch(
                            effectiveSession?.user?.email ?? invitePreview.invitedEmail ?? "",
                          )}
                        </span>
                      </span>
                    </div>
                    {error ? (
                      <div className="banner error" role="alert">
                        {error}
                      </div>
                    ) : null}
                    <button
                      type="submit"
                      className="primary block auth-submit-btn"
                      disabled={busy}
                    >
                      {busy ? t("common.working") : t("auth.acceptInviteBtn")}
                    </button>
                  </>
                ) : invitePreview.existingAccount ? (
                  <>
                    <div className="auth-invite-hint">
                      {copy.inviteExistingHint(invitePreview.invitedEmail ?? "")}
                    </div>
                    {error ? (
                      <div className="banner error" role="alert">
                        {error}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      className="primary block auth-submit-btn"
                      onClick={handleSignInForExistingInvite}
                    >
                      {copy.inviteSignInToAccept}
                    </button>
                  </>
                ) : (
                  <>
                    {invitePreview.invitedEmail ? (
                      <div className="field-hint">
                        {copy.inviteNewUserHint(invitePreview.invitedEmail)}
                      </div>
                    ) : null}
                    <div className="field">
                      <label htmlFor="auth-inv-name">{t("auth.acceptInviteDisplayName")}</label>
                      <input
                        id="auth-inv-name"
                        type="text"
                        autoComplete="name"
                        placeholder={copy.namePlaceholder}
                        value={inviteDisplayName}
                        onChange={(e) => setInviteDisplayName(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="auth-inv-pw">{copy.inviteNewPasswordLabel}</label>
                      <div className="pw-wrap">
                        <input
                          id="auth-inv-pw"
                          type={showPassword ? "text" : "password"}
                          required
                          minLength={8}
                          autoComplete="new-password"
                          placeholder="••••••••"
                          value={invitePassword}
                          onChange={(e) => setInvitePassword(e.target.value)}
                        />
                        <button
                          type="button"
                          className="pw-toggle"
                          aria-label={
                            showPassword ? t("auth.hidePassword") : t("auth.showPassword")
                          }
                          onClick={() => setShowPassword((v) => !v)}
                        >
                          {showPassword ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                        </button>
                      </div>
                    </div>
                    {error ? (
                      <div className="banner error" role="alert">
                        {error}
                      </div>
                    ) : null}
                    <button
                      type="submit"
                      className="primary block auth-submit-btn"
                      disabled={busy || invitePassword.length < 8}
                    >
                      {busy ? t("common.working") : t("auth.acceptInviteBtn")}
                    </button>
                  </>
                )}
              </form>
            ) : null}
            <button type="button" className="ghost small" onClick={() => switchMode("login")}>
              {t("auth.backToLogin")}
            </button>
          </div>
        ) : mode === "verify" ? (
          <div className="stack">
            {verifyState === "checking" || verifyState === "idle" ? (
              <div className="loading">
                <span className="spinner" /> {t("auth.verifyChecking")}
              </div>
            ) : verifyState === "ok" ? (
              <>
                <div className="banner ok">{t("auth.verifySuccess")}</div>
                {effectiveSession?.authenticated ? (
                  <button
                    type="button"
                    className="primary block"
                    onClick={() => {
                      const chosenPlan = consumePlanIntent();
                      onAuthenticated(
                        chosenPlan
                          ? `/settings/billing?plan=${chosenPlan}`
                          : nextIntent || "/onboarding",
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
                <div className="banner error" role="alert">
                  {verifyError ?? t("auth.verifyFailed")}
                </div>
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
                    aria-invalid={
                      Boolean(confirmPassword && newPassword !== confirmPassword) || undefined
                    }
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
                    aria-label={
                      showConfirmPassword ? t("auth.hidePassword") : t("auth.showPassword")
                    }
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
              {error ? (
                <div className="banner error" role="alert">
                  {error}
                </div>
              ) : null}
              <button
                type="submit"
                className="primary block auth-submit-btn"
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
                <span className="row g-8">
                  <IconCheckCircle size={18} />
                  <span>{t("auth.registerSuccessBody", { email: registeredEmail })}</span>
                </span>
              </div>
            ) : (
              <div className="banner warn" role="alert">
                <span>{copy.registerNoMailBody(registeredEmail)}</span>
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
              className="primary block auth-submit-btn"
              onClick={() => {
                const chosenPlan = consumePlanIntent();
                onAuthenticated(
                  chosenPlan ? `/settings/billing?plan=${chosenPlan}` : nextIntent || "/onboarding",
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
                  placeholder={copy.emailPlaceholder}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              {error ? (
                <div className="banner error" role="alert">
                  {error}
                </div>
              ) : null}
              <button
                type="submit"
                className="primary block auth-submit-btn"
                disabled={busy || !email.trim()}
              >
                {busy ? t("common.working") : t("auth.forgotSubmit")}
              </button>
              <button type="button" className="ghost small" onClick={() => switchMode("login")}>
                {t("auth.backToLogin")}
              </button>
            </form>
          )
        ) : (
          <div className="stack g-14">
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
                    placeholder={copy.emailPlaceholder}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="field">
                  <div className="row spread">
                    <label htmlFor="auth-login-pw">{t("saas.password")}</label>
                    <button
                      type="button"
                      className="ghost small auth-forgot-link"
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
                {error ? (
                  <div className="banner error" role="alert">
                    {error}
                  </div>
                ) : null}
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
                    placeholder={copy.emailPlaceholder}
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
                    placeholder={copy.workspacePlaceholder}
                    value={workspaceName}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                  />
                </div>
                {error ? (
                  <div className="banner error" role="alert">
                    {error}
                  </div>
                ) : null}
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
              <div className="auth-switch-row">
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
      </div>

      <div className="auth-footer-links">
        <a href="/privacy">{t("mkt.navPrivacy")}</a>
        <a href="/terms">{t("mkt.navTerms")}</a>
      </div>
    </div>
  );
}
