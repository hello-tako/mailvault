import { useEffect, useState } from "react";
import type {
  ByocConnectionSummary,
  ByocExpressSetupResult,
  ByocProvisionStep,
  ByocStorageMode,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t, useLang } from "../lib/i18n";
import { useAsync } from "../lib/useAsync";
import { IconCheckCircle, IconCloud, IconEye, IconEyeOff, IconKey, IconSparkles } from "./Icons";
import { ConfirmDialog, CopyButton, EntitlementErrorBanner, ErrorBanner, Loading } from "./ui";

type Banner = { tone: "ok" | "warn" | "error"; text: string } | null;

const REQUIRED_CAPS = new Set(["account", "zones", "d1", "workers", "dns", "email_routing"]);

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeCustomDomainUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  return isSafeHttpUrl(candidate) ? candidate : null;
}

function getMissingRequired(summary: ByocConnectionSummary | null | undefined): string[] {
  if (!summary) return [];
  const out = new Set<string>();
  for (const item of summary.missingRequired ?? []) {
    const clean = item.trim();
    if (clean) out.add(clean);
  }
  for (const cap of summary.capabilities ?? []) {
    const req = cap.required ?? REQUIRED_CAPS.has(cap.capability);
    if (req && !cap.ok) out.add(cap.permission || cap.capability);
  }
  return Array.from(out);
}

