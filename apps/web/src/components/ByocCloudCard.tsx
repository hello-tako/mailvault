import { useEffect, useState } from "react";
import type {
  ByocExpressSetupResult,
  ByocProvisionStep,
  ByocStorageMode,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t } from "../lib/i18n";
import { useAsync } from "../lib/useAsync";
import { IconCheckCircle, IconCloud, IconEye, IconEyeOff, IconSparkles } from "./Icons";
import { ConfirmDialog, ErrorBanner, Loading } from "./ui";

type Banner = { tone: "ok" | "error"; text: string } | null;

export function ByocCloudCard({ onChanged }: { onChanged?: () => void } = {}) {
  const {
    data: session,
    loading: sessionLoading,
    error: sessionError,
    reload: reloadLocalSession,
  } = useAsync(() => api.saasSession(), []);
  const reloadSession = () => {
    reloadLocalSession();
    onChanged?.();
  };
  const {
    data: guide,
    loading: guideLoading,
    error: guideError,
  } = useAsync(() => api.cloudflareGuide(), []);

  const [showGuide, setShowGuide] = useState(false);
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [storageMode, setStorageMode] = useState<ByocStorageMode>("MANAGED");
  const [zoneId, setZoneId] = useState("");
  const [primaryLocal, setPrimaryLocal] = useState("hello");
  const [provisionInfra, setProvisionInfra] = useState(true);
  const [provisionDomain, setProvisionDomain] = useState(true);
  const [steps, setSteps] = useState<ByocProvisionStep[] | null>(null);
  const [expressResult, setExpressResult] = useState<ByocExpressSetupResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);

  const byoc = session?.byoc ?? null;

  useEffect(() => {
    if (!zoneId && byoc?.zones?.length) {
      setZoneId((byoc.zones.find((z) => z.status === "active") ?? byoc.zones[0])?.id ?? "");
    }
  }, [byoc, zoneId]);

  async function handleExpressSetup() {
    const cleanToken = apiToken.trim();
    if (!cleanToken && !byoc?.hasStoredToken) return;
    setBusy(true);
    setBanner(null);
    setSteps(null);
    setExpressResult(null);
    try {
      const res = await api.cloudflareExpressSetup({
        ...(cleanToken ? { apiToken: cleanToken } : {}),
        ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(zoneId ? { zoneId } : {}),
        primaryLocal: primaryLocal.trim() || "hello",
        storageMode,
        workerName: "mail-vault",
        attachCustomDomain: true,
        sendTestEmail: true,
      });
      if (storageMode === "MANAGED") {
        setApiToken("");
      }
      setExpressResult(res);
      setSteps(res.steps);
      setBanner({
        tone: res.status === "FAILED" ? "error" : "ok",
        text: t("byoc.expressDone", {
          status: res.status,
          sec: Math.max(1, Math.round(res.durationMs / 1000)),
        }),
      });
      reloadSession();
    } catch (err) {
      setBanner({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleConnect() {
    if (!apiToken.trim()) return;
    setBusy(true);
    setBanner(null);
    try {
      const summary = await api.cloudflareConnect({
        apiToken: apiToken.trim(),
        accountId: accountId.trim() || undefined,
        storageMode,
      });
      if (storageMode === "MANAGED") {
        setApiToken("");
      }
      if (summary.zones[0]?.id) {
        setZoneId((summary.zones.find((z) => z.status === "active") ?? summary.zones[0])!.id);
      }
      setBanner({
        tone: "ok",
        text: t("byoc.connectedOk", { zones: summary.zones.length }),
      });
      reloadSession();
    } catch (err) {
      setBanner({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    if (busy) return;
    setBusy(true);
    setDisconnectError(null);
    setBanner(null);
    try {
      await api.cloudflareDisconnect();
      setSteps(null);
      setExpressResult(null);
      setConfirmDisconnect(false);
      setDisconnectError(null);
      setBanner({ tone: "ok", text: t("byoc.disconnectedOk") });
      reloadSession();
    } catch (err) {
      setDisconnectError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleProvision() {
    setBusy(true);
    setBanner(null);
    setSteps(null);
    try {
      const report = await api.cloudflareProvision({
        apiToken: apiToken.trim() || undefined,
        accountId: accountId.trim() || byoc?.cfAccountId || undefined,
        zoneId: zoneId || undefined,
        primaryLocal: primaryLocal.trim() || "hello",
        provisionInfra,
        provisionDomain: provisionDomain && Boolean(zoneId),
        allowTakeover: false,
      });
      setSteps(report.steps);
      setBanner({
        tone: report.status === "FAILED" ? "error" : "ok",
        text: t("byoc.provisionDone", { status: report.status }),
      });
      reloadSession();
    } catch (err) {
      setBanner({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBusy(false);
    }
  }

  const canRunExpress = apiToken.trim().length >= 20 || Boolean(byoc?.connected && byoc.hasStoredToken);

  return (
    <div className="card mt">
      <div className="row spread wrap" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <IconCloud size={20} style={{ color: "var(--accent)" }} />
          <h2 style={{ margin: 0 }}>{t("byoc.expressTitle")}</h2>
        </div>
        {sessionLoading && !session ? (
          <span className="pill neutral">{t("common.loading")}</span>
        ) : byoc?.connected ? (
          <span className="pill ready">
            {t("byoc.connectedTo", {
              account: byoc.cfAccountName || byoc.cfAccountId || "Cloudflare",
            })}
          </span>
        ) : sessionError && !session ? (
          <span className="pill error">{t("status.error")}</span>
        ) : (
          <span className="pill neutral">{t("byoc.notConnected")}</span>
        )}
      </div>

      <p className="muted" style={{ marginTop: 6 }}>
        {t("byoc.expressIntro")}
      </p>

      {sessionLoading && !session ? <Loading /> : null}
      {sessionError ? (
        <div style={{ marginBottom: 12 }}>
          <ErrorBanner message={sessionError} />
        </div>
      ) : null}

      {expressResult?.mailboxUrl ? (
        <div className="banner ok" style={{ marginBottom: 14 }}>
          <div className="row spread wrap" style={{ gap: 10 }}>
            <div className="stack" style={{ gap: 2 }}>
              <b className="row" style={{ gap: 6 }}>
                <IconCheckCircle size={16} />
                <span>
                  {expressResult.primaryAlias ?? expressResult.domain ?? "Sovereign Mailbox Ready"}
                </span>
              </b>
              <span className="faint" style={{ fontSize: 13 }}>
                Worker + D1 + R2 + MX/DKIM live in {Math.max(1, Math.round(expressResult.durationMs / 1000))}s
              </span>
            </div>
            <a
              href={expressResult.mailboxUrl}
              target="_blank"
              rel="noreferrer"
              className="button primary small"
            >
              {t("byoc.openSovereignBtn")} ↗
            </a>
          </div>
        </div>
      ) : null}

      <div style={{ marginBottom: 12 }}>
        <button
          type="button"
          className="ghost small"
          aria-expanded={showGuide}
          onClick={() => setShowGuide((v) => !v)}
        >
          {showGuide ? "▾" : "▸"} {t("byoc.guideToggle")}
        </button>
        {showGuide ? (
          guideLoading && !guide ? (
            <div style={{ marginTop: 8 }}>
              <Loading />
            </div>
          ) : guideError ? (
            <div style={{ marginTop: 8 }}>
              <ErrorBanner message={guideError} />
            </div>
          ) : guide ? (
            <div
              className="banner"
              style={{ marginTop: 8, flexDirection: "column", alignItems: "stretch", gap: 6 }}
            >
              <div>
                <a href={guide.dashboardUrl} target="_blank" rel="noreferrer">
                  {t("byoc.openCfDash")} ↗
                </a>
              </div>
              <div style={{ fontSize: 13 }}>
                <b>{t("byoc.accountPerms")}:</b> {guide.accountPermissions.join(" / ")}
              </div>
              <div style={{ fontSize: 13 }}>
                <b>{t("byoc.zonePerms")}:</b> {guide.zonePermissions.join(" / ")}
              </div>
            </div>
          ) : null
        ) : null}
      </div>

      <div className="stack" style={{ gap: 10 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <div className="pw-wrap" style={{ minWidth: 260, flex: "1 1 280px" }}>
            <input
              type={showToken ? "text" : "password"}
              autoComplete="off"
              aria-label={t("byoc.tokenLabel")}
              placeholder={
                byoc?.tokenHint
                  ? `${t("byoc.tokenLabel")} (${byoc.tokenHint})`
                  : t("byoc.tokenLabel")
              }
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
            />
            <button
              type="button"
              className="pw-toggle"
              aria-label={showToken ? t("auth.hidePassword") : t("auth.showPassword")}
              onClick={() => setShowToken((v) => !v)}
            >
              {showToken ? <IconEyeOff size={18} /> : <IconEye size={18} />}
            </button>
          </div>
          {byoc?.zones?.length ? (
            <select
              aria-label={t("byoc.zoneLabel")}
              value={zoneId}
              onChange={(e) => setZoneId(e.target.value)}
              style={{ width: "auto", minWidth: 180 }}
            >
              {byoc.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name} ({z.status})
                </option>
              ))}
            </select>
          ) : null}
          <input
            type="text"
            aria-label={t("byoc.aliasLocalLabel")}
            placeholder="hello"
            value={primaryLocal}
            onChange={(e) => setPrimaryLocal(e.target.value)}
            style={{ width: 120 }}
          />
          <button
            type="button"
            className="primary"
            disabled={busy || !canRunExpress}
            onClick={() => void handleExpressSetup()}
          >
            <IconSparkles size={15} />
            <span>{busy ? t("common.working") : t("byoc.expressBtn")}</span>
          </button>
        </div>

        <div className="row spread wrap" style={{ gap: 8 }}>
          <div className="seg" role="group" aria-label={t("byoc.tokenLabel")}>
            <button
              type="button"
              className={storageMode === "MANAGED" ? "active" : ""}
              onClick={() => setStorageMode("MANAGED")}
            >
              {t("byoc.modeManaged")}
            </button>
            <button
              type="button"
              className={storageMode === "EPHEMERAL" ? "active" : ""}
              onClick={() => setStorageMode("EPHEMERAL")}
            >
              {t("byoc.modeEphemeral")}
            </button>
          </div>
          {byoc?.connected ? (
            <button
              type="button"
              className="ghost small"
              disabled={busy}
              onClick={() => {
                setDisconnectError(null);
                setConfirmDisconnect(true);
              }}
            >
              {t("byoc.disconnectBtn")}
            </button>
          ) : null}
        </div>
      </div>

      {byoc?.capabilities?.length ? (
        <div className="row wrap" style={{ gap: 6, marginTop: 12 }}>
          {byoc.capabilities.map((cap) => (
            <span
              key={cap.capability}
              className={`pill ${cap.ok ? "ready" : "conflict"}`}
              title={cap.permission}
            >
              {cap.ok ? "✓" : "!"} {cap.capability}
            </span>
          ))}
        </div>
      ) : null}

      {steps && steps.length > 0 ? (
        <ul className="device-list" style={{ marginTop: 14 }}>
          {steps.map((st) => (
            <li key={st.id}>
              <span
                className={`pill ${
                  st.status === "failed"
                    ? "error"
                    : st.status === "blocked"
                      ? "conflict"
                      : "ready"
                }`}
              >
                {st.status}
              </span>
              <b>{st.label}</b>
              <span className="addr faint">{st.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <details className="fold" style={{ marginTop: 14 }}>
        <summary>{t("byoc.advancedManual")}</summary>
        <div className="fold-body stack" style={{ gap: 10 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <input
              type="text"
              aria-label={t("byoc.accountIdLabel")}
              placeholder={byoc?.cfAccountId ?? t("byoc.accountIdLabel")}
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              style={{ minWidth: 200 }}
            />
            <button
              type="button"
              className="small"
              disabled={busy || apiToken.trim().length < 20}
              onClick={() => void handleConnect()}
            >
              {t("byoc.connectBtn")}
            </button>
          </div>

          {byoc?.connected ? (
            <div className="stack" style={{ gap: 8 }}>
              <div className="row wrap" style={{ gap: 14 }}>
                <label className="row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={provisionInfra}
                    onChange={(e) => setProvisionInfra(e.target.checked)}
                  />
                  <span>{t("byoc.provisionInfra")}</span>
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={provisionDomain}
                    disabled={!zoneId}
                    onChange={(e) => setProvisionDomain(e.target.checked)}
                  />
                  <span>{t("byoc.provisionDomain")}</span>
                </label>
              </div>
              <button
                type="button"
                className="small"
                disabled={
                  busy ||
                  (!byoc.hasStoredToken && apiToken.trim().length < 20) ||
                  (!provisionInfra && !provisionDomain)
                }
                onClick={() => void handleProvision()}
              >
                {busy ? t("common.working") : t("byoc.provisionBtn")}
              </button>
            </div>
          ) : null}
        </div>
      </details>

      {banner ? (
        <div
          className={`banner ${banner.tone === "ok" ? "ok" : "error"}`}
          role={banner.tone === "error" ? "alert" : "status"}
          style={{ marginTop: 12 }}
        >
          {banner.text}
        </div>
      ) : null}

      {confirmDisconnect ? (
        <ConfirmDialog
          title={`${t("byoc.disconnectBtn")} Cloudflare?`}
          confirmLabel={t("byoc.disconnectBtn")}
          description={
            <>
              <div>
                Remove the stored Cloudflare API connection from this workspace? Your Cloudflare
                account resources (D1, R2, Worker, and DNS) will not be deleted.
              </div>
              {disconnectError ? (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={disconnectError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void handleDisconnect()}
          onClose={() => {
            setConfirmDisconnect(false);
            setDisconnectError(null);
          }}
        />
      ) : null}
    </div>
  );
}
