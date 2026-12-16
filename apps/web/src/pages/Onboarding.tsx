import { useEffect, useMemo, useState } from "react";
import type {
  ByocConnectionSummary,
  ByocExpressSetupResult,
  ByocStorageMode,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { t } from "../lib/i18n";
import { Link, navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import {
  IconCheckCircle,
  IconCloud,
  IconGlobe,
  IconKey,
  IconLock,
  IconShieldCheck,
  IconSparkles,
} from "../components/Icons";

type WizardStep = 1 | 2 | 3 | 4;

const REQUIRED_CAPS = new Set(["account", "zones", "d1", "workers", "dns", "email_routing"]);

/**
 * True 4-Step Isolated BYOC Onboarding Wizard.
 * Shows ONE clean step at a time with elevated cards, prominent CTAs, live permission diagnostics,
 * selectable Cloudflare domain cards, and instant handoff to the live Sovereign BYOC Mailbox.
 */
export function Onboarding({ onComplete }: { onComplete?: () => void }) {
  const session = useAsync(() => api.saasSession(), []);
  const guide = useAsync(() => api.cloudflareGuide(), []);

  const [step, setStep] = useState<WizardStep>(1);
  const [apiToken, setApiToken] = useState("");
  const [storageMode, setStorageMode] = useState<ByocStorageMode>("MANAGED");
  const [showGuide, setShowGuide] = useState(false);

  const [verifiedSummary, setVerifiedSummary] = useState<ByocConnectionSummary | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string>("");
  const [primaryLocal, setPrimaryLocal] = useState("hello");
  const [allowTakeover, setAllowTakeover] = useState(false);

  const [verifying, setVerifying] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployTick, setDeployTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ByocExpressSetupResult | null>(null);
  const [copiedAddr, setCopiedAddr] = useState(false);

  const activeSummary = verifiedSummary ?? session.data?.byoc ?? null;
  const zones = useMemo(() => activeSummary?.zones ?? [], [activeSummary]);

  // Auto-select the first active zone when zones appear
  useEffect(() => {
    if (!selectedZoneId && zones.length > 0) {
      const preferred = zones.find((z) => z.status === "active") ?? zones[0];
      if (preferred) setSelectedZoneId(preferred.id);
    }
  }, [zones, selectedZoneId]);

  // Subtle step progression indicator while Step 3 deployment runs
  useEffect(() => {
    if (!deploying) return;
    setDeployTick(0);
    const id = window.setInterval(() => {
      setDeployTick((prev) => (prev < 5 ? prev + 1 : prev));
    }, 1800);
    return () => window.clearInterval(id);
  }, [deploying]);

  const selectedZone = useMemo(
    () => zones.find((z) => z.id === selectedZoneId) ?? zones[0] ?? null,
    [zones, selectedZoneId],
  );

  const cleanLocal =
    primaryLocal.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
  const previewAddress = selectedZone ? `${cleanLocal}@${selectedZone.name}` : `${cleanLocal}@yourdomain.com`;
  const previewNodeUrl = selectedZone ? `https://mail.${selectedZone.name}` : "https://mail.yourdomain.com";

  const missingRequired = useMemo(() => {
    const caps = activeSummary?.capabilities ?? [];
    return caps.filter((c) => REQUIRED_CAPS.has(c.capability) && !c.ok);
  }, [activeSummary]);

  async function handleVerifyToken(e: React.FormEvent) {
    e.preventDefault();
    const token = apiToken.trim();
    if (token.length < 20) return;
    setVerifying(true);
    setError(null);
    try {
      const summary = await api.cloudflareConnect({
        apiToken: token,
        storageMode,
      });
      setVerifiedSummary(summary);
      session.reload();
      const firstActive = summary.zones.find((z) => z.status === "active") ?? summary.zones[0];
      if (firstActive) setSelectedZoneId(firstActive.id);

      const missing = summary.capabilities.filter((c) => REQUIRED_CAPS.has(c.capability) && !c.ok);
      if (missing.length === 0 && summary.zones.length > 0) {
        setStep(2);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setVerifying(false);
    }
  }

  async function handleDeploy() {
    setError(null);
    setResult(null);
    setStep(3);
    setDeploying(true);
    try {
      const res = await api.cloudflareExpressSetup({
        ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
        ...(selectedZone?.id ? { zoneId: selectedZone.id } : {}),
        primaryLocal: cleanLocal,
        storageMode,
        workerName: "mail-vault",
        attachCustomDomain: true,
        allowTakeover,
        sendTestEmail: true,
      });
      if (storageMode === "MANAGED") setApiToken("");
      setResult(res);
      session.reload();
      onComplete?.();
      if (res.status !== "FAILED") {
        setStep(4);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setDeploying(false);
    }
  }

  function handleCopyAddress(addr: string) {
    void navigator.clipboard?.writeText(addr).then(() => {
      setCopiedAddr(true);
      window.setTimeout(() => setCopiedAddr(false), 2000);
    });
  }

  const railSteps: Array<{ num: WizardStep; label: string }> = [
    { num: 1, label: t("onboard.step1") },
    { num: 2, label: t("onboard.step2") },
    { num: 3, label: t("onboard.step3") },
    { num: 4, label: t("onboard.step4") },
  ];

  const liveStages = [
    t("onboard.liveStage1"),
    t("onboard.liveStage2"),
    t("onboard.liveStage3"),
    t("onboard.liveStage4"),
    t("onboard.liveStage5"),
    t("onboard.liveStage6"),
  ];

  return (
    <div className="wizard-page">
      <div className="wizard-shell fade-in">
        {/* 4-Step Visual Progress Rail */}
        <nav className="wizard-rail" aria-label="Onboarding steps">
          {railSteps.map((rs) => {
            const isDone = step > rs.num || (step === 4 && rs.num === 4);
            const isActive = step === rs.num && !(step === 4 && rs.num === 4);
            return (
              <div
                key={rs.num}
                className={`wizard-rail-step${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
              >
                <span className="wizard-rail-num">
                  {isDone ? "✓" : rs.num}
                </span>
                <span>{rs.label}</span>
              </div>
            );
          })}
        </nav>

        {/* STEP 1: Connect & Verify Cloudflare Token */}
        {step === 1 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconSparkles size={13} />
                <span>{t("onboard.heroTag")}</span>
              </span>
              <h1>{t("onboard.step1Heading")}</h1>
              <p>{t("onboard.step1Sub")}</p>
            </div>

            {activeSummary?.connected && activeSummary.hasStoredToken && !apiToken ? (
              <div className="banner ok" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
                <div className="row" style={{ gap: 10 }}>
                  <IconCheckCircle size={18} />
                  <div>
                    <b>
                      {t("onboard.connectedAs", {
                        name: activeSummary.cfAccountName ?? activeSummary.cfAccountId ?? "Cloudflare",
                      })}
                    </b>
                    <div style={{ fontSize: 12.5, opacity: 0.9 }}>
                      {activeSummary.zones.length} zone(s) ({activeSummary.tokenHint ?? "Managed AES-256"})
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => setStep(2)}
                >
                  {t("onboard.continueToDomain")} →
                </button>
              </div>
            ) : null}

            {/* Prominent Create API Token shortcut bar */}
            <div className="wizard-token-bar">
              <div className="row" style={{ gap: 10 }}>
                <IconKey size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
                <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                  {t("onboard.openTokenPage")}
                </span>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setShowGuide((v) => !v)}
                >
                  {t("byoc.guideToggle")}
                </button>
                <a
                  href={guide.data?.dashboardUrl ?? "https://dash.cloudflare.com/profile/api-tokens"}
                  target="_blank"
                  rel="noreferrer"
                  className="btn small"
                  style={{
                    background: "var(--surface)",
                    borderColor: "var(--border)",
                    boxShadow: "var(--shadow-1)",
                    color: "var(--accent)",
                    fontWeight: 650,
                  }}
                >
                  Cloudflare Dashboard ↗
                </a>
              </div>
            </div>

            {showGuide && guide.data ? (
              <div className="card-subtle stack" style={{ gap: 10, fontSize: 13 }}>
                <div>
                  <b style={{ display: "block", marginBottom: 4 }}>{t("byoc.accountPerms")}:</b>
                  <ul style={{ margin: 0, paddingLeft: 18, color: "var(--muted)", lineHeight: 1.65 }}>
                    {guide.data.accountPermissions.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <b style={{ display: "block", marginBottom: 4 }}>{t("byoc.zonePerms")}:</b>
                  <ul style={{ margin: 0, paddingLeft: 18, color: "var(--muted)", lineHeight: 1.65 }}>
                    {guide.data.zonePermissions.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : null}

            <form onSubmit={(e) => void handleVerifyToken(e)} className="stack" style={{ gap: 20 }}>
              <div className="field">
                <label htmlFor="wizard-cf-token" style={{ fontWeight: 650, fontSize: 14 }}>
                  {t("byoc.tokenLabel")}
                </label>
                <input
                  id="wizard-cf-token"
                  className="wizard-input-lg"
                  type="password"
                  autoComplete="off"
                  placeholder="cf_... (40+ ký tự)"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                />
              </div>

              {/* 2 Elevated Selectable Security Mode Cards */}
              <div className="stack" style={{ gap: 8 }}>
                <label style={{ fontWeight: 650, fontSize: 14 }}>{t("onboard.tokenSecurity")}</label>
                <div className="choice-grid">
                  <button
                    type="button"
                    className={`choice-card${storageMode === "MANAGED" ? " is-selected" : ""}`}
                    onClick={() => setStorageMode("MANAGED")}
                  >
                    <div className="choice-card-top">
                      <span className="row" style={{ gap: 7 }}>
                        <IconShieldCheck size={16} style={{ color: "var(--accent)" }} />
                        <span>{t("onboard.modeManagedTitle")}</span>
                      </span>
                      {storageMode === "MANAGED" ? (
                        <IconCheckCircle size={17} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : null}
                    </div>
                    <p>{t("onboard.modeManagedDesc")}</p>
                  </button>

                  <button
                    type="button"
                    className={`choice-card${storageMode === "EPHEMERAL" ? " is-selected" : ""}`}
                    onClick={() => setStorageMode("EPHEMERAL")}
                  >
                    <div className="choice-card-top">
                      <span className="row" style={{ gap: 7 }}>
                        <IconLock size={16} style={{ color: "var(--muted)" }} />
                        <span>{t("onboard.modeEphemeralTitle")}</span>
                      </span>
                      {storageMode === "EPHEMERAL" ? (
                        <IconCheckCircle size={17} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      ) : null}
                    </div>
                    <p>{t("onboard.modeEphemeralDesc")}</p>
                  </button>
                </div>
              </div>

              {/* Capability Check Diagnostics (if verified and needs attention) */}
              {verifiedSummary && verifiedSummary.capabilities.length > 0 ? (
                <div className="card-subtle stack" style={{ gap: 10 }}>
                  <b style={{ fontSize: 13.5 }}>{t("onboard.capSummary")}</b>
                  <div className="cap-grid">
                    {verifiedSummary.capabilities.map((cap) => {
                      const req = REQUIRED_CAPS.has(cap.capability);
                      return (
                        <span
                          key={cap.capability}
                          className={`cap-chip ${cap.ok ? "is-ok" : req ? "is-missing" : ""}`}
                        >
                          <span>{cap.ok ? "✓" : req ? "!" : "○"}</span>
                          <span>{cap.capability}</span>
                        </span>
                      );
                    })}
                  </div>
                  {missingRequired.length > 0 ? (
                    <div className="banner warn">
                      {t("onboard.missingReqPerm", {
                        perms: missingRequired.map((c) => c.permission).join(", "),
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {error ? <div className="banner error">{error}</div> : null}

              <div className="wizard-actions">
                <Link to="/console/byoc" className="btn ghost">
                  {t("onboard.skipToConsole")}
                </Link>
                <button
                  type="submit"
                  className="primary wizard-cta"
                  disabled={verifying || apiToken.trim().length < 20}
                >
                  <IconCloud size={17} />
                  <span>{verifying ? t("onboard.verifying") : `${t("onboard.verifyBtn")} →`}</span>
                </button>
              </div>
            </form>
          </div>
        ) : null}

        {/* STEP 2: Choose Cloudflare Domain & Primary Mailbox */}
        {step === 2 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconGlobe size={13} />
                <span>{activeSummary?.cfAccountName ?? activeSummary?.cfAccountId ?? "Cloudflare"}</span>
              </span>
              <h1>{t("onboard.step2Heading")}</h1>
              <p>{t("onboard.step2Sub")}</p>
            </div>

            {zones.length === 0 ? (
              <div className="banner warn">{t("onboard.noZones")}</div>
            ) : (
              <div className="zone-grid" role="radiogroup" aria-label="Cloudflare domains">
                {zones.map((z) => {
                  const selected = z.id === selectedZone?.id;
                  return (
                    <button
                      key={z.id}
                      type="button"
                      className={`zone-card${selected ? " is-selected" : ""}`}
                      onClick={() => setSelectedZoneId(z.id)}
                    >
                      <div className="row spread" style={{ width: "100%" }}>
                        <b style={{ fontSize: 15 }}>{z.name}</b>
                        {selected ? (
                          <IconCheckCircle size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
                        ) : null}
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <span className={`pill ${z.status === "active" ? "ready" : "conflict"}`}>
                          {z.status}
                        </span>
                        <span className="faint" style={{ fontSize: 12 }}>
                          {z.type}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="field">
              <label htmlFor="wizard-local-part" style={{ fontWeight: 650, fontSize: 14 }}>
                {t("byoc.aliasLocalLabel")}
              </label>
              <div className="prefix-input-group">
                <input
                  id="wizard-local-part"
                  type="text"
                  placeholder="hello"
                  value={primaryLocal}
                  onChange={(e) => setPrimaryLocal(e.target.value)}
                />
                <span className="prefix-input-suffix">
                  @{selectedZone?.name ?? "domain.com"}
                </span>
              </div>
            </div>

            {/* Live Preview Summary Card */}
            <div className="card-subtle stack" style={{ gap: 8 }}>
              <div className="row spread wrap" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: 13 }}>{t("onboard.primaryAddressPreview")}</span>
                <code style={{ fontFamily: "var(--mono)", fontWeight: 700, color: "var(--accent)" }}>
                  {previewAddress}
                </code>
              </div>
              <div className="row spread wrap" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: 13 }}>{t("onboard.nodeUrlPreview")}</span>
                <code style={{ fontFamily: "var(--mono)", fontSize: 13 }}>{previewNodeUrl}</code>
              </div>
            </div>

            {/* Takeover Safety Toggle Card */}
            <label
              className="card-subtle row"
              style={{ gap: 12, alignItems: "flex-start", cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={allowTakeover}
                onChange={(e) => setAllowTakeover(e.target.checked)}
                style={{ width: 18, height: 18, marginTop: 2, flexShrink: 0 }}
              />
              <span className="stack" style={{ gap: 3 }}>
                <b style={{ fontSize: 13.5 }}>{t("onboard.takeoverLabel")}</b>
                <span className="muted" style={{ fontSize: 12.5, lineHeight: 1.45 }}>
                  {t("onboard.takeoverHint")}
                </span>
              </span>
            </label>

            {error ? <div className="banner error">{error}</div> : null}

            <div className="wizard-actions">
              <button type="button" className="ghost" onClick={() => setStep(1)}>
                ← {t("onboard.backBtn")}
              </button>
              <button
                type="button"
                className="primary wizard-cta"
                disabled={zones.length === 0 || deploying}
                onClick={() => void handleDeploy()}
              >
                <IconSparkles size={17} />
                <span>{t("onboard.deployBtn")} →</span>
              </button>
            </div>
          </div>
        ) : null}

        {/* STEP 3: Live Automated Cloudflare Infrastructure Pipeline */}
        {step === 3 ? (
          <div className="wizard-card">
            <div className="wizard-head">
              <span className="mkt-tag-pill">
                <IconCloud size={13} />
                <span>{selectedZone?.name ?? "Cloudflare BYOC"}</span>
              </span>
              <h1>{t("onboard.step3Heading")}</h1>
              <p>{t("onboard.step3Sub")}</p>
            </div>

            {deploying ? (
              <ul className="pipeline-list" aria-live="polite">
                {liveStages.map((label, idx) => {
                  const isDone = idx < deployTick;
                  const isRunning = idx === deployTick;
                  return (
                    <li
                      key={label}
                      className={`pipeline-item${isDone ? " is-done" : isRunning ? " is-running" : ""}`}
                    >
                      <span className="row" style={{ gap: 10 }}>
                        <span className="wizard-rail-num" style={{ width: 24, height: 24 }}>
                          {isDone ? "✓" : idx + 1}
                        </span>
                        <span style={{ fontWeight: isRunning ? 650 : 500 }}>{label}</span>
                      </span>
                      <span className={`pill ${isDone ? "ready" : isRunning ? "accent" : ""}`}>
                        {isDone ? "OK" : isRunning ? "..." : "—"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="stack" style={{ gap: 16 }}>
                {error ? <div className="banner error">{error}</div> : null}
                {result ? (
                  <ul className="pipeline-list">
                    {result.steps.map((st) => (
                      <li key={st.id} className="pipeline-item">
                        <div className="stack" style={{ gap: 2 }}>
                          <b>{st.label}</b>
                          <span className="muted" style={{ fontSize: 12.5 }}>{st.detail}</span>
                        </div>
                        <span
                          className={`pill ${
                            st.status === "failed"
                              ? "error"
                              : st.status === "blocked"
                                ? "conflict"
                                : st.status === "skipped"
                                  ? ""
                                  : "ready"
                          }`}
                        >
                          {st.status}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <div className="wizard-actions">
                  <button type="button" className="ghost" onClick={() => setStep(2)}>
                    ← {t("onboard.adjustConfig")}
                  </button>
                  <button
                    type="button"
                    className="primary wizard-cta"
                    onClick={() => void handleDeploy()}
                  >
                    {t("onboard.retryDeploy")}
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {/* STEP 4: Celebration & Instant Mailbox Launch */}
        {step === 4 && result ? (
          <div className="wizard-card">
            <div className="celebrate-banner">
              <div className="row" style={{ gap: 10, color: "var(--ok)" }}>
                <IconCheckCircle size={24} />
                <h1 style={{ fontSize: 22, margin: 0 }}>{t("onboard.step4Heading")}</h1>
              </div>
              <p className="muted" style={{ margin: 0, fontSize: 14.5 }}>
                {t("onboard.step4Sub", {
                  sec: Math.max(1, Math.round(result.durationMs / 1000)),
                })}
              </p>
            </div>

            {result.primaryAlias ? (
              <div className="copy-address-box">
                <div className="stack" style={{ gap: 2 }}>
                  <span className="faint" style={{ fontSize: 12 }}>{t("onboard.primaryAddressPreview")}</span>
                  <code>{result.primaryAlias}</code>
                </div>
                <button
                  type="button"
                  className="tonal"
                  onClick={() => handleCopyAddress(result.primaryAlias!)}
                >
                  {copiedAddr ? t("onboard.copiedAddress") : t("onboard.copyAddress")}
                </button>
              </div>
            ) : null}

            {/* Prominent Primary & Secondary Launch Actions */}
            <div className="row wrap" style={{ gap: 12 }}>
              {storageMode === "MANAGED" && result.d1DatabaseId ? (
                <button
                  type="button"
                  className="primary wizard-cta"
                  onClick={() => navigate("/inbox")}
                >
                  <IconSparkles size={17} />
                  <span>{t("onboard.openInboxNow")} →</span>
                </button>
              ) : null}
              {result.mailboxUrl ? (
                <a
                  href={result.mailboxUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={`btn ${storageMode === "EPHEMERAL" ? "primary wizard-cta" : ""}`}
                  style={{ minHeight: 48, padding: "0 22px" }}
                >
                  {t("onboard.openStandaloneNode")} ↗
                </a>
              ) : null}
              <Link to="/console/byoc" className="btn ghost">
                {t("console.title")}
              </Link>
            </div>

            {/* Clean Provisioning Receipt */}
            <div className="stack" style={{ gap: 10 }}>
              <b style={{ fontSize: 13.5 }}>{t("onboard.receiptTitle")}</b>
              <ul className="pipeline-list">
                {result.steps.map((st) => (
                  <li
                    key={st.id}
                    className={`pipeline-item${
                      st.status === "created" || st.status === "existing" || st.status === "ok"
                        ? " is-done"
                        : ""
                    }`}
                  >
                    <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                      <b style={{ fontSize: 13.5 }}>{st.label}</b>
                      <span className="muted" style={{ fontSize: 12.5, wordBreak: "break-word" }}>
                        {st.detail}
                      </span>
                    </div>
                    <span
                      className={`pill ${
                        st.status === "failed"
                          ? "error"
                          : st.status === "blocked"
                            ? "conflict"
                            : st.status === "skipped"
                              ? ""
                              : "ready"
                      }`}
                    >
                      {st.status}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