export function ByocCloudCard({ onChanged }: { onChanged?: () => void } = {}) {
  const activeLang = useLang();
  const tr = (enText: string, viText: string) => (activeLang === "vi" ? viText : enText);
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
  } = useAsync(() => api.cloudflareGuide(activeLang), [activeLang]);

  const [showGuide, setShowGuide] = useState(false);
  const [tokenScope, setTokenScope] = useState<"user" | "account">("user");
  const [tokenPreset, setTokenPreset] = useState<"free" | "full">("full");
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
  const [oneTimeAccessKey, setOneTimeAccessKey] = useState<string | null>(null);
  const [showAccessKey, setShowAccessKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [connectMissing, setConnectMissing] = useState<string[]>([]);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);

  const byoc = session?.byoc ?? null;
  const sessionMissing = getMissingRequired(byoc);
  const missingRequired = connectMissing.length > 0 ? connectMissing : sessionMissing;
  const isConnectionBroken = Boolean(byoc?.saved === false || missingRequired.length > 0);
  const oauthEnabled = Boolean(session?.cloudflareOAuthEnabled || guide?.oauthAvailable);
  const templateCandidate = guide?.templates?.[tokenScope]?.[tokenPreset];
  const templateUrl = isSafeHttpUrl(templateCandidate)
    ? templateCandidate
    : isSafeHttpUrl(guide?.dashboardUrl)
      ? guide.dashboardUrl
      : null;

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
    setActionError(null);
    setSteps(null);
    setExpressResult(null);
    setOneTimeAccessKey(null);
    setShowAccessKey(false);
    const startedAt = Date.now();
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
        resumable: true,
        lang: activeLang === "vi" ? "vi" : "en",
      });
      const actualMode = res.storageMode ?? storageMode;
      if (actualMode === "MANAGED") {
        setApiToken("");
      }
      let finalResult: ByocExpressSetupResult = res;
      setExpressResult(res);
      setSteps(res.steps);
      const initialKey =
        res.oneTimeAccessKey ??
        (typeof res.resources?.oneTimeAccessKey === "string" ? res.resources.oneTimeAccessKey : null);
      if (initialKey) setOneTimeAccessKey(initialKey);

      if (res.status === "RUNNING" && res.deploymentId) {
        const ephemeralToken = actualMode === "EPHEMERAL" && cleanToken ? cleanToken : undefined;
        for (let i = 0; i < 40; i++) {
          const stepRes = await api.cloudflareRunDeploymentStep(
            res.deploymentId,
            ephemeralToken ? { apiToken: ephemeralToken } : {},
          );
          setSteps(stepRes.steps);
          const stepKey =
            stepRes.result?.oneTimeAccessKey ??
            (typeof stepRes.resources?.oneTimeAccessKey === "string"
              ? stepRes.resources.oneTimeAccessKey
              : null);
          if (stepKey) setOneTimeAccessKey(stepKey);
          if (stepRes.result) {
            finalResult = stepRes.result;
            setExpressResult(stepRes.result);
          } else {
            finalResult = {
              ...finalResult,
              status: stepRes.status,
              steps: stepRes.steps,
              resources: stepRes.resources,
              durationMs: Date.now() - startedAt,
            };
          }
          if (stepRes.done) break;
        }
      }

      const elapsedSec = Math.max(1, Math.round((finalResult.durationMs || Date.now() - startedAt) / 1000));
      setBanner({
        tone:
          finalResult.status === "FAILED"
            ? "error"
            : finalResult.status === "PARTIAL"
              ? "warn"
              : "ok",
        text: t("byoc.expressDone", {
          status: finalResult.status,
          sec: elapsedSec,
        }),
      });
      reloadSession();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleConnect() {
    if (!apiToken.trim()) return;
    setBusy(true);
    setBanner(null);
    setActionError(null);
    setConnectMissing([]);
    try {
      const summary = await api.cloudflareConnect({
        apiToken: apiToken.trim(),
        accountId: accountId.trim() || undefined,
        storageMode,
      });
      const missing = getMissingRequired(summary);
      if (summary.saved === false || missing.length > 0) {
        setConnectMissing(missing);
        setBanner({
          tone: "error",
          text:
            missing.length > 0
              ? t("onboard.missingReqPerm", { perms: missing.join(", ") })
              : tr(
                  "Cloudflare token was not saved because required permissions could not be verified.",
                  "Cloudflare token chưa được lưu vì không xác minh được quyền bắt buộc.",
                ),
        });
        reloadSession();
        return;
      }
      const actualMode = summary.storageMode ?? storageMode;
      setStorageMode(actualMode);
      if (actualMode === "MANAGED") {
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
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    if (busy) return;
    setBusy(true);
    setDisconnectError(null);
    setBanner(null);
    setActionError(null);
    try {
      await api.cloudflareDisconnect();
      setSteps(null);
      setExpressResult(null);
      setOneTimeAccessKey(null);
      setConnectMissing([]);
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
    setActionError(null);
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
      const resKey =
        typeof report.resources?.oneTimeAccessKey === "string"
          ? report.resources.oneTimeAccessKey
          : null;
      if (resKey) setOneTimeAccessKey(resKey);
      setBanner({
        tone: report.status === "FAILED" ? "error" : "ok",
        text: t("byoc.provisionDone", { status: report.status }),
      });
      reloadSession();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

      const canRunExpress =
        apiToken.trim().length >= 20 ||
        Boolean(byoc?.connected && byoc.hasStoredToken && !isConnectionBroken);

  return (
    <div className="card mt">
      <div className="row spread wrap" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <IconCloud size={20} style={{ color: "var(--accent)" }} />
          <h2 style={{ margin: 0 }}>{t("byoc.expressTitle")}</h2>
        </div>
        {sessionLoading && !session ? (
          <span className="pill neutral">{t("common.loading")}</span>
        ) : byoc?.connected && !isConnectionBroken ? (
          <span className="pill ready">
            {t("byoc.connectedTo", {
              account: byoc.cfAccountName || byoc.cfAccountId || "Cloudflare",
            })}
          </span>
        ) : byoc?.connected && isConnectionBroken ? (
          <span className="pill error">{tr("Missing permissions", "Thiếu quyền")}</span>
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

      {isConnectionBroken && (!banner || banner.tone !== "error") ? (
        <div className="banner error" role="alert" style={{ marginBottom: 12 }}>
          {missingRequired.length > 0
            ? t("onboard.missingReqPerm", { perms: missingRequired.join(", ") })
            : tr(
                "Cloudflare token is missing required permissions and could not be saved.",
                "Cloudflare token thiếu quyền bắt buộc và chưa thể lưu.",
              )}
        </div>
      ) : null}

      {expressResult?.mailboxUrl || expressResult?.workersDevUrl ? (
        <div className={`banner ${expressResult.status === "PARTIAL" ? "warn" : "ok"}`} style={{ marginBottom: 14 }}>
          <div className="row spread wrap" style={{ gap: 10, width: "100%" }}>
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
              {expressResult.workersDevUrl ? (
                <span className="row wrap" style={{ gap: 6, fontSize: 12.5 }}>
                  <span className="muted">{tr("Fallback:", "Dự phòng:")}</span>
                  <code className="addr">{expressResult.workersDevUrl}</code>
                  <CopyButton text={expressResult.workersDevUrl} small />
                </span>
              ) : null}
            </div>
            {isSafeHttpUrl(expressResult.mailboxUrl ?? expressResult.workersDevUrl) ? (
              <a
                href={(expressResult.mailboxUrl ?? expressResult.workersDevUrl)!}
                target="_blank"
                rel="noopener noreferrer"
                className="button primary small"
              >
                {t("byoc.openSovereignBtn")} ↗
              </a>
            ) : null}
          </div>
        </div>
      ) : null}

      {oneTimeAccessKey ? (
        <div
          className="banner stack"
          role="status"
          style={{ gap: 8, marginBottom: 14, flexDirection: "column", alignItems: "stretch" }}
        >
          <div className="row spread wrap" style={{ gap: 8 }}>
            <b className="row" style={{ gap: 6 }}>
              <IconKey size={15} />
              <span>{t("byoc.accessKeyTitle")}</span>
            </b>
            <div className="row wrap" style={{ gap: 6 }}>
              <button
                type="button"
                className="ghost small"
                onClick={() => setShowAccessKey((v) => !v)}
              >
                {showAccessKey ? t("auth.hidePassword") : t("auth.showPassword")}
              </button>
              <CopyButton text={oneTimeAccessKey} small />
            </div>
          </div>
          <code className="mono-box" style={{ wordBreak: "break-all" }}>
            {showAccessKey ? oneTimeAccessKey : "•".repeat(Math.min(32, oneTimeAccessKey.length))}
          </code>
          <span className="faint" style={{ fontSize: 12.5 }}>
            {t("byoc.accessKeyHint")}
          </span>
        </div>
      ) : null}

      {byoc?.connected && (byoc.customDomain || byoc.workersDevUrl) ? (
        <div className="card-subtle stack" style={{ gap: 6, marginBottom: 12, fontSize: 13 }}>
          {normalizeCustomDomainUrl(byoc.customDomain) ? (
            <div className="row spread wrap" style={{ gap: 8 }}>
              <span className="row wrap" style={{ gap: 6 }}>
                <span className="muted">{tr("Custom domain:", "Tên miền riêng:")}</span>
                <a
                  href={normalizeCustomDomainUrl(byoc.customDomain)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="addr"
                >
                  {byoc.customDomain} ↗
                </a>
              </span>
              <CopyButton text={normalizeCustomDomainUrl(byoc.customDomain)!} small />
            </div>
          ) : null}
          {isSafeHttpUrl(byoc.workersDevUrl) ? (
            <div className="row spread wrap" style={{ gap: 8 }}>
              <span className="row wrap" style={{ gap: 6 }}>
                <span className="muted">{tr("Fallback (workers.dev):", "Dự phòng (workers.dev):")}</span>
                <a
                  href={byoc.workersDevUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="addr"
                >
                  {byoc.workersDevUrl} ↗
                </a>
              </span>
              <CopyButton text={byoc.workersDevUrl} small />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="stack" style={{ gap: 8, marginBottom: 12 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          {oauthEnabled ? (
            <a href={api.cloudflareOAuthStartUrl("/console/byoc")} className="btn primary small">
              <IconCloud size={15} />
              <span>{tr("Connect with Cloudflare", "Kết nối với Cloudflare")}</span>
            </a>
          ) : null}
          {templateUrl ? (
            <a
              href={templateUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn tonal small"
            >
              {tr("Open pre-filled token template", "Mở mẫu token điền sẵn")} ↗
            </a>
          ) : null}
          <button
            type="button"
            className="ghost small"
            aria-expanded={showGuide}
            onClick={() => setShowGuide((v) => !v)}
          >
            {showGuide ? "▾" : "▸"} {t("byoc.guideToggle")}
          </button>
        </div>
        {guide ? (
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="seg" role="group" aria-label={tr("Token scope", "Phạm vi token")}>
              <button
                type="button"
                className={tokenScope === "user" ? "active" : ""}
                aria-pressed={tokenScope === "user"}
                onClick={() => setTokenScope("user")}
              >
                {tr("User Token", "Token người dùng")}
              </button>
              <button
                type="button"
                className={tokenScope === "account" ? "active" : ""}
                aria-pressed={tokenScope === "account"}
                onClick={() => setTokenScope("account")}
              >
                {tr("Account Token", "Token tài khoản")}
              </button>
            </div>
            <div className="seg" role="group" aria-label={tr("Permission preset", "Gói quyền")}>
              <button
                type="button"
                className={tokenPreset === "free" ? "active" : ""}
                aria-pressed={tokenPreset === "free"}
                onClick={() => setTokenPreset("free")}
              >
                {tr("Free (Minimal)", "Miễn phí (Tối thiểu)")}
              </button>
              <button
                type="button"
                className={tokenPreset === "full" ? "active" : ""}
                aria-pressed={tokenPreset === "full"}
                onClick={() => setTokenPreset("full")}
              >
                {tr("Full (with R2 & Sending)", "Đầy đủ (R2 & Gửi mail)")}
              </button>
            </div>
          </div>
        ) : guideLoading ? (
          <Loading />
        ) : guideError ? (
          <ErrorBanner message={guideError} />
        ) : null}
        {showGuide ? (
          guideLoading && !guide ? (
            <div style={{ marginTop: 4 }}>
              <Loading />
            </div>
          ) : guideError ? (
            <div style={{ marginTop: 4 }}>
              <ErrorBanner message={guideError} />
            </div>
          ) : guide ? (
            <div
              className="banner"
              style={{ marginTop: 4, flexDirection: "column", alignItems: "stretch", gap: 6 }}
            >
              <div>
                <a href={templateUrl ?? guide.dashboardUrl} target="_blank" rel="noopener noreferrer">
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
              aria-pressed={storageMode === "MANAGED"}
              onClick={() => setStorageMode("MANAGED")}
            >
              {t("byoc.modeManaged")}
            </button>
            <button
              type="button"
              className={storageMode === "EPHEMERAL" ? "active" : ""}
              aria-pressed={storageMode === "EPHEMERAL"}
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

      {actionError ? (
        <div style={{ marginTop: 12 }}>
          <EntitlementErrorBanner error={actionError} />
        </div>
      ) : null}

      {banner ? (
        <div
          className={`banner ${banner.tone}`}
          role={banner.tone === "ok" ? "status" : "alert"}
          style={{ marginTop: 12 }}
        >
          {banner.text}
        </div>
      ) : null}

      {confirmDisconnect ? (
        <ConfirmDialog
          title={t("byoc.disconnectTitle")}
          confirmLabel={t("byoc.disconnectBtn")}
          description={
            <>
              <div>{t("byoc.disconnectBody")}</div>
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
