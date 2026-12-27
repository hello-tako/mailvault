import { useState } from "react";
import type { SaasSessionView } from "@mailvault/shared";
import { api, ApiClientError } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useAsync } from "../../lib/useAsync";
import { EcosystemSuiteCard } from "../../components/EcosystemSuiteCard";
import { IconEye, IconEyeOff } from "../../components/Icons";
import { ErrorBanner } from "../../components/ui";
import { PasskeysCard } from "./PasskeysCard";

export function ConsoleSecurity({
  session,
  controlPlaneOnly,
  onSessionRefresh,
}: {
  session: SaasSessionView | null;
  controlPlaneOnly: boolean;
  onSessionRefresh?: () => void;
}) {
  const isSaasSession = session?.authMode === "saas-session";
  const hasPassword = session?.user?.hasPassword !== false;
  const sessionsReq = useAsync(
    () => (isSaasSession ? api.saasListSessions() : Promise.resolve({ items: [] })),
    [isSaasSession],
  );
  const [curPw, setCurPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [showCurPw, setShowCurPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const pwMismatch = Boolean(confirmPw) && newPw !== confirmPw;

  async function handleChangePw(e: React.FormEvent) {
    e.preventDefault();
    if (newPw.length < 8) return;
    if (newPw !== confirmPw) {
      setErr(t("auth.passwordMismatch"));
      return;
    }
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.saasChangePassword({
        ...(curPw ? { currentPassword: curPw } : {}),
        newPassword: newPw,
      });
      setCurPw("");
      setNewPw("");
      setConfirmPw("");
      setNotice(t("console.passwordUpdated"));
      onSessionRefresh?.();
      sessionsReq.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeSession(sessionId: string) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.saasRevokeSession(sessionId);
      setNotice(t("console.sessionRevoked"));
      sessionsReq.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page stack g-16">
      <div className="page-head">
        <div>
          <h1>{t("console.navSecurity")}</h1>
          <p>{t("console.securityDesc")}</p>
        </div>
      </div>

      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {isSaasSession ? (
        <div className="card stack">
          <h2 className="t-lg">{t("console.changePwTitle")}</h2>
          {!hasPassword ? (
            <p className="muted m-0 t-sm">
              {t("console.setPwNoCurrentHint")}
            </p>
          ) : null}
          <form className="row wrap g-10 items-end" onSubmit={(e) => void handleChangePw(e)}>
            <div className="field fill-200">
              <label htmlFor="sec-cur-pw">{t("console.currentPw")}</label>
              <div className="pw-wrap">
                <input
                  id="sec-cur-pw"
                  type={showCurPw ? "text" : "password"}
                  required={hasPassword}
                  autoComplete="current-password"
                  placeholder={t("console.currentPwHint")}
                  value={curPw}
                  onChange={(e) => setCurPw(e.target.value)}
                />
                <button
                  type="button"
                  className="pw-toggle"
                  aria-label={showCurPw ? t("auth.hidePassword") : t("auth.showPassword")}
                  onClick={() => setShowCurPw((v) => !v)}
                >
                  {showCurPw ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                </button>
              </div>
            </div>
            <div className="field fill-200">
              <label htmlFor="sec-new-pw">{t("auth.newPassword")}</label>
              <div className="pw-wrap">
                <input
                  id="sec-new-pw"
                  type={showNewPw ? "text" : "password"}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="••••••••"
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                />
                <button
                  type="button"
                  className="pw-toggle"
                  aria-label={showNewPw ? t("auth.hidePassword") : t("auth.showPassword")}
                  onClick={() => setShowNewPw((v) => !v)}
                >
                  {showNewPw ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                </button>
              </div>
            </div>
            <div className="field fill-200">
              <label htmlFor="sec-confirm-pw">{t("auth.confirmPassword")}</label>
              <div className="pw-wrap">
                <input
                  id="sec-confirm-pw"
                  type={showConfirmPw ? "text" : "password"}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="••••••••"
                  value={confirmPw}
                  aria-invalid={pwMismatch || undefined}
                  aria-describedby={pwMismatch ? "sec-confirm-pw-err" : undefined}
                  onChange={(e) => setConfirmPw(e.target.value)}
                />
                <button
                  type="button"
                  className="pw-toggle"
                  aria-label={showConfirmPw ? t("auth.hidePassword") : t("auth.showPassword")}
                  onClick={() => setShowConfirmPw((v) => !v)}
                >
                  {showConfirmPw ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                </button>
              </div>
            </div>
            <button
              type="submit"
              className="primary small"
              disabled={busy || newPw.length < 8 || !confirmPw || pwMismatch}
            >
              {busy ? t("common.working") : t("console.updatePwBtn")}
            </button>
            {pwMismatch ? (
              <div
                className="field-problem basis-full mt-0"
                id="sec-confirm-pw-err"
                role="alert"
              >
                {t("auth.passwordMismatch")}
              </div>
            ) : null}
          </form>
        </div>
      ) : null}

      {isSaasSession ? (
        <div className="card stack">
          <div>
            <h2 className="t-lg m-0">{t("console.sessionsTitle")}</h2>
            <p className="muted mt-4 mb-0 ml-0 mr-0 t-sm">{t("console.sessionsIntro")}</p>
          </div>
          {(sessionsReq.data?.items?.length ?? 0) === 0 ? (
            <p className="faint m-0 t-sm">{t("console.noSessions")}</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t("console.colDevice")}</th>
                    <th>{t("console.colIp")}</th>
                    <th>{t("console.colCreated")}</th>
                    <th>{t("billing.colAction")}</th>
                  </tr>
                </thead>
                <tbody>
                  {sessionsReq.data!.items.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <div className="row wrap g-6">
                          <span>{(s.userAgent || "Browser").slice(0, 64)}</span>
                          {s.current ? (
                            <span className="pill ready">{t("console.sessionCurrent")}</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="addr">{s.ipHint ?? "—"}</td>
                      <td className="faint">{relativeTime(s.createdAt)}</td>
                      <td>
                        {!s.current ? (
                          <button
                            type="button"
                            className="ghost small"
                            disabled={busy}
                            onClick={() => void handleRevokeSession(s.id)}
                          >
                            {t("console.sessionRevoke")}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {!controlPlaneOnly ? <PasskeysCard /> : null}
      {!controlPlaneOnly ? <EcosystemSuiteCard /> : null}
    </div>
  );
}
