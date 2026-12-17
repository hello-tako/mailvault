import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { SAAS_PLAN_CATALOG, SAAS_PLAN_ORDER } from "@mailvault/shared/constants";
import type {
  BillingInvoice,
  ByocProvisioningEventView,
  PlanEntitlements,
  SaasSessionView,
  WorkspaceRole,
} from "@mailvault/shared";
import { api, ApiClientError, type CheckoutProvider } from "../lib/api";
import { formatVnd, relativeTime } from "../lib/format";
import { copyText } from "../lib/clipboard";
import { lang, t } from "../lib/i18n";
import { registerPasskey, removePasskey } from "../lib/passkeys";
import { Link, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { ByocCloudCard } from "../components/ByocCloudCard";
import { AiEngineCard } from "../components/AiEngineCard";
import { EcosystemSuiteCard } from "../components/EcosystemSuiteCard";
import { PricingCard } from "../components/PricingCard";
import {
  IconAlias,
  IconCloud,
  IconCreditCard,
  IconEye,
  IconEyeOff,
  IconGauge,
  IconGlobe,
  IconShieldCheck,
  IconSliders,
  IconSparkles,
  IconUsers,
} from "../components/Icons";
import { ConfirmDialog, CopyButton, ErrorBanner, Loading, SkeletonCards } from "../components/ui";

const Domains = lazy(() => import("./Domains").then((m) => ({ default: m.Domains })));
const Aliases = lazy(() => import("./Aliases").then((m) => ({ default: m.Aliases })));
const Contacts = lazy(() => import("./Contacts").then((m) => ({ default: m.Contacts })));

export type ConsoleSection =
  | "overview"
  | "byoc"
  | "billing"
  | "team"
  | "ai"
  | "security"
  | "domains"
  | "aliases"
  | "contacts";

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function isAllowedCheckoutUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "dodopayments.com" || host.endsWith(".dodopayments.com");
  } catch {
    return false;
  }
}

function ConsoleOverview({
  session,
  controlPlaneOnly,
}: {
  session: SaasSessionView | null;
  controlPlaneOnly: boolean;
}) {
  const billing = useAsync(() => api.billingStatus(), []);
  const fleet = useAsync(() => api.fleetStatus(), []);
  const byoc = session?.byoc;

  return (
    <div className="page stack" style={{ gap: 20 }}>
      <div className="page-head">
        <div>
          <h1>{t("console.overviewTitle")}</h1>
          <p>{session?.workspace?.name ?? t("console.workspaceDefault")}</p>
        </div>
        <Link to="/onboarding" className="btn primary small">
          <IconSparkles size={14} />
          <span>{t("console.launch60s")}</span>
        </Link>
      </div>

      {billing.error ? <ErrorBanner message={billing.error} /> : null}
      {fleet.error ? <ErrorBanner message={fleet.error} /> : null}

      {billing.loading && fleet.loading && !billing.data && !fleet.data ? (
        <SkeletonCards count={4} />
      ) : (
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiPlan")}</span>
          {billing.loading && !billing.data ? (
            <Loading />
          ) : billing.error && !billing.data ? (
            <>
              <span className="kpi-value">{t("common.dash")}</span>
              <span className="pill error" style={{ width: "fit-content" }}>
                {t("status.error")}
              </span>
            </>
          ) : (
            <>
              <span className="kpi-value">
                {billing.data?.effectivePlan ?? billing.data?.plan ?? t("common.dash")}
              </span>
              {billing.data ? (
                <span className="pill ready" style={{ width: "fit-content" }}>
                  {billing.data.isSelfHostedExempt
                    ? t("billing.selfHostedBadge")
                    : billing.data.status}
                </span>
              ) : null}
            </>
          )}
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiByoc")}</span>
          {!session ? (
            <span className="kpi-value" style={{ fontSize: 20 }}>{t("common.dash")}</span>
          ) : (
            <>
              <span className="kpi-value" style={{ fontSize: 20 }}>
                {byoc?.connected ? t("console.connected") : t("console.notReady")}
              </span>
              <span className="faint" style={{ fontSize: 12.5 }}>
                {byoc?.zones?.length
                  ? t(byoc.zones.length === 1 ? "console.zonesCount" : "console.zonesCountPlural", {
                      n: byoc.zones.length,
                    })
                  : t("console.connectHint")}
              </span>
            </>
          )}
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiNode")}</span>
          {fleet.loading && !fleet.data ? (
            <Loading />
          ) : fleet.error && !fleet.data ? (
            <>
              <span className="kpi-value" style={{ fontSize: 20 }}>{t("common.dash")}</span>
              <span className="faint" style={{ fontSize: 12.5 }}>{t("status.error")}</span>
            </>
          ) : (
            <>
              <span className="kpi-value" style={{ fontSize: 20 }}>
                {fleet.data?.node?.currentVersion ? `v${fleet.data.node.currentVersion}` : t("common.dash")}
              </span>
              <span className="faint" style={{ fontSize: 12.5 }}>
                {fleet.data?.node?.customDomain ?? t("console.noNodeYet")}
              </span>
            </>
          )}
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiQuota")}</span>
          {billing.loading && !billing.data ? (
            <Loading />
          ) : billing.error && !billing.data ? (
            <>
              <span className="kpi-value" style={{ fontSize: 20 }}>{t("common.dash")}</span>
              <span className="faint" style={{ fontSize: 12.5 }}>{t("status.error")}</span>
            </>
          ) : billing.data ? (
            <>
              <span className="kpi-value" style={{ fontSize: 20 }}>
                {t("console.perDay", { n: billing.data.entitlements.sendsPerDayLimit })}
              </span>
              <span className="faint" style={{ fontSize: 12.5 }}>
                {t(
                  billing.data.entitlements.domainsLimit === 1
                    ? "console.domainsCount"
                    : "console.domainsCountPlural",
                  { n: billing.data.entitlements.domainsLimit },
                )}
              </span>
            </>
          ) : (
            <span className="kpi-value" style={{ fontSize: 20 }}>{t("common.dash")}</span>
          )}
        </div>
      </div>
      )}

      <div className="console-tiles">
        <Link to="/console/byoc" className="console-tile">
          <span className="console-tile-icon"><IconCloud size={20} /></span>
          <div>
            <b>{t("console.navByoc")}</b>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileByocDesc")}</p>
          </div>
        </Link>
        <Link to="/console/billing" className="console-tile">
          <span className="console-tile-icon"><IconCreditCard size={20} /></span>
          <div>
            <b>{t("console.navBilling")}</b>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileBillingDesc")}</p>
          </div>
        </Link>
        <Link to="/console/team" className="console-tile">
          <span className="console-tile-icon"><IconUsers size={20} /></span>
          <div>
            <b>{t("console.navTeam")}</b>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileTeamDesc")}</p>
          </div>
        </Link>
        <Link to="/console/ai" className="console-tile">
          <span className="console-tile-icon"><IconSparkles size={20} /></span>
          <div>
            <b>{t("console.navAi")}</b>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileAiDesc")}</p>
          </div>
        </Link>
        {!controlPlaneOnly ? (
          <>
            <Link to="/console/domains" className="console-tile">
              <span className="console-tile-icon"><IconGlobe size={20} /></span>
              <div>
                <b>{t("nav.domains")}</b>
                <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileDomainsDesc")}</p>
              </div>
            </Link>
            <Link to="/console/aliases" className="console-tile">
              <span className="console-tile-icon"><IconAlias size={20} /></span>
              <div>
                <b>{t("nav.aliases")}</b>
                <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.tileAliasesDesc")}</p>
              </div>
            </Link>
          </>
        ) : null}
      </div>
    </div>
  );
}

function ConsoleByoc({
  session,
  isOperator,
  onSessionRefresh,
}: {
  session: SaasSessionView | null;
  isOperator: boolean;
  onSessionRefresh?: () => void;
}) {
  const isVi = lang() === "vi";
  const tr = (enText: string, viText: string) => (isVi ? viText : enText);
  const domains = useAsync(() => api.cloudflareDomains(), []);
  const deployments = useAsync(() => api.cloudflareDeployments(), []);
  const fleet = useAsync(() => api.fleetStatus(), []);
  const [events, setEvents] = useState<ByocProvisioningEventView[]>([]);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const eventsMountedRef = useRef(true);
  useEffect(() => {
    eventsMountedRef.current = true;
    return () => {
      eventsMountedRef.current = false;
    };
  }, []);

  async function loadEvents() {
    setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await api.cloudflareEvents(25);
      if (!eventsMountedRef.current) return;
      setEvents(res.items ?? []);
      setEventsLoaded(true);
    } catch (e) {
      if (!eventsMountedRef.current) return;
      setEventsError(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      if (eventsMountedRef.current) setEventsLoading(false);
    }
  }

  function statusPillTone(raw: string | null | undefined): string {
    const val = (raw ?? "").trim().toLowerCase();
    if (val === "active" || val === "ready" || val === "enabled" || val === "verified" || val === "succeeded" || val === "ok") {
      return "ready";
    }
    if (val === "failed" || val === "error" || val === "deleted") return "error";
    if (val === "conflict" || val === "blocked" || val === "pending" || val === "partial" || val === "provisioning") {
      return "conflict";
    }
    return "neutral";
  }

  function toSafeHttpsUrl(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(candidate);
      return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
    } catch {
      return null;
    }
  }

  const byocConnected = Boolean(session?.byoc?.connected);
  const [workerName, setWorkerName] = useState("mail-vault");
  const [customDomain, setCustomDomain] = useState("");
  const [releaseVer, setReleaseVer] = useState("2.2.0");
  const [releaseNotes, setReleaseNotes] = useState("Sovereign BYOC Worker update");
  const [releaseSource, setReleaseSource] = useState("");
  const [releaseFileName, setReleaseFileName] = useState("");
  const [rolloutVer, setRolloutVer] = useState("");
  const [confirmLiveRollout, setConfirmLiveRollout] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [warn, setWarn] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function deployBundle() {
    setBusy(true);
    setErr(null);
    setNotice(null);
    setWarn(null);
    try {
      const res = await api.fleetDeploy({
        workerName: workerName.trim() || "mail-vault",
        ...(customDomain.trim() ? { customDomain: customDomain.trim() } : {}),
      });
      setNotice(t("billing.fleetDeployed", { version: res.version }));
      if (res.customDomainError) {
        setWarn(t("cloud.customDomainWarning", { err: res.customDomainError }));
      }
      fleet.reload();
      domains.reload();
      if (eventsLoaded) void loadEvents();
      onSessionRefresh?.();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleReleaseFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      setReleaseSource("");
      setReleaseFileName("");
      return;
    }
    try {
      const text = await file.text();
      setReleaseSource(text);
      setReleaseFileName(file.name);
      setErr(null);
    } catch {
      setErr(t("common.error"));
    }
  }

  async function publishRelease(e: React.FormEvent) {
    e.preventDefault();
    if (!releaseVer.trim()) return;
    if (
      releaseSource.trim().length < 200 ||
      !releaseSource.includes("fetch") ||
      !releaseSource.includes("email") ||
      !releaseSource.includes("OWNER_ACCESS_KEY")
    ) {
      setErr(t("cloud.releaseFileRequired"));
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const rel = await api.fleetPublishRelease({
        version: releaseVer.trim(),
        channel: "stable",
        scriptSource: releaseSource,
        changelog: releaseNotes.trim() || undefined,
      });
      setRolloutVer(rel.version);
      setReleaseSource("");
      setReleaseFileName("");
      setNotice(t("cloud.publishedOk", { version: rel.version }));
      fleet.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function runRollout(dryRun: boolean) {
    const targetVersion = rolloutVer.trim() || fleet.data?.releases?.[0]?.version || "";
    if (!targetVersion) return;
    setBusy(true);
    setErr(null);
    try {
      const out = await api.fleetRollout({ targetVersion, batchSize: 20, dryRun });
      setNotice(
        t("cloud.rolloutDone", {
          version: out.targetVersion,
          upgraded: out.upgraded.length,
          failed: out.failed.length,
          candidates: out.candidates,
        }),
      );
      fleet.reload();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div className="page-head">
        <div>
          <h1>{t("console.navByoc")}</h1>
          <p>{t("console.tileByocDesc")}</p>
        </div>
      </div>

      {notice ? <div className="banner ok">{notice}</div> : null}
      {warn ? <div className="banner">{warn}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      <ByocCloudCard
        onChanged={() => {
          domains.reload();
          deployments.reload();
          fleet.reload();
          if (eventsLoaded) void loadEvents();
          onSessionRefresh?.();
        }}
      />

      {byocConnected || domains.loading || domains.error || (domains.data?.items?.length ?? 0) > 0 ? (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <h2 style={{ fontSize: 17, margin: 0 }}>
              {tr("Connected Domains", "Tên miền đã kết nối")}
            </h2>
            {byocConnected ? (
              <Link to="/onboarding" className="btn primary small">
                {tr("+ Add domain", "+ Thêm tên miền")}
              </Link>
            ) : null}
          </div>

          {domains.loading && !domains.data ? (
            <Loading />
          ) : domains.error ? (
            <div className="row spread wrap" style={{ gap: 8 }}>
              <ErrorBanner message={domains.error} />
              <button type="button" className="small ghost" onClick={() => domains.reload()}>
                {t("common.retry")}
              </button>
            </div>
          ) : (domains.data?.items?.length ?? 0) === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
              {tr(
                "No BYOC domains provisioned yet. Add a domain to deploy mail routing and DNS records.",
                "Chưa có tên miền BYOC nào được cấp phát. Hãy thêm tên miền để triển khai định tuyến mail và DNS.",
              )}
            </p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t("console.colDomain")}</th>
                    <th>{tr("Primary alias", "Địa chỉ chính")}</th>
                    <th>{tr("Mail", "Nhận mail")}</th>
                    <th>{tr("Sending", "Gửi mail")}</th>
                    <th>{tr("Endpoint", "Điểm truy cập")}</th>
                  </tr>
                </thead>
                <tbody>
                  {domains.data!.items.map((dom) => {
                    const customUrl = toSafeHttpsUrl(dom.customDomain);
                    const fallbackUrl = toSafeHttpsUrl(dom.workersDevUrl);
                    return (
                      <tr key={dom.id}>
                        <td>
                          <div className="row wrap" style={{ gap: 6 }}>
                            <b>{dom.name}</b>
                            <span className={`pill ${statusPillTone(dom.zoneStatus)}`}>
                              {dom.zoneStatus}
                            </span>
                          </div>
                        </td>
                        <td className="addr">{dom.primaryAlias ?? "-"}</td>
                        <td>
                          <span className={`pill ${statusPillTone(dom.mailStatus)}`}>
                            {dom.mailStatus}
                          </span>
                        </td>
                        <td>
                          <span className={`pill ${statusPillTone(dom.sendingStatus)}`}>
                            {dom.sendingStatus}
                          </span>
                        </td>
                        <td>
                          <div className="stack" style={{ gap: 3 }}>
                            {customUrl ? (
                              <a
                                href={customUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="addr"
                              >
                                {dom.customDomain} ↗
                              </a>
                            ) : null}
                            {fallbackUrl ? (
                              <a
                                href={fallbackUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="addr faint"
                                style={{ fontSize: 12 }}
                              >
                                {dom.workersDevUrl} ↗
                              </a>
                            ) : null}
                            {!customUrl && !fallbackUrl ? <span className="faint">-</span> : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      <div className="card stack">
        <div className="row spread wrap">
          <h2 style={{ fontSize: 17 }}>{t("billing.fleetTitle")}</h2>
          {fleet.data?.node ? (
            <span className="pill ready">
              {fleet.data.node.workerName} v{fleet.data.node.currentVersion ?? "—"}
            </span>
          ) : null}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <input
            aria-label="Worker name"
            value={workerName}
            onChange={(e) => setWorkerName(e.target.value)}
            placeholder="mail-vault"
            style={{ flex: "1 1 160px", maxWidth: 220 }}
          />
          <input
            aria-label="Custom domain"
            value={customDomain}
            onChange={(e) => setCustomDomain(e.target.value)}
            placeholder="mail.yourdomain.com"
            style={{ flex: "1 1 220px", maxWidth: 300 }}
          />
          <button type="button" className="primary small" disabled={busy} onClick={() => void deployBundle()}>
            {t("billing.fleetBtn")}
          </button>
        </div>
      </div>

      {(deployments.data?.items?.length ?? 0) > 0 ? (
        <div className="card">
          <h2 style={{ fontSize: 17, marginBottom: 12 }}>{t("cloud.deploymentsTitle")}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("console.colAccount")}</th>
                  <th>{t("console.colDomain")}</th>
                  <th>{t("console.colStatus")}</th>
                  <th>{t("console.colStarted")}</th>
                </tr>
              </thead>
              <tbody>
                {deployments.data!.items.slice(0, 8).map((dep) => (
                  <tr key={dep.id}>
                    <td className="addr">{dep.cfAccountId}</td>
                    <td>{dep.targetDomain ?? "-"}</td>
                    <td>
                      <span className={`pill ${dep.status === "SUCCEEDED" ? "ready" : dep.status === "FAILED" ? "error" : "conflict"}`}>
                        {dep.status}
                      </span>
                    </td>
                    <td className="faint">{relativeTime(dep.startedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      <details
        className="fold"
        onToggle={(e) => {
          const open = (e.currentTarget as HTMLDetailsElement).open;
          if (open && !eventsLoaded && !eventsLoading) {
            void loadEvents();
          }
        }}
      >
        <summary>
          <span>{tr("Provisioning Events", "Lịch sử cấp phát")}</span>
          {eventsLoaded ? <span className="fold-n">{events.length}</span> : null}
        </summary>
        <div className="fold-body stack" style={{ gap: 10 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {tr(
                "Inspect MX record backups and recent Cloudflare provisioning actions.",
                "Xem bản sao lưu bản ghi MX và các thao tác cấp phát Cloudflare gần đây.",
              )}
            </span>
            <button
              type="button"
              className="ghost small"
              disabled={eventsLoading}
              onClick={() => void loadEvents()}
            >
              {eventsLoading ? t("common.working") : t("common.refresh")}
            </button>
          </div>
          {eventsLoading && !eventsLoaded ? (
            <Loading />
          ) : eventsError ? (
            <ErrorBanner message={eventsError} />
          ) : events.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {tr("No provisioning events recorded yet.", "Chưa có sự kiện cấp phát nào.")}
            </p>
          ) : (
            <ul className="record-list" style={{ margin: 0 }}>
              {events.map((ev) => {
                const detailText = JSON.stringify(ev.detail ?? {}, null, 2);
                const hasDetail = detailText !== "{}";
                return (
                  <li key={ev.id} className="stack" style={{ gap: 6 }}>
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <span className="pill neutral">{ev.eventType}</span>
                        {ev.domainName ? <b>{ev.domainName}</b> : null}
                      </div>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <span className="faint" style={{ fontSize: 12 }}>
                          {relativeTime(ev.createdAt)}
                        </span>
                        {hasDetail ? <CopyButton text={detailText} small /> : null}
                      </div>
                    </div>
                    {hasDetail ? (
                      <pre
                        style={{
                          margin: 0,
                          fontSize: 11.5,
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                          color: "var(--muted)",
                          maxHeight: 180,
                          overflow: "auto",
                        }}
                      >
                        {detailText}
                      </pre>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </details>

      {isOperator ? (
        <details className="fold">
          <summary>{t("cloud.operatorTitle")}</summary>
          <div className="fold-body">
            <form className="stack" style={{ gap: 10 }} onSubmit={(e) => void publishRelease(e)}>
              <div className="row wrap" style={{ gap: 8 }}>
                <input
                  aria-label={t("cloud.releaseVer")}
                  value={releaseVer}
                  onChange={(e) => setReleaseVer(e.target.value)}
                  placeholder={t("cloud.releaseVer")}
                  style={{ maxWidth: 160 }}
                />
                <input
                  aria-label={t("cloud.releaseNotes")}
                  value={releaseNotes}
                  onChange={(e) => setReleaseNotes(e.target.value)}
                  placeholder={t("cloud.releaseNotes")}
                  style={{ flex: "1 1 220px" }}
                />
                <label className="btn small" style={{ cursor: "pointer" }}>
                  <span>{releaseFileName || t("cloud.releaseFileLabel")}</span>
                  <input
                    type="file"
                    accept=".mjs,.js,text/javascript,application/javascript"
                    style={{ display: "none" }}
                    onChange={(e) => void handleReleaseFile(e)}
                  />
                </label>
                <button
                  type="submit"
                  className="small primary"
                  disabled={busy || !releaseVer.trim() || !releaseSource}
                >
                  {t("cloud.publishBtn")}
                </button>
              </div>
              <p className="faint" style={{ margin: 0, fontSize: 12 }}>
                {t("cloud.releaseFileRequired")}
              </p>
            </form>
            {(fleet.data?.releases?.length ?? 0) > 0 ? (
              <div className="row wrap" style={{ gap: 8 }}>
                <select
                  aria-label={t("cloud.releaseVer")}
                  value={rolloutVer || fleet.data!.releases[0]!.version}
                  onChange={(e) => setRolloutVer(e.target.value)}
                  style={{ width: "auto", minWidth: 160 }}
                >
                  {fleet.data!.releases.map((r) => (
                    <option key={r.version} value={r.version}>
                      v{r.version} ({r.channel})
                    </option>
                  ))}
                </select>
                <button type="button" className="small" disabled={busy} onClick={() => void runRollout(true)}>
                  {t("cloud.rolloutDryBtn")}
                </button>
                <button
                  type="button"
                  className="small primary"
                  disabled={busy}
                  onClick={() => setConfirmLiveRollout(true)}
                >
                  {t("cloud.rolloutLiveBtn")}
                </button>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      {confirmLiveRollout ? (
        <ConfirmDialog
          title={t("cloud.rolloutConfirmTitle")}
          description={t("cloud.rolloutConfirmDesc", {
            version: rolloutVer.trim() || fleet.data?.releases?.[0]?.version || "",
          })}
          confirmLabel={t("cloud.rolloutConfirmBtn")}
          danger
          onClose={() => setConfirmLiveRollout(false)}
          onConfirm={() => {
            setConfirmLiveRollout(false);
            void runRollout(false);
          }}
        />
      ) : null}
    </div>
  );
}

function ConsoleBilling({
  session,
  onSessionRefresh,
}: {
  session: SaasSessionView | null;
  onSessionRefresh?: () => void;
}) {
  const { query } = useRoute();
  const returnResult = (query.get("result") ?? "").trim().toLowerCase();
  const legacySuccess = query.get("billing") === "success" && !returnResult;
  const returnInvoiceId = (query.get("invoice") ?? "").trim();
  const selectedPlan = (query.get("plan") ?? "").trim().toUpperCase();
  const shouldPollReturn = returnResult === "pending" || legacySuccess;

  const billing = useAsync(() => api.billingStatus(), []);
  const plansReq = useAsync(() => api.billingPlans(), []);
  const [pendingInvoice, setPendingInvoice] = useState<BillingInvoice | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (returnResult === "succeeded") {
      billing.reload();
      onSessionRefresh?.();
    }
  }, [returnResult]);

  // Auto-poll & reconcile when returning from hosted checkout with pending status.
  useEffect(() => {
    if (!shouldPollReturn) return;
    let tries = 0;
    let cancelled = false;
    const timer = setInterval(() => {
      tries += 1;
      void (async () => {
        if (returnInvoiceId) {
          const synced = await api.billingSyncInvoice(returnInvoiceId).catch(() => null);
          if (!cancelled && synced?.status === "PAID") {
            clearInterval(timer);
            billing.reload();
            onSessionRefresh?.();
            return;
          }
        }
        if (!cancelled) billing.reload();
        if (tries >= 6) clearInterval(timer);
      })();
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [shouldPollReturn, returnInvoiceId]);

  const b = billing.data;
  const plans: PlanEntitlements[] =
    plansReq.data?.plans?.length ? plansReq.data.plans : SAAS_PLAN_ORDER.map((k) => SAAS_PLAN_CATALOG[k]);
  const providersConfigured = b?.providersConfigured ?? { dodo: false, sepay: false };
  const activeQrInvoice =
    pendingInvoice?.status === "PENDING" && pendingInvoice.qrUrl
      ? pendingInvoice
      : b?.invoices.find((inv) => inv.status === "PENDING" && inv.qrUrl) ?? null;
  const activeDodoPending =
    pendingInvoice?.status === "PENDING" && pendingInvoice.provider === "dodo" && isAllowedCheckoutUrl(pendingInvoice.checkoutUrl)
      ? pendingInvoice
      : b?.invoices.find(
          (inv) => inv.status === "PENDING" && inv.provider === "dodo" && isAllowedCheckoutUrl(inv.checkoutUrl),
        ) ?? null;

  // Auto-poll SePay VietQR invoice every 5s while pending so activation appears live.
  useEffect(() => {
    if (!activeQrInvoice || activeQrInvoice.status !== "PENDING") return;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      billing.reload();
      if (tries >= 24) clearInterval(timer);
    }, 5000);
    return () => clearInterval(timer);
  }, [activeQrInvoice?.id, activeQrInvoice?.status]);

  const hasActiveDodoSub = Boolean(
    b && b.provider === "dodo" && (b.status === "ACTIVE" || b.status === "TRIALING") && b.effectivePlan !== "FREE",
  );
  const currentTier = b?.effectivePlan ?? b?.plan ?? session?.workspace?.plan ?? "FREE";

  async function startCheckout(plan: "PRO" | "TEAM" | "AGENCY", provider: CheckoutProvider) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const inv = await api.billingCheckout({ plan, provider });
      if (inv.mode === "changed") {
        setPendingInvoice(null);
        setNotice(t("billing.planChangedOk", { plan: inv.plan }));
        billing.reload();
        onSessionRefresh?.();
        return;
      }
      setPendingInvoice(inv);
      billing.reload();
      if (inv.checkoutUrl) {
        if (!isAllowedCheckoutUrl(inv.checkoutUrl)) {
          setErr(t("billing.invalidCheckoutUrl"));
          return;
        }
        window.location.assign(inv.checkoutUrl);
      }
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncInvoice(invoiceId: string) {
    setSyncingId(invoiceId);
    setErr(null);
    setNotice(null);
    try {
      const updated = await api.billingSyncInvoice(invoiceId);
      setNotice(t("billing.syncDone", { status: updated.status }));
      if (pendingInvoice?.id === updated.id) setPendingInvoice(updated);
      billing.reload();
      if (updated.status === "PAID") onSessionRefresh?.();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setSyncingId(null);
    }
  }

  async function handleOpenPortal() {
    setBusy(true);
    setErr(null);
    try {
      const { url } = await api.billingPortal();
      if (!isAllowedCheckoutUrl(url)) {
        setErr(t("billing.invalidCheckoutUrl"));
        return;
      }
      window.location.assign(url);
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelSubscription() {
    setConfirmCancel(false);
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const out = await api.billingCancel();
      setNotice(t("billing.cancelScheduledOk", { date: formatShortDate(out.currentPeriodEnd) }));
      billing.reload();
      onSessionRefresh?.();
    } catch (e) {
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function copyCode(code: string) {
    if (await copyText(code)) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1600);
    }
  }

  const usageRows = b
    ? [
        { label: t("billing.usageSeats"), used: b.usage.seats, limit: b.entitlements.seatsLimit },
        { label: t("billing.usageDomains"), used: b.usage.domains, limit: b.entitlements.domainsLimit },
        { label: t("billing.usageSends"), used: b.usage.sendsToday, limit: b.entitlements.sendsPerDayLimit },
        { label: t("billing.usageAi"), used: b.usage.aiRequestsToday, limit: b.entitlements.aiRequestsPerDay },
      ]
    : [];

  return (
    <div className="page stack" style={{ gap: 20 }}>
      <div className="page-head">
        <div>
          <h1>{t("console.navBilling")}</h1>
          <p>{t("console.tileBillingDesc")}</p>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {b ? (
            <span className={`pill ${b.status === "PAST_DUE" ? "conflict" : b.isSelfHostedExempt ? "accent" : "ready"}`}>
              {b.isSelfHostedExempt ? t("billing.selfHostedBadge") : `${currentTier} (${b.status})`}
            </span>
          ) : null}
          {b?.hasCustomerPortal ? (
            <button type="button" className="small" disabled={busy} onClick={() => void handleOpenPortal()}>
              {t("billing.managePortal")}
            </button>
          ) : null}
          {b?.canCancel && !b.cancelAtPeriodEnd ? (
            <button
              type="button"
              className="small ghost"
              disabled={busy}
              onClick={() => setConfirmCancel(true)}
            >
              {t("billing.cancelPlan")}
            </button>
          ) : null}
        </div>
      </div>

      {b?.isSelfHostedExempt ? (
        <div className="banner ok">{t("billing.selfHostedNote")}</div>
      ) : null}
      {b?.status === "PAST_DUE" ? (
        <div className="banner error" role="alert">
          {t("billing.pastDueBanner", { date: formatShortDate(b.graceUntil ?? b.currentPeriodEnd) })}
        </div>
      ) : null}
      {b?.cancelAtPeriodEnd ? (
        <div className="banner">
          {t("billing.cancelScheduledBanner", { date: formatShortDate(b.currentPeriodEnd) })}
        </div>
      ) : null}
      {returnResult === "succeeded" ? (
        <div className="banner ok">{t("billing.returnSucceeded")}</div>
      ) : shouldPollReturn ? (
        <div className="banner">{t("billing.returnPending")}</div>
      ) : returnResult === "cancelled" ? (
        <div className="banner">{t("billing.returnCancelled")}</div>
      ) : returnResult === "failed" ? (
        <ErrorBanner message={t("billing.returnFailed")} />
      ) : null}
      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {activeDodoPending ? (
        <div className="card row spread wrap" style={{ gap: 12 }}>
          <div>
            <b>{t("billing.pendingTitle", { plan: activeDodoPending.plan })}</b>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
              {t("billing.pendingDesc")}
            </p>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <a
              href={activeDodoPending.checkoutUrl!}
              rel="noopener noreferrer"
              className="btn primary small"
            >
              {t("billing.continuePayment")}
            </a>
            <button
              type="button"
              className="small"
              disabled={syncingId === activeDodoPending.id}
              onClick={() => void handleSyncInvoice(activeDodoPending.id)}
            >
              {syncingId === activeDodoPending.id ? t("common.working") : t("billing.syncStatus")}
            </button>
          </div>
        </div>
      ) : null}

      {usageRows.length > 0 && !b?.isSelfHostedExempt ? (
        <div className="card stack" style={{ gap: 12 }}>
          <h2 style={{ fontSize: 16, margin: 0 }}>{t("billing.usageTitle")}</h2>
          <div className="usage-grid">
            {usageRows.map((u) => {
              const pct = u.limit > 0 ? Math.min(100, Math.round((u.used / u.limit) * 100)) : 0;
              const tone = pct >= 100 ? "is-full" : pct >= 80 ? "is-warn" : "";
              return (
                <div key={u.label} className="usage-item">
                  <div className="row spread" style={{ fontSize: 13 }}>
                    <span className="muted">{u.label}</span>
                    <b>{u.used} / {u.limit}</b>
                  </div>
                  <div className="usage-meter">
                    <div className={`usage-bar ${tone}`} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="console-pricing-grid">
        {plans.map((p) => {
          const isCurrent = currentTier === p.tier;
          const isSelected = selectedPlan === p.tier && !isCurrent;
          const isPopular = p.tier === "PRO";
          return (
            <PricingCard
              key={p.tier}
              plan={p}
              variant="console"
              isPopular={isPopular}
              isCurrent={isCurrent}
              isSelected={isSelected}
            >

              {p.tier !== "FREE" ? (
                <div className="stack" style={{ gap: 6, marginTop: "auto" }}>
                  <button
                    type="button"
                    className="small primary block"
                    disabled={busy || isCurrent || !providersConfigured.dodo}
                    title={!providersConfigured.dodo ? t("billing.dodoUnavailable") : undefined}
                    onClick={() => void startCheckout(p.tier as "PRO" | "TEAM" | "AGENCY", "dodo")}
                  >
                    {hasActiveDodoSub ? t("billing.switchPlanDodo") : t("billing.upgradeDodo")}
                  </button>
                  {providersConfigured.sepay ? (
                    <button
                      type="button"
                      className="small block"
                      disabled={busy || isCurrent}
                      onClick={() => void startCheckout(p.tier as "PRO" | "TEAM" | "AGENCY", "sepay")}
                    >
                      {t("billing.upgradeSepayShort")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </PricingCard>
          );
        })}
      </div>

      {activeQrInvoice?.qrUrl ? (
        <div className="card qr-box">
          <img
            src={activeQrInvoice.qrUrl}
            alt={`VietQR ${activeQrInvoice.paymentCode ?? ""}`}
            className="qr-img"
          />
          <div className="stack" style={{ flex: 1, minWidth: 220 }}>
            <b>VietQR: {activeQrInvoice.plan} ({formatVnd(activeQrInvoice.amountCents)})</b>
            {b?.sepayBank ? (
              <div className="faint" style={{ fontSize: 13 }}>
                <div>
                  {t("billing.sepayBankInfo", {
                    bank: b.sepayBank.bankCode,
                    account: b.sepayBank.accountNumber,
                  })}
                </div>
                {b.sepayBank.accountName ? (
                  <div>{t("billing.sepayAccountHolder", { name: b.sepayBank.accountName })}</div>
                ) : null}
              </div>
            ) : null}
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {t("billing.qrHint", { code: activeQrInvoice.paymentCode ?? "" })}
            </p>
            {activeQrInvoice.expiresAt ? (
              <span className="faint" style={{ fontSize: 12 }}>
                {t("billing.expiresAt", { at: relativeTime(activeQrInvoice.expiresAt) })}
              </span>
            ) : null}
            {activeQrInvoice.paymentCode ? (
              <div className="row wrap">
                <code className="mono-box">{activeQrInvoice.paymentCode}</code>
                <button
                  type="button"
                  className="small primary"
                  onClick={() => void copyCode(activeQrInvoice.paymentCode!)}
                >
                  {t(copiedCode ? "cloud.copiedCode" : "cloud.copyCode")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="card">
        <h2 style={{ fontSize: 17, marginBottom: 12 }}>{t("cloud.invoicesTitle")}</h2>
        {(b?.invoices?.length ?? 0) === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>{t("cloud.noInvoices")}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("console.colPlan")}</th>
                  <th>{t("console.colProvider")}</th>
                  <th>{t("console.colAmount")}</th>
                  <th>{t("console.colStatus")}</th>
                  <th>{t("console.colCreated")}</th>
                  <th>{t("billing.colAction")}</th>
                </tr>
              </thead>
              <tbody>
                {b!.invoices.map((inv) => {
                  const canPay = inv.status === "PENDING" && isAllowedCheckoutUrl(inv.checkoutUrl);
                  const canSync = inv.status === "PENDING" && inv.provider === "dodo";
                  return (
                    <tr key={inv.id}>
                      <td><b>{inv.plan}</b></td>
                      <td>{String(inv.provider).toUpperCase()}</td>
                      <td>
                        {inv.currency === "VND"
                          ? formatVnd(inv.amountCents)
                          : `$${(inv.amountCents / 100).toFixed(2)}`}
                      </td>
                      <td>
                        <span
                          className={`pill ${
                            inv.status === "PAID"
                              ? "ready"
                              : inv.status === "PENDING"
                                ? "conflict"
                                : inv.status === "EXPIRED"
                                  ? "neutral"
                                  : "error"
                          }`}
                        >
                          {inv.status}
                        </span>
                      </td>
                      <td className="faint">{relativeTime(inv.createdAt)}</td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          {canPay ? (
                            <a
                              href={inv.checkoutUrl!}
                              rel="noopener noreferrer"
                              className="btn primary small"
                            >
                              {t("billing.payNow")}
                            </a>
                          ) : null}
                          {canSync ? (
                            <button
                              type="button"
                              className="small ghost"
                              disabled={syncingId === inv.id}
                              onClick={() => void handleSyncInvoice(inv.id)}
                            >
                              {syncingId === inv.id ? t("common.working") : t("billing.syncShort")}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirmCancel ? (
        <ConfirmDialog
          title={t("billing.cancelConfirmTitle")}
          description={t("billing.cancelConfirmDesc", { plan: currentTier })}
          confirmLabel={t("billing.cancelConfirmBtn")}
          danger
          onClose={() => setConfirmCancel(false)}
          onConfirm={() => void handleCancelSubscription()}
        />
      ) : null}
    </div>
  );
}

function ConsoleTeam({ session }: { session: SaasSessionView | null }) {
  const members = useAsync(() => api.workspaceMembers(), []);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ userId: string; email: string } | null>(null);

  const callerRole = members.data?.workspace.role ?? session?.workspace?.role ?? "member";
  const canManage = callerRole === "owner" || callerRole === "admin";
  const selfUserId = session?.user?.id ?? null;
  const seats = members.data?.seats;
  const invitations = members.data?.invitations ?? [];

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !canManage) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const added = await api.inviteWorkspaceMember({
        email: email.trim(),
        displayName: name.trim() || undefined,
        role,
      });
      setEmail("");
      setName("");
      setNotice(
        added.emailSent === false
          ? t("console.inviteCreatedNoMail", { email: added.email, role: added.role })
          : t("console.inviteSentOk", { email: added.email, role: added.role }),
      );
      members.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeInvite(invitationId: string) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.revokeWorkspaceInvitation(invitationId);
      setNotice(t("console.inviteRevoked"));
      members.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(userId: string, memberEmail: string, nextRole: WorkspaceRole) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.updateWorkspaceMemberRole(userId, nextRole);
      setNotice(t("console.memberRoleUpdated", { email: memberEmail, role: nextRole }));
      members.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveMember() {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.removeWorkspaceMember(target.userId);
      setNotice(t("console.memberRemoved", { email: target.email }));
      members.reload();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div className="page-head">
        <div>
          <h1>{t("cloud.teamTitle")}</h1>
          <p>{t("cloud.teamIntro")}</p>
        </div>
        {seats ? (
          <span className={`pill ${seats.used >= seats.limit ? "conflict" : "ready"}`}>
            {t("console.seatsCounter", { used: seats.used, limit: seats.limit })}
          </span>
        ) : null}
      </div>

      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      <div className="card stack">
        {canManage ? (
          <form className="row wrap" style={{ gap: 8 }} onSubmit={(e) => void handleInvite(e)}>
            <input
              type="email"
              required
              aria-label={t("cloud.inviteEmail")}
              placeholder={t("cloud.inviteEmail")}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              style={{ flex: "1 1 220px" }}
            />
            <input
              type="text"
              aria-label={t("cloud.inviteName")}
              placeholder={t("cloud.inviteName")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              style={{ flex: "1 1 160px" }}
            />
            <select
              aria-label={t("cloud.inviteRole")}
              value={role}
              onChange={(e) => setRole(e.target.value as "admin" | "member")}
              style={{ width: "auto", minWidth: 120 }}
            >
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
            <button type="submit" className="primary small" disabled={busy || !email.trim()}>
              {t("cloud.inviteBtn")}
            </button>
          </form>
        ) : null}

        {members.error && members.data ? <ErrorBanner message={members.error} /> : null}
        {members.loading && !members.data ? (
          <Loading />
        ) : members.error && !members.data ? (
          <ErrorBanner message={members.error} />
        ) : (members.data?.items?.length ?? 0) === 0 ? (
          <p className="muted" style={{ margin: 0 }}>{t("cloud.noMembers")}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("console.colEmail")}</th>
                  <th>{t("console.colName")}</th>
                  <th>{t("console.colRole")}</th>
                  <th>{t("console.colJoined")}</th>
                  {canManage ? <th>{t("billing.colAction")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {members.data!.items.map((m) => {
                  const isSelf = selfUserId === m.userId;
                  const canEditRow =
                    canManage && !isSelf && (callerRole === "owner" || m.role !== "owner");
                  return (
                    <tr key={m.userId}>
                      <td className="addr">{m.email}</td>
                      <td>{m.displayName ?? "-"}</td>
                      <td>
                        {canEditRow ? (
                          <select
                            aria-label={`${m.email} role`}
                            value={m.role}
                            disabled={busy}
                            style={{ width: "auto", minWidth: 100 }}
                            onChange={(e) =>
                              void handleRoleChange(m.userId, m.email, e.target.value as WorkspaceRole)
                            }
                          >
                            <option value="member">member</option>
                            <option value="admin">admin</option>
                            {callerRole === "owner" ? <option value="owner">owner</option> : null}
                          </select>
                        ) : (
                          <span className={`pill ${m.role === "owner" ? "ready" : m.role === "admin" ? "accent" : "neutral"}`}>
                            {m.role}
                          </span>
                        )}
                      </td>
                      <td className="faint">{relativeTime(m.createdAt)}</td>
                      {canManage ? (
                        <td>
                          {canEditRow ? (
                            <button
                              type="button"
                              className="ghost small"
                              disabled={busy}
                              onClick={() => setRemoveTarget({ userId: m.userId, email: m.email })}
                            >
                              {t("common.remove")}
                            </button>
                          ) : null}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {canManage && invitations.length > 0 ? (
        <div className="card stack">
          <h2 style={{ fontSize: 16, margin: 0 }}>{t("console.pendingInvitesTitle")}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("console.colEmail")}</th>
                  <th>{t("console.colRole")}</th>
                  <th>{t("console.colStatus")}</th>
                  <th>{t("billing.colAction")}</th>
                </tr>
              </thead>
              <tbody>
                {invitations.map((inv) => (
                  <tr key={inv.id}>
                    <td className="addr">{inv.email}</td>
                    <td><span className="pill neutral">{inv.role}</span></td>
                    <td className="faint">{t("billing.expiresAt", { at: relativeTime(inv.expiresAt) })}</td>
                    <td>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={busy}
                        onClick={() => void handleRevokeInvite(inv.id)}
                      >
                        {t("console.revokeInvite")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {removeTarget ? (
        <ConfirmDialog
          title={t("console.removeMemberTitle")}
          description={t("console.removeMemberDesc", { email: removeTarget.email })}
          confirmLabel={t("console.removeMemberBtn")}
          danger
          onClose={() => setRemoveTarget(null)}
          onConfirm={() => void handleRemoveMember()}
        />
      ) : null}
    </div>
  );
}

function PasskeysCard() {
  const { data, error, loading, reload } = useAsync(() => api.securityStatus(), []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [removingKey, setRemovingKey] = useState<{ id: string; label: string } | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const supported = typeof window !== "undefined" && "PublicKeyCredential" in window;

  async function add() {
    setBusy(true);
    setStatus(null);
    try {
      await registerPasskey();
      setStatus({ tone: "ok", text: t("set.passRegistered") });
      reload();
    } catch (e) {
      setStatus({
        tone: "error",
        text: e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed"),
      });
    } finally {
      setBusy(false);
    }
  }

  async function drop() {
    if (!removingKey || busy) return;
    setBusy(true);
    setRemoveError(null);
    setStatus(null);
    try {
      await removePasskey(removingKey.id);
      setRemovingKey(null);
      setRemoveError(null);
      setStatus({ tone: "ok", text: t("set.passRemoved") });
      reload();
    } catch (e) {
      setRemoveError(
        e instanceof ApiClientError ? e.message : e instanceof Error ? e.message : t("set.requestFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <div>
        <h2 style={{ fontSize: 17 }}>{t("set.passTitle")}</h2>
        <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>{t("set.passIntro")}</p>
      </div>

      {loading && !data ? (
        <Loading />
      ) : (
        <>
          {error ? <ErrorBanner message={error} /> : null}
          {data && data.passkeys.length > 0 ? (
            <ul className="msg-list">
              {data.passkeys.map((p) => (
                <li key={p.id} className="entity">
                  <div className="entity-summary">
                    <div className="entity-id">
                      <div className="entity-name">{p.deviceLabel || t("set.passWord")}</div>
                      <div className="entity-facts">
                        <span>{t("set.added", { at: relativeTime(p.createdAt) })}</span>
                        <span>
                          {p.lastUsedAt
                            ? t("set.lastUsed", { at: relativeTime(p.lastUsedAt) })
                            : t("set.neverUsed")}
                        </span>
                        {p.transports?.length ? <span>{p.transports.join(", ")}</span> : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => {
                        setRemoveError(null);
                        setRemovingKey({ id: p.id, label: p.deviceLabel || t("set.passWord") });
                      }}
                    >
                      {t("common.remove")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : !error ? (
            <div className="banner">{t("set.passNone")}</div>
          ) : null}

          {status ? (
            <div
              className={`banner ${status.tone === "ok" ? "ok" : "error"}`}
              role={status.tone === "error" ? "alert" : "status"}
            >
              {status.text}
            </div>
          ) : null}

          <div className="row wrap">
            <button type="button" className="primary small" disabled={busy || !supported} onClick={() => void add()}>
              {t(data?.passkeys.length ? "set.passAddAnother" : "set.passRegister")}
            </button>
          </div>

          {!supported ? <p className="faint" style={{ fontSize: 12, margin: 0 }}>{t("set.passUnsupported")}</p> : null}
          {data?.rpId ? (
            <p className="faint" style={{ fontSize: 12, margin: 0 }}>
              {t("set.passBoundA")}
              <span className="addr">{data.rpId}</span>
              {t("set.passBoundB")}
            </p>
          ) : null}
        </>
      )}

      {removingKey ? (
        <ConfirmDialog
          title={`${t("common.remove")} ${t("set.passWord").toLowerCase()}?`}
          confirmLabel={t("common.remove")}
          description={
            <>
              <div>
                {t("common.remove")} <strong>{removingKey.label}</strong>? You will no longer be
                able to use this passkey to authorize sensitive actions.
              </div>
              {removeError ? (
                <div style={{ marginTop: 10 }}>
                  <ErrorBanner message={removeError} />
                </div>
              ) : null}
            </>
          }
          onConfirm={() => void drop()}
          onClose={() => {
            setRemovingKey(null);
            setRemoveError(null);
          }}
        />
      ) : null}
    </div>
  );
}

function ConsoleSecurity({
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
    <div className="page stack" style={{ gap: 16 }}>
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
          <h2 style={{ fontSize: 17 }}>{t("console.changePwTitle")}</h2>
          {!hasPassword ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {t("console.setPwNoCurrentHint")}
            </p>
          ) : null}
          <form className="row wrap" style={{ gap: 10, alignItems: "flex-end" }} onSubmit={(e) => void handleChangePw(e)}>
            <div className="field" style={{ flex: "1 1 200px" }}>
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
            <div className="field" style={{ flex: "1 1 200px" }}>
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
            <div className="field" style={{ flex: "1 1 200px" }}>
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
                className="field-problem"
                id="sec-confirm-pw-err"
                role="alert"
                style={{ flexBasis: "100%", marginTop: 0 }}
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
            <h2 style={{ fontSize: 17, margin: 0 }}>{t("console.sessionsTitle")}</h2>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("console.sessionsIntro")}</p>
          </div>
          {(sessionsReq.data?.items?.length ?? 0) === 0 ? (
            <p className="faint" style={{ margin: 0, fontSize: 13 }}>{t("console.noSessions")}</p>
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
                        <div className="row wrap" style={{ gap: 6 }}>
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

/**
 * Dedicated Google Workspace Admin Console (`/console/*`).
 * Clean left navigation on desktop, single-row pill tabs on mobile, 1 sub-page = 1 job.
 */
export function Console({
  section,
  session,
  onSessionRefresh,
}: {
  section: ConsoleSection;
  session: SaasSessionView | null;
  onSessionRefresh?: () => void;
}) {
  const { query } = useRoute();
  const navRef = useRef<HTMLElement>(null);
  const controlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const isOperator = Boolean((session?.isOperator ?? true) && !controlPlaneOnly);

  useEffect(() => {
    const activeEl = navRef.current?.querySelector<HTMLElement>(".rail-link.active");
    activeEl?.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [section]);

  const navItems: Array<{ id: ConsoleSection; to: string; label: string; Icon: typeof IconCloud }> = [
    { id: "overview", to: "/console", label: t("console.navOverview"), Icon: IconGauge },
    { id: "byoc", to: "/console/byoc", label: t("console.navByoc"), Icon: IconCloud },
    { id: "billing", to: "/console/billing", label: t("console.navBilling"), Icon: IconCreditCard },
    { id: "team", to: "/console/team", label: t("console.navTeam"), Icon: IconUsers },
    { id: "ai", to: "/console/ai", label: t("console.navAi"), Icon: IconSparkles },
    { id: "security", to: "/console/security", label: t("console.navSecurity"), Icon: IconShieldCheck },
    ...(!controlPlaneOnly
      ? [
          { id: "domains" as const, to: "/console/domains", label: t("nav.domains"), Icon: IconGlobe },
          { id: "aliases" as const, to: "/console/aliases", label: t("nav.aliases"), Icon: IconAlias },
          { id: "contacts" as const, to: "/console/contacts", label: t("nav.contacts"), Icon: IconUsers },
        ]
      : []),
  ];

  return (
    <div className="console-layout">
      <aside className="console-nav" ref={navRef} aria-label={t("console.title")}>
        <span className="rail-heading">{t("console.title")}</span>
        {navItems.map(({ id, to, label, Icon }) => (
          <Link key={id} to={to} className={`rail-link${section === id ? " active" : ""}`}>
            <Icon size={17} />
            <span className="rail-link-label">{label}</span>
          </Link>
        ))}
        <div className="rail-divider" role="separator" />
        <Link to="/settings" className="rail-link">
          <IconSliders size={17} />
          <span className="rail-link-label">{t("nav.settings")}</span>
        </Link>
      </aside>

      <div className="console-content">
        <Suspense fallback={<Loading />}>
          {section === "overview" ? (
            <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} />
          ) : section === "byoc" ? (
            <ConsoleByoc session={session} isOperator={isOperator} onSessionRefresh={onSessionRefresh} />
          ) : section === "billing" ? (
            <ConsoleBilling session={session} onSessionRefresh={onSessionRefresh} />
          ) : section === "team" ? (
            <ConsoleTeam session={session} />
          ) : section === "ai" ? (
            <div className="page">
              <div className="page-head">
                <div>
                  <h1>{t("console.navAi")}</h1>
                  <p>{t("console.tileAiDesc")}</p>
                </div>
              </div>
              <AiEngineCard />
            </div>
          ) : section === "security" ? (
            <ConsoleSecurity
              session={session}
              controlPlaneOnly={controlPlaneOnly}
              onSessionRefresh={onSessionRefresh}
            />
          ) : controlPlaneOnly ? (
            <div className="page stack" style={{ gap: 16 }}>
              <ErrorBanner message={t("console.accessRestricted")} />
              <ConsoleOverview session={session} controlPlaneOnly={controlPlaneOnly} />
            </div>
          ) : section === "domains" ? (
            <Domains />
          ) : section === "aliases" ? (
            <Aliases openNew={query.get("new") === "1"} />
          ) : (
            <Contacts />
          )}
        </Suspense>
      </div>
    </div>
  );
}
