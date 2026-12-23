import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared/constants";
import type {
  BillingInvoice,
  BillingReviewItem,
  ByocDeliverabilityResult,
  ByocDomainSummary,
  ByocProbeResult,
  ByocProvisioningEventView,
  FleetNodeHealthResult,
  WorkspaceBillingSummary,
  PlanRevisionInput,
  SaasSessionView,
  WorkspaceRole,
} from "@mailvault/shared";
import { api, ApiClientError, type CheckoutProvider } from "../lib/api";
import { formatVnd, relativeTime } from "../lib/format";
import { copyText } from "../lib/clipboard";
import { lang, t } from "../lib/i18n";
import { theme } from "../lib/theme";
import { registerPasskey, removePasskey } from "../lib/passkeys";
import { Link, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { ByocCloudCard } from "../components/ByocCloudCard";
import { AiEngineCard } from "../components/AiEngineCard";
import { Settings } from "./Settings";
import { EcosystemSuiteCard } from "../components/EcosystemSuiteCard";
import { PricingCard } from "../components/PricingCard";
import {
  IconAlias,
  IconCheck,
  IconCloud,
  IconCompose,
  IconCreditCard,
  IconEye,
  IconEyeOff,
  IconGauge,
  IconGlobe,
  IconHeartPulse,
  IconKey,
  IconRefresh,
  IconSent,
  IconShieldCheck,
  IconSliders,
  IconSparkles,
  IconTrash,
  IconUsers,
  IconWrench,
} from "../components/Icons";
import {
  ConfirmDialog,
  CopyButton,
  DomainBadge,
  EntitlementErrorBanner,
  ErrorBanner,
  Loading,
  ProgressBar,
  SkeletonCards,
} from "../components/ui";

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
  | "contacts"
  | "preferences";

function canConfigureMailbox(session: SaasSessionView | null): session is SaasSessionView {
  return session?.user?.emailVerified === true &&
    (session.workspace?.role === "owner" || session.workspace?.role === "admin");
}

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

function deliverabilityScoreClass(score: number): "is-ok" | "is-warn" | "is-danger" {
  if (score >= 85) return "is-ok";
  if (score >= 60) return "is-warn";
  return "is-danger";
}

function checkTone(status: "pass" | "warn" | "fail" | "info"): string {
  if (status === "pass") return "ready";
  if (status === "fail") return "error";
  if (status === "warn") return "conflict";
  return "neutral";
}

function authPillTone(result: string | null | undefined): string {
  const val = (result ?? "").trim().toLowerCase();
  if (val === "pass") return "ready";
  if (val === "fail" || val === "softfail" || val === "permerror") return "error";
  if (val === "temperror" || val === "neutral") return "conflict";
  return "neutral";
}

function guardrailTone(status: "ok" | "warn" | "critical"): "ok" | "warn" | "danger" {
  if (status === "critical") return "danger";
  if (status === "warn") return "warn";
  return "ok";
}

function usageMetrics(b: WorkspaceBillingSummary | null) {
  if (!b || b.isSelfHostedExempt) return [];
  const { usage, entitlements } = b;
  return [
    { label: t("billing.usageSeats"), value: usage.seats, limit: entitlements.seatsLimit },
    { label: t("billing.usageDomains"), value: usage.domains, limit: entitlements.domainsLimit },
    { label: t("billing.usageAliases"), value: usage.aliases?.used ?? 0, limit: entitlements.aliasesLimit },
    { label: t("billing.usageSends"), value: usage.sendsToday, limit: entitlements.sendsPerDayLimit },
    { label: t("billing.usageAi"), value: usage.aiRequestsToday, limit: entitlements.aiRequestsPerDay },
    { label: t("billing.usageTestEmails"), value: usage.testEmailsToday, limit: usage.testEmailsLimit },
  ].filter(({ value, limit }) => Number.isFinite(value) && Number.isFinite(limit));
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
  const canAccessOwnerOps =
    !controlPlaneOnly &&
    Boolean(session?.isOperator || session?.workspace?.role === "owner");
  const ops = useAsync(
    () => (canAccessOwnerOps ? api.opsStatus() : Promise.resolve(null)),
    [canAccessOwnerOps],
  );
  const byoc = session?.byoc;
  const b = billing.data;
  const overviewMetrics = usageMetrics(b);
  const nearQuotaLimit = overviewMetrics.some((m) => m.limit > 0 && m.value / m.limit >= 0.8);
  const opsData = ops.data;

  return (
    <div className="page stack" style={{ gap: 20 }}>
      <div className="page-head">
        <div>
          <h1>{t("console.overviewTitle")}</h1>
          <p>{session?.workspace?.name ?? t("console.workspaceDefault")} · {session?.workspace?.effectivePlan ?? session?.workspace?.plan ?? "FREE"}</p>
        </div>
        {canConfigureMailbox(session) && (
          <Link to="/onboarding" className="btn primary small">
            <IconSparkles size={14} />
            <span>{t("byoc.expressBtn")}</span>
          </Link>
        )}
      </div>

      <div className="card stack" style={{ gap: 10 }}>
        <b style={{ fontSize: 15 }}>{t("console.nextSteps")}</b>
        <div className="next-steps-grid">
          <Link to="/console/byoc" className="next-step">
            {byoc?.connected ? <IconCheck size={15} style={{ color: "var(--ok)" }} /> : <IconCloud size={15} />}
            <span>{t("console.stepConnect")}</span>
          </Link>
          <Link to="/console/domains" className="next-step">
            <IconGlobe size={15} />
            <span>{t("console.stepDomain")}</span>
          </Link>
          <Link to="/console/aliases?new=1" className="next-step">
            <IconAlias size={15} />
            <span>{t("console.stepAlias")}</span>
          </Link>
          <Link to="/console/team" className="next-step">
            <IconUsers size={15} />
            <span>{t("console.stepTeam")}</span>
          </Link>
        </div>
        <div className="row wrap quick-actions-row" style={{ gap: 8 }}>
          <span className="faint quick-actions-label">{t("console.quickActions")}:</span>
          <Link to="/console/aliases?new=1" className="btn primary small">
            <IconAlias size={14} />
            <span>{t("aliases.createTitle")}</span>
          </Link>
          <Link to="/console/domains" className="btn small">
            <IconGlobe size={14} />
            <span>{t("console.addDomainBtn")}</span>
          </Link>
          <Link to="/inbox?compose=1" className="btn small">
            <IconCompose size={14} />
            <span>{t("inbox.compose")}</span>
          </Link>
        </div>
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
                {billing.data?.effectivePlan ?? t("common.dash")}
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

      {overviewMetrics.length > 0 ? (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <h2 style={{ fontSize: 16, margin: 0 }}>{t("console.usagePanelTitle")}</h2>
            <Link to="/console/billing" className={`btn small ${nearQuotaLimit ? "primary" : "tonal"}`}>
              {t("billing.upgradeQuotaCta")}
            </Link>
          </div>
          {nearQuotaLimit ? (
            <div className="banner warn" role="status">
              {t("console.usageNearLimit")}
            </div>
          ) : null}
          <div className="usage-grid">
            {overviewMetrics.map((m) => (
              <ProgressBar key={m.label} label={m.label} value={m.value} limit={m.limit} />
            ))}
          </div>
        </div>
      ) : null}

      {canAccessOwnerOps ? (
        <div className="card stack" style={{ gap: 14 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <div className="row" style={{ gap: 8 }}>
              <IconHeartPulse size={18} style={{ color: "var(--accent)" }} />
              <h2 style={{ fontSize: 16, margin: 0 }}>{t("ops.title")}</h2>
              {opsData ? (
                <span className={`pill ${opsData.ok ? "ready" : "error"}`}>
                  v{opsData.version}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="ghost small"
              disabled={ops.loading}
              onClick={() => ops.reload()}
            >
              <IconRefresh size={14} />
              <span>{ops.loading ? t("common.working") : t("common.refresh")}</span>
            </button>
          </div>

          {ops.loading && !opsData ? (
            <Loading />
          ) : ops.error && !opsData ? (
            <ErrorBanner message={ops.error} />
          ) : opsData ? (
            <>
              <div className="ops-grid">
                <div className="ops-stat">
                  <span className="faint" style={{ fontSize: 12 }}>{t("ops.d1Status")}</span>
                  <div className="row spread" style={{ marginTop: 4 }}>
                    <span className={`pill ${opsData.checks.d1.status === "ok" ? "ready" : "error"}`}>
                      {opsData.checks.d1.status.toUpperCase()}
                    </span>
                    <b className="mono" style={{ fontSize: 13 }}>{opsData.checks.d1.latencyMs}ms</b>
                  </div>
                </div>
                <div className="ops-stat">
                  <span className="faint" style={{ fontSize: 12 }}>{t("ops.r2Status")}</span>
                  <div className="row spread" style={{ marginTop: 4 }}>
                    <span className={`pill ${opsData.checks.r2.status === "ok" ? "ready" : "error"}`}>
                      {opsData.checks.r2.status.toUpperCase()}
                    </span>
                    <b className="mono" style={{ fontSize: 13 }}>{opsData.checks.r2.latencyMs}ms</b>
                  </div>
                </div>
                {opsData.delivery ? (
                  <>
                    <div className="ops-stat">
                      <span className="faint" style={{ fontSize: 12 }}>{t("ops.delivery24h")}</span>
                      <b style={{ fontSize: 18 }}>
                        {opsData.delivery.last24h.deliveryRatePct == null ? "—" : opsData.delivery.last24h.deliveryRatePct + "%"}
                      </b>
                      <span className="faint" style={{ fontSize: 12 }}>
                        {t("ops.bounceRate", { pct: opsData.delivery.last24h.bounceRatePct })} ({opsData.delivery.last24h.total})
                      </span>
                    </div>
                    <div className="ops-stat">
                      <span className="faint" style={{ fontSize: 12 }}>{t("ops.delivery7d")}</span>
                      <b style={{ fontSize: 18 }}>
                        {opsData.delivery.last7d.deliveryRatePct == null ? "—" : opsData.delivery.last7d.deliveryRatePct + "%"}
                      </b>
                      <span className="faint" style={{ fontSize: 12 }}>
                        {t("ops.bounceRate", { pct: opsData.delivery.last7d.bounceRatePct })} ({opsData.delivery.last7d.total})
                      </span>
                    </div>
                  </>
                ) : null}
              </div>

              {opsData.backlog ? (
                <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                  <span className="faint" style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {t("ops.backlogTitle")}:
                  </span>
                  <span className={`pill ${opsData.backlog.overdueScheduled > 0 ? "conflict" : "neutral"}`}>
                    {t("ops.backlogScheduled", {
                      n: opsData.backlog.waitingScheduled,
                      overdue: opsData.backlog.overdueScheduled,
                    })}
                  </span>
                  <span className={`pill ${opsData.backlog.failedDeletions > 0 ? "error" : "neutral"}`}>
                    {t("ops.backlogDeletions", {
                      n: opsData.backlog.pendingDeletions,
                      failed: opsData.backlog.failedDeletions,
                    })}
                  </span>
                  <span
                    className={`pill ${
                      opsData.backlog.stuckInboundStaging + opsData.backlog.stuckOutboundStaging > 0
                        ? "conflict"
                        : "neutral"
                    }`}
                  >
                    {t("ops.backlogStaging", {
                      n: opsData.backlog.stuckInboundStaging + opsData.backlog.stuckOutboundStaging,
                    })}
                  </span>
                </div>
              ) : null}

              {opsData.costGuardrails ? (
                <div className="stack" style={{ gap: 10 }}>
                  <div className="row spread wrap" style={{ gap: 8 }}>
                    <b style={{ fontSize: 13.5 }}>{t("ops.guardrailsTitle")}</b>
                    <span
                      className={`pill ${
                        opsData.costGuardrails.status === "critical"
                          ? "error"
                          : opsData.costGuardrails.status === "warn"
                            ? "conflict"
                            : "ready"
                      }`}
                    >
                      {t("ops.estMonthly", {
                        base: opsData.costGuardrails.estimatedMonthlyBaseUsd.toFixed(2),
                        overage: opsData.costGuardrails.estimatedR2OverageUsd.toFixed(2),
                      })}
                    </span>
                  </div>
                  <div className="usage-grid">
                    <ProgressBar
                      label={t("ops.metricDailySends")}
                      value={opsData.costGuardrails.dailySends.used}
                      limit={opsData.costGuardrails.dailySends.limit}
                      tone={guardrailTone(opsData.costGuardrails.dailySends.status)}
                    />
                    <ProgressBar
                      label={t("ops.metricR2Storage")}
                      value={Number(opsData.costGuardrails.r2StorageGb.used.toFixed(2))}
                      limit={opsData.costGuardrails.r2StorageGb.limit}
                      unit={opsData.costGuardrails.r2StorageGb.unit}
                      tone={guardrailTone(opsData.costGuardrails.r2StorageGb.status)}
                    />
                    <ProgressBar
                      label={t("ops.metricD1Rows")}
                      value={opsData.costGuardrails.d1TotalRows.used}
                      limit={opsData.costGuardrails.d1TotalRows.limit}
                      tone={guardrailTone(opsData.costGuardrails.d1TotalRows.status)}
                    />
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      <div className="hub-two-col">
        <div className="card stack hub-health-card" style={{ gap: 10 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <h2 style={{ fontSize: 16, margin: 0 }}>{t("console.stepDomain")}</h2>
            <Link to="/console/domains" className="btn small">
              {t("switcher.manageDomains")} →
            </Link>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            {byoc?.connected
              ? `${byoc.zones?.length ?? 0} zone · Cloudflare Worker ${t("console.connected")}`
              : t("console.connectHint")}
          </p>
          <div className="row wrap" style={{ gap: 8 }}>
            <Link to="/console/domains" className="next-step">
              <IconGlobe size={15} />
              <span>{t("nav.domains")}</span>
            </Link>
            <Link to="/console/aliases" className="next-step">
              <IconAlias size={15} />
              <span>{t("nav.aliases")}</span>
            </Link>
          </div>
        </div>

        <div className="card stack hub-prefs-card" style={{ gap: 10 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <h2 style={{ fontSize: 16, margin: 0 }}>{t("console.navPreferences")}</h2>
            <Link to="/console/preferences" className="btn small">
              {t("console.navPreferences")} →
            </Link>
          </div>
          <div className="hub-pref-row">
            <span className="faint">{t("set.themeLabel")}</span>
            <b>{theme() === "paper" ? t("theme.paper") : t("theme.graphite")}</b>
          </div>
          <div className="hub-pref-row">
            <span className="faint">{t("set.langTitle")}</span>
            <b>{lang() === "vi" ? "Tiếng Việt" : "English"}</b>
          </div>
          <div className="hub-pref-row">
            <span className="faint">{t("set.density")}</span>
            <b>
              {typeof localStorage !== "undefined" && localStorage.getItem("mailvault-density") === "compact"
                ? t("set.densityCompact")
                : t("set.densityCozy")}
            </b>
          </div>
        </div>
      </div>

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
  const domains = useAsync(() => api.cloudflareDomains(), []);
  const deployments = useAsync(() => api.cloudflareDeployments(), []);
  const fleet = useAsync(() => api.fleetStatus(), []);
  const byocConnected = Boolean(session?.byoc?.connected);
  const fleetHealth = useAsync<FleetNodeHealthResult | null>(
    () => (byocConnected || Boolean(fleet.data?.node) ? api.fleetHealth() : Promise.resolve(null)),
    [byocConnected, fleet.data?.node?.workerName],
  );
  const [events, setEvents] = useState<ByocProvisioningEventView[]>([]);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const probeTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of probeTimersRef.current.values()) {
        window.clearInterval(timer);
      }
      probeTimersRef.current.clear();
    };
  }, []);

  async function loadEvents() {
    setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await api.cloudflareEvents(25);
      if (!mountedRef.current) return;
      setEvents(res.items ?? []);
      setEventsLoaded(true);
    } catch (e) {
      if (!mountedRef.current) return;
      setEventsError(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      if (mountedRef.current) setEventsLoading(false);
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

  const [workerName, setWorkerName] = useState("mail-vault");
  const [customDomain, setCustomDomain] = useState("");
  const workerNameTouchedRef = useRef(false);
  const customDomainTouchedRef = useRef(false);

  // Hydrate workerName & customDomain inputs automatically when a Fleet node exists.
  useEffect(() => {
    const node = fleet.data?.node;
    if (!node) return;
    if (!workerNameTouchedRef.current && node.workerName) {
      setWorkerName(node.workerName);
    }
    if (!customDomainTouchedRef.current && node.customDomain) {
      setCustomDomain(node.customDomain);
    }
  }, [fleet.data?.node]);

  const [delivByZone, setDelivByZone] = useState<Record<string, ByocDeliverabilityResult>>({});
  const [probeByZone, setProbeByZone] = useState<
    Record<string, { loading: boolean; result: ByocProbeResult | null; error?: string | null }>
  >({});
  const [domainBusyKey, setDomainBusyKey] = useState<string | null>(null);
  const [removeDomainTarget, setRemoveDomainTarget] = useState<ByocDomainSummary | null>(null);

  const [confirmRotateKey, setConfirmRotateKey] = useState(false);
  const [rotatedKey, setRotatedKey] = useState<string | null>(null);
  const [showRotatedKey, setShowRotatedKey] = useState(false);

  const [releaseVer, setReleaseVer] = useState("2.2.0");
  const [releaseNotes, setReleaseNotes] = useState("Sovereign BYOC Worker update");
  const [releaseSource, setReleaseSource] = useState("");
  const [releaseFileName, setReleaseFileName] = useState("");
  const [rolloutStage,setRolloutStage]=useState<0|5|25|100|-1>(0);
  const [rolloutVer, setRolloutVer] = useState("");
  const [confirmLiveRollout, setConfirmLiveRollout] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [warn, setWarn] = useState<string | null>(null);
  const [errObj, setErrObj] = useState<unknown>(null);

  async function handleDiagnoseDomain(dom: ByocDomainSummary) {
    setDomainBusyKey(`diagnose:${dom.id}`);
    setErrObj(null);
    try {
      const res = await api.cloudflareDomainDeliverability(dom.cfZoneId);
      if (!mountedRef.current) return;
      setDelivByZone((prev) => ({ ...prev, [dom.cfZoneId]: res }));
    } catch (e) {
      if (mountedRef.current) setErrObj(e);
    } finally {
      if (mountedRef.current) setDomainBusyKey(null);
    }
  }

  async function enableEvents(dom:ByocDomainSummary) {
    setDomainBusyKey(`events:${dom.id}`);
    setErrObj(null);
    setNotice(null);
    try {
      await api.enableDeliveryEvents(dom.cfZoneId);
      setNotice(lang()==="vi" ? "Đã kết nối sự kiện giao thư." : "Delivery events connected.");
      domains.reload();
    } catch(e) { setErrObj(e); }
    finally { setDomainBusyKey(null); }
  }

  async function handleHealDomain(dom: ByocDomainSummary) {
    setDomainBusyKey(`heal:${dom.id}`);
    setErrObj(null);
    setNotice(null);
    try {
      const res = await api.cloudflareHealDomain(dom.cfZoneId);
      if (!mountedRef.current) return;
      setDelivByZone((prev) => ({ ...prev, [dom.cfZoneId]: res.deliverability }));
      setNotice(
        res.repaired.length > 0
          ? t("console.healedSummary", { domain: dom.name, items: res.repaired.join(", ") })
          : t("console.healedNoChanges", { domain: dom.name }),
      );
      if (res.errors.length > 0) {
        setWarn(res.errors.join("; "));
      }
      domains.reload();
    } catch (e) {
      if (mountedRef.current) setErrObj(e);
    } finally {
      if (mountedRef.current) setDomainBusyKey(null);
    }
  }

  async function handleTestMailDomain(dom: ByocDomainSummary) {
    const zoneId = dom.cfZoneId;
    const prevTimer = probeTimersRef.current.get(zoneId);
    if (prevTimer !== undefined) {
      window.clearInterval(prevTimer);
      probeTimersRef.current.delete(zoneId);
    }
    setDomainBusyKey(`probe:${dom.id}`);
    setErrObj(null);
    setProbeByZone((prev) => ({ ...prev, [zoneId]: { loading: true, result: null, error: null } }));
    try {
      const sent = await api.cloudflareSendProbe({
        to: dom.primaryAlias || `hello@${dom.name}`,
        mode: "bidirectional",
      });
      if (!mountedRef.current) return;
      setProbeByZone((prev) => ({
        ...prev,
        [zoneId]: { loading: !sent.arrived, result: sent, error: null },
      }));
      if (sent.arrived || !sent.probeId) {
        return;
      }
      let polls = 0;
      const timer = window.setInterval(() => {
        polls += 1;
        void api
          .cloudflareCheckProbe(sent.probeId, { cleanup: true })
          .then((check) => {
            if (!mountedRef.current) return;
            const done = check.arrived || polls >= 24;
            setProbeByZone((prev) => ({
              ...prev,
              [zoneId]: { loading: !done, result: check, error: null },
            }));
            if (done) {
              window.clearInterval(timer);
              probeTimersRef.current.delete(zoneId);
            }
          })
          .catch(() => {
            if (polls >= 24) {
              window.clearInterval(timer);
              probeTimersRef.current.delete(zoneId);
              if (mountedRef.current) {
                setProbeByZone((prev) => ({
                  ...prev,
                  [zoneId]: {
                    loading: false,
                    result: prev[zoneId]?.result ?? sent,
                    error: t("deliverability.probeFail"),
                  },
                }));
              }
            }
          });
      }, 2500);
      probeTimersRef.current.set(zoneId, timer);
    } catch (e) {
      if (mountedRef.current) {
        setProbeByZone((prev) => ({
          ...prev,
          [zoneId]: {
            loading: false,
            result: null,
            error: e instanceof ApiClientError ? e.message : t("common.error"),
          },
        }));
        setErrObj(e);
      }
    } finally {
      if (mountedRef.current) setDomainBusyKey(null);
    }
  }

  async function handleSetPrimaryDomain(dom: ByocDomainSummary) {
    setDomainBusyKey(`primary:${dom.id}`);
    setErrObj(null);
    setNotice(null);
    try {
      await api.patchByocDomain(dom.id, { setPrimary: true });
      setNotice(t("console.primarySetOk", { domain: dom.name }));
      domains.reload();
      onSessionRefresh?.();
    } catch (e) {
      setErrObj(e);
    } finally {
      setDomainBusyKey(null);
    }
  }

  async function handleConfirmRemoveDomain() {
    if (!removeDomainTarget) return;
    const target = removeDomainTarget;
    setRemoveDomainTarget(null);
    setDomainBusyKey(`remove:${target.id}`);
    setErrObj(null);
    setNotice(null);
    try {
      await api.deleteByocDomain(target.id);
      setNotice(t("console.domainRemovedOk", { domain: target.name }));
      domains.reload();
      onSessionRefresh?.();
    } catch (e) {
      setErrObj(e);
    } finally {
      setDomainBusyKey(null);
    }
  }

  async function handleRotateKey() {
    setConfirmRotateKey(false);
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      const res = await api.fleetRotateKey({
        workerName: workerName.trim() || undefined,
      });
      setRotatedKey(res.oneTimeAccessKey);
      setShowRotatedKey(true);
      setNotice(t("fleet.rotateKeyDone", { worker: res.workerName }));
      fleet.reload();
      fleetHealth.reload();
    } catch (e) {
      setErrObj(e);
    } finally {
      setBusy(false);
    }
  }

  async function deployBundle() {
    setBusy(true);
    setErrObj(null);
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
      fleetHealth.reload();
      domains.reload();
      if (eventsLoaded) void loadEvents();
      onSessionRefresh?.();
    } catch (e) {
      setErrObj(e);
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
      setErrObj(null);
    } catch {
      setErrObj(new Error(t("common.error")));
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
      setErrObj(new Error(t("cloud.releaseFileRequired")));
      return;
    }
    setBusy(true);
    setErrObj(null);
    try {
      const rel = await api.fleetPublishRelease({
        version: releaseVer.trim(),
        channel: "canary",
        scriptSource: releaseSource,
        changelog: releaseNotes.trim() || undefined,
      });
      setRolloutVer(rel.version);
      setRolloutStage(0);
      setReleaseSource("");
      setReleaseFileName("");
      setNotice(t("cloud.publishedOk", { version: rel.version }));
      fleet.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function runRollout(dryRun: boolean) {
    const targetVersion = rolloutVer.trim() || fleet.data?.releases?.[0]?.version || "";
    if (!targetVersion) return;
    setBusy(true);
    setErrObj(null);
    try {
      const out = await api.fleetRollout({ targetVersion, batchSize: 20, dryRun, stage:rolloutStage });
      setNotice(out.dryRun
        ? (lang()==="vi" ? `Xem trước v${out.targetVersion} · ${out.candidates} Worker trong lô. Chưa triển khai.`
          : `Preview v${out.targetVersion} · ${out.candidates} Workers in this batch. No changes made.`)
        : t("cloud.rolloutDone", {
          version: out.targetVersion,
          upgraded: out.upgraded.length,
          failed: out.failed.length,
          candidates: out.candidates,
        }),
      );
      fleet.reload();
    } catch (e) {
      setErrObj(e);
    } finally {
      setBusy(false);
    }
  }

  const health = fleetHealth.data;

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div className="page-head">
        <div>
          <h1>{t("console.navByoc")}</h1>
          <p>{t("console.tileByocDesc")}</p>
        </div>
      </div>

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {warn ? <div className="banner warn" role="status">{warn}</div> : null}
      {errObj ? <EntitlementErrorBanner error={errObj} /> : null}

      {canConfigureMailbox(session) && <ByocCloudCard
        key={session.workspace?.id}
        session={session}
        onChanged={() => {
          domains.reload();
          deployments.reload();
          fleet.reload();
          fleetHealth.reload();
          if (eventsLoaded) void loadEvents();
          onSessionRefresh?.();
        }}
      />}

      {byocConnected || domains.loading || domains.error || (domains.data?.items?.length ?? 0) > 0 ? (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <h2 style={{ fontSize: 17, margin: 0 }}>{t("console.connectedDomains")}</h2>
            {byocConnected && canConfigureMailbox(session) ? (
              <Link to="/onboarding?step=2&addDomain=1" className="btn primary small">
                {t("console.addDomainBtn")}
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
              {t("console.noByocDomains")}
            </p>
          ) : (
            <div className="console-domain-list">
              {domains.data!.items.map((dom) => {
                const customUrl = toSafeHttpsUrl(dom.customDomain);
                const fallbackUrl = toSafeHttpsUrl(dom.workersDevUrl);
                const isPrimary =
                  session?.byoc?.primaryDomain?.toLowerCase() === dom.name.toLowerCase();
                const deliv = delivByZone[dom.cfZoneId];
                const probeState = probeByZone[dom.cfZoneId];
                const tlsStatus = deliv?.tlsStatus ?? dom.tlsStatus;
                const rowBusy = Boolean(domainBusyKey?.endsWith(`:${dom.id}`));

                return (
                  <div key={dom.id} className="console-domain-item">
                    <div className="row spread wrap" style={{ gap: 10 }}>
                      <div className="row wrap" style={{ gap: 6, alignItems: "center" }}>
                        <DomainBadge name={dom.name} accentColor={dom.accentColor} size="sm" />
                        <b>{dom.name}</b>
                        {isPrimary ? (
                          <span className="pill accent">{t("console.primaryBadge")}</span>
                        ) : null}
                        {dom.zoneStatus ? (
                          <span className={`pill ${statusPillTone(dom.zoneStatus)}`}>
                            {dom.zoneStatus}
                          </span>
                        ) : null}
                        <span className={`pill ${statusPillTone(dom.mailStatus)}`}>
                          {t("console.colMail")}: {dom.mailStatus}
                        </span>
                        <span className={`pill ${statusPillTone(dom.sendingStatus)}`}>
                          {t("console.colSending")}: {dom.sendingStatus}
                        </span>
                        {dom.eventSubscriptionId && <span className="pill neutral">{lang()==="vi" ? "Đã đăng ký sự kiện" : "Events registered"}</span>}
                        {tlsStatus ? (
                          <span className={`pill ${statusPillTone(tlsStatus)}`}>
                            TLS: {tlsStatus}
                          </span>
                        ) : null}
                        {deliv ? (
                          <span className={`pill ${deliverabilityScoreClass(deliv.score) === "is-ok" ? "ready" : deliverabilityScoreClass(deliv.score) === "is-warn" ? "conflict" : "error"}`}>
                            {deliv.score}/100 ({deliv.grade})
                          </span>
                        ) : null}
                      </div>

                      <div className="row wrap" style={{ gap: 6 }}>
                        {session?.workspace?.role && session.workspace.role !== "member" && dom.sendingDomain &&
                          <button type="button" className="small" disabled={rowBusy} onClick={()=>void enableEvents(dom)}>
                            {dom.eventSubscriptionId ? (lang()==="vi" ? "Kiểm tra sự kiện" : "Check events")
                              : (lang()==="vi" ? "Kết nối hàng đợi giao thư" : "Connect delivery queue")}
                          </button>}
                        <button
                          type="button"
                          className="small"
                          disabled={rowBusy}
                          onClick={() => void handleDiagnoseDomain(dom)}
                        >
                          <IconHeartPulse size={14} />
                          <span>
                            {domainBusyKey === `diagnose:${dom.id}`
                              ? t("common.working")
                              : t("console.diagnoseBtn")}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="small primary"
                          disabled={rowBusy}
                          onClick={() => void handleHealDomain(dom)}
                        >
                          <IconWrench size={14} />
                          <span>
                            {domainBusyKey === `heal:${dom.id}`
                              ? t("deliverability.healing")
                              : t("console.healDnsBtn")}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="small"
                          disabled={rowBusy || Boolean(probeState?.loading)}
                          onClick={() => void handleTestMailDomain(dom)}
                        >
                          <IconSent size={14} />
                          <span>
                            {probeState?.loading
                              ? t("deliverability.probing")
                              : t("console.testMailBtn")}
                          </span>
                        </button>
                        {!isPrimary ? (
                          <button
                            type="button"
                            className="ghost small"
                            disabled={rowBusy}
                            onClick={() => void handleSetPrimaryDomain(dom)}
                          >
                            {t("console.setPrimaryBtn")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ghost small"
                          disabled={rowBusy}
                          aria-label={`${t("common.remove")} ${dom.name}`}
                          onClick={() => setRemoveDomainTarget(dom)}
                        >
                          <IconTrash size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="row wrap faint" style={{ gap: 12, fontSize: 12.5 }}>
                      <span>
                        {t("console.colPrimaryAlias")}:{" "}
                        <code className="addr">{dom.primaryAlias ?? "—"}</code>
                      </span>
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
                        >
                          {dom.workersDevUrl} ↗
                        </a>
                      ) : null}
                    </div>

                    {deliv ? (
                      <div className="stack" style={{ gap: 10, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                        <div className="deliv-head">
                          <div className={`deliv-score ${deliverabilityScoreClass(deliv.score)}`}>
                            {deliv.score}
                          </div>
                          <div className="stack" style={{ gap: 4 }}>
                            <div className="row wrap" style={{ gap: 6 }}>
                              <b>{t("deliverability.title")}</b>
                              <span className="pill accent">
                                {t("deliverability.gradeLabel", { grade: deliv.grade })}
                              </span>
                              {typeof deliv.spfLookups === "number" ? (
                                <span className={`pill ${deliv.spfLookups > 10 ? "error" : "neutral"}`}>
                                  {t("deliverability.checkSpfLookups", { n: deliv.spfLookups })}
                                </span>
                              ) : null}
                            </div>
                            <span className="faint" style={{ fontSize: 12.5 }}>
                              {deliv.sendingIdentity ?? deliv.domain}
                            </span>
                          </div>
                        </div>

                        <div className="deliv-checks">
                          {deliv.checks.map((chk) => (
                            <div key={chk.id} className="deliv-check">
                              <span className={`pill ${checkTone(chk.status)}`}>{chk.label}</span>
                              <span className="faint" style={{ fontSize: 12.5 }}>
                                {chk.summary}
                              </span>
                            </div>
                          ))}
                        </div>

                        {deliv.driftItems.length > 0 ? (
                          <div className="banner warn stack" style={{ gap: 4, flexDirection: "column", alignItems: "stretch" }}>
                            <b>{t("console.driftDetected")}</b>
                            {deliv.driftItems.map((dr) => (
                              <div key={dr.id} style={{ fontSize: 12.5 }}>
                                {dr.summary}
                                {dr.recommendation ? ` — ${dr.recommendation}` : ""}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {probeState ? (
                      <div
                        className={`banner ${
                          probeState.error
                            ? "error"
                            : probeState.result?.arrived
                              ? "ok"
                              : ""
                        }`}
                        role="status"
                        style={{ gap: 8, flexWrap: "wrap" }}
                      >
                        {probeState.error ? (
                          <span>{probeState.error}</span>
                        ) : probeState.result?.arrived ? (
                          <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                            <b>
                              {typeof probeState.result.latencyMs === "number"
                                ? t("onboard.probeVerifiedLatency", {
                                    ms: probeState.result.latencyMs,
                                    to: probeState.result.to,
                                  })
                                : t("deliverability.probePass", {
                                    ms: probeState.result.latencyMs ?? 0,
                                  })}
                            </b>
                            {probeState.result.authResults ? (
                              <>
                                <span className={`pill ${authPillTone(probeState.result.authResults.spf)}`}>
                                  SPF: {probeState.result.authResults.spf}
                                </span>
                                <span className={`pill ${authPillTone(probeState.result.authResults.dkim)}`}>
                                  DKIM: {probeState.result.authResults.dkim}
                                </span>
                                <span className={`pill ${authPillTone(probeState.result.authResults.dmarc)}`}>
                                  DMARC: {probeState.result.authResults.dmarc}
                                </span>
                              </>
                            ) : null}
                            {probeState.result.cleanedUp ? (
                              <span className="faint" style={{ fontSize: 12 }}>
                                ({t("onboard.probeCleanedUp")})
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span>{t("deliverability.probing")} ({probeState.result?.to ?? dom.name})</span>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      <div className="card stack" style={{ gap: 12 }}>
        <div className="row spread wrap" style={{ gap: 8 }}>
          <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
            <h2 style={{ fontSize: 17, margin: 0 }}>{t("billing.fleetTitle")}</h2>
            {fleet.data?.node ? (
              <span className="pill ready">
                {fleet.data.node.workerName} v{fleet.data.node.currentVersion ?? "—"}
              </span>
            ) : null}
            {health ? (
              <span
                className={`pill ${
                  health.reachable && health.tlsOk
                    ? "ready"
                    : health.reachable
                      ? "conflict"
                      : "error"
                }`}
              >
                {health.reachable && health.tlsOk
                  ? t("fleet.healthOk")
                  : health.reachable
                    ? t("fleet.healthDegraded")
                    : t("fleet.healthOffline")}
              </span>
            ) : null}
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="ghost small"
              disabled={fleetHealth.loading || busy}
              onClick={() => fleetHealth.reload()}
            >
              <IconRefresh size={14} />
              <span>{t("fleet.checkHealthBtn")}</span>
            </button>
            {fleet.data?.node ? (
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => setConfirmRotateKey(true)}
              >
                <IconKey size={14} />
                <span>{t("fleet.rotateKeyBtn")}</span>
              </button>
            ) : null}
          </div>
        </div>

        {health ? (
          <div className="row wrap" style={{ gap: 6, alignItems: "center" }}>
            <span className="faint" style={{ fontSize: 12.5 }}>{t("fleet.bindingsLabel")}:</span>
            <span className={`pill ${health.bindings.d1 ? "ready" : "error"}`}>
              D1: {health.bindings.d1 ? "OK" : "OFF"}
            </span>
            <span className={`pill ${health.bindings.r2 ? "ready" : "neutral"}`}>
              R2: {health.bindings.r2 ? "OK" : "OFF"}
            </span>
            <span className={`pill ${health.bindings.ai ? "ready" : "neutral"}`}>
              AI: {health.bindings.ai ? "OK" : "OFF"}
            </span>
            <span className={`pill ${health.bindings.email ? "ready" : "conflict"}`}>
              EMAIL: {health.bindings.email ? "OK" : "OFF"}
            </span>
            <span className={`pill ${health.tlsOk ? "ready" : "conflict"}`}>
              TLS: {health.tlsOk ? "OK" : "WAIT"}
            </span>
          </div>
        ) : null}

        {health?.updateAvailable ? (
          <div
            className="banner warn stack"
            role="status"
            style={{ gap: 8, flexDirection: "column", alignItems: "stretch" }}
          >
            <div className="row spread wrap" style={{ gap: 8 }}>
              <b>
                {t("fleet.updateBanner", {
                  current: health.version ?? fleet.data?.node?.currentVersion ?? "—",
                  latest: health.latestVersion,
                })}
              </b>
              <button
                type="button"
                className="primary small"
                disabled={busy}
                onClick={() => void deployBundle()}
              >
                {busy ? t("fleet.upgrading") : t("fleet.upgradeNowBtn")}
              </button>
            </div>
            {health.changelog ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                {health.changelog}
              </p>
            ) : null}
          </div>
        ) : null}

        {rotatedKey ? (
          <div
            className="banner ok stack"
            role="status"
            style={{ gap: 8, flexDirection: "column", alignItems: "stretch" }}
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
                  onClick={() => setShowRotatedKey((v) => !v)}
                >
                  {showRotatedKey ? t("auth.hidePassword") : t("auth.showPassword")}
                </button>
                <CopyButton text={rotatedKey} small />
              </div>
            </div>
            <code className="mono-box" style={{ wordBreak: "break-all" }}>
              {showRotatedKey ? rotatedKey : "•".repeat(Math.min(32, rotatedKey.length))}
            </code>
            <span className="faint" style={{ fontSize: 12.5 }}>{t("byoc.accessKeyHint")}</span>
          </div>
        ) : null}

        <div className="row wrap" style={{ gap: 8 }}>
          <input
            aria-label={t("console.workerNameLabel")}
            value={workerName}
            onChange={(e) => {
              workerNameTouchedRef.current = true;
              setWorkerName(e.target.value);
            }}
            placeholder="mail-vault"
            style={{ flex: "1 1 160px", maxWidth: 220 }}
          />
          <input
            aria-label={t("console.customDomainLabel")}
            value={customDomain}
            onChange={(e) => {
              customDomainTouchedRef.current = true;
              setCustomDomain(e.target.value);
            }}
            placeholder="mail.yourdomain.com"
            style={{ flex: "1 1 220px", maxWidth: 300 }}
          />
          <button type="button" className="primary small" disabled={busy} onClick={() => void deployBundle()}>
            {busy ? t("fleet.upgrading") : t("billing.fleetBtn")}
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
          <span>{t("console.provisioningEvents")}</span>
          {eventsLoaded ? <span className="fold-n">{events.length}</span> : null}
        </summary>
        <div className="fold-body stack" style={{ gap: 10 }}>
          <div className="row spread wrap" style={{ gap: 8 }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {t("console.provisioningEventsDesc")}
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
              {t("console.noProvisioningEvents")}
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
                  onChange={(e) => { setRolloutVer(e.target.value); setRolloutStage(0); }}
                  style={{ width: "auto", minWidth: 160 }}
                >
                  {fleet.data!.releases.map((r) => (
                    <option key={r.version} value={r.version}>
                      v{r.version} ({r.channel})
                    </option>
                  ))}
                </select>
                <select aria-label={lang()==="vi" ? "Đợt phát hành" : "Rollout stage"} value={rolloutStage}
                  onChange={e=>setRolloutStage(Number(e.target.value) as typeof rolloutStage)}>
                  <option value={0}>{lang()==="vi" ? "Nội bộ" : "Internal"}</option>
                  {[5,25,100].map(n=><option key={n} value={n}>{n}%</option>)}
                  <option value={-1}>{lang()==="vi" ? "Quay lui" : "Roll back"}</option>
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

      {removeDomainTarget ? (
        <ConfirmDialog
          title={t("console.removeDomainTitle")}
          description={t("console.removeDomainDesc", { domain: removeDomainTarget.name })}
          confirmLabel={t("common.remove")}
          danger
          onClose={() => setRemoveDomainTarget(null)}
          onConfirm={() => void handleConfirmRemoveDomain()}
        />
      ) : null}

      {confirmRotateKey ? (
        <ConfirmDialog
          title={t("fleet.rotateKeyTitle")}
          description={t("fleet.rotateKeyDesc")}
          confirmLabel={t("fleet.rotateKeyBtn")}
          danger
          onClose={() => setConfirmRotateKey(false)}
          onConfirm={() => void handleRotateKey()}
        />
      ) : null}

      {confirmLiveRollout ? (
        <ConfirmDialog
          title={t("cloud.rolloutConfirmTitle")}
          description={<>
            <strong>{rolloutStage===-1 ? (lang()==="vi" ? "Quay lui" : "Roll back")
              : rolloutStage===0 ? (lang()==="vi" ? "Nội bộ" : "Internal") : `${rolloutStage}%`}</strong>
            {" · "}{rolloutStage===-1
              ? (lang()==="vi" ? `Khôi phục bản trước trên các Worker đã nâng lên v${rolloutVer || fleet.data?.releases?.[0]?.version}?`
                : `Restore previous versions on Workers upgraded to v${rolloutVer || fleet.data?.releases?.[0]?.version}?`)
              : t("cloud.rolloutConfirmDesc", {version: rolloutVer.trim() || fleet.data?.releases?.[0]?.version || ""})}
            {rolloutStage===100 && <p>{lang()==="vi"
              ? "Sau 24 giờ theo dõi đủ 100%, xác nhận lần nữa sẽ đặt phiên bản này làm mặc định."
              : "Confirming again after 24 hours at 100% makes this version the default."}</p>}
          </>}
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

function PlanEditor({ plan, refresh }: { plan: PlanRevisionInput["plan"]; refresh: () => void }) {
  const vi = lang() === "vi";
  const history = useAsync(() => api.planHistory(plan), [plan]);
  const [draft, setDraft] = useState<PlanRevisionInput | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const latest = history.data?.items[0];
  const current = latest?.limits ?? SAAS_PLAN_CATALOG[plan];
  const fields = {
    seatsLimit: vi ? "Thành viên" : "Seats",
    domainsLimit: vi ? "Tên miền" : "Domains",
    aliasesLimit: vi ? "Bí danh" : "Aliases",
    sendsPerDayLimit: vi ? "Thư mỗi ngày" : "Daily sends",
    aiRequestsPerDay: vi ? "Lượt AI mỗi ngày" : "Daily AI requests",
  };
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  if (history.error) return <p role="alert">{history.error}</p>;
  if (history.loading) return <p role="status">{t("common.working")}</p>;
  return <form className="stack" key={latest?.version ?? "base"} onChange={() => setDraft(null)}
    onSubmit={async event => {
      event.preventDefault();
      setError("");
      if (!draft) {
        const data = new FormData(event.currentTarget);
        const limits = Object.fromEntries(keys.map(key => [key, Number(data.get(key))])) as PlanRevisionInput["limits"];
        setDraft({ plan, limits, basedOn: latest?.version ?? null, reason: String(data.get("reason")) });
        return;
      }
      setSaving(true);
      try {
        await api.publishPlan(draft);
        setDraft(null);
        history.reload();
        refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("common.error"));
      } finally {
        setSaving(false);
      }
    }}>
    <p>{vi ? "Chỉ áp dụng cho đơn mua mới. Giữ giá và quyền của thuê bao hiện tại." :
      "New orders only. Existing subscriptions and prices stay unchanged."}</p>
    <div className="usage-grid">
      {keys.map(key => <label key={key}>{fields[key]}
        <input required name={key} type="number" min={key.endsWith("Day") || key === "sendsPerDayLimit" ? 0 : 1}
          defaultValue={current[key]} />
      </label>)}
    </div>
    <label>{vi ? "Lý do thay đổi" : "Reason for change"}
      <input required minLength={5} maxLength={240} name="reason" />
    </label>
    {draft && <ul aria-live="polite">{keys.filter(k => draft.limits[k] !== current[k]).map(k =>
      <li key={k}>{fields[k]} · {current[k]} {vi ? "thành" : "to"} {draft.limits[k]}</li>)}</ul>}
    {error && <p role="alert">{error}</p>}
    <button type="submit" disabled={saving || !!draft && keys.every(k => draft.limits[k] === current[k])}>
      {draft ? (vi ? "Công bố hạn mức" : "Publish limits") : (vi ? "Xem trước" : "Preview")}
    </button>
    {history.data?.items.map(r => <details key={r.version}>
      <summary>{r.createdAt.slice(0, 10)} · {r.reason}</summary>
      <p>{keys.map(k => `${fields[k]} ${r.limits[k]}`).join(" · ")}</p>
    </details>)}
  </form>;
}

function ReviewPanel() {
  const vi = lang() === "vi";
  const [after,setAfter] = useState(0);
  const reviews = useAsync(() => api.billingReview(after),[after]);
  const pending = !reviews.loading && !reviews.error && reviews.data?.pendingDodo;
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState("");
  const [error,setError] = useState("");
  const [closing,setClosing] = useState<{item:BillingReviewItem;ticket:string} | null>(null);
  async function decide(item:BillingReviewItem, ticket:string, action:"retry"|"close") {
    setBusy(true);
    setError("");
    setNotice("");
    setClosing(null);
    try {
      const {provider,eventId,revision} = item;
      await api.resolveReview({provider,eventId,revision,action,ticket});
      setNotice(action === "retry"
        ? vi ? "Đã xếp hàng để kiểm tra lại. Chưa xác nhận thanh toán." : "Queued for recheck. Payment remains unconfirmed."
        : vi ? "Đã đóng sự kiện. Hóa đơn và gói giữ nguyên." : "Event closed. Invoice and plan unchanged.");
      reviews.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }
  const money = (n: number | null, currency: string | null) => n == null ? "—"
    : currency === "VND" ? formatVnd(n) : currency === "USD" ? `$${(n/100).toFixed(2)}` : `${n} ${currency ?? "?"}`;
  return <section className="stack" style={{overflowWrap:"anywhere"}}>
    <div className="row spread wrap">
      <h2>{vi ? "Đối soát thanh toán" : "Payment review"}</h2>
      <button type="button" disabled={busy || reviews.loading} onClick={reviews.reload}>{t("common.refresh")}</button>
    </div>
    <p>{vi ? "Đối chiếu mã sự kiện với nhà cung cấp. Chỉ nhập mã phiếu hỗ trợ, không nhập thông tin khách hoặc khóa." :
      "Match the event with the provider. Enter only the support ticket ID. Omit customer data and secrets."}</p>
    {notice && <p role="status">{notice}</p>}
    {(error || reviews.error) && <ErrorBanner message={error || reviews.error!} />}
    {pending && pending.invoices > 0 && (
      <div className="card stack">
        <strong>Dodo · PENDING · {pending.invoices} {vi ? "hóa đơn" : "invoices"}</strong>
        <span>{vi
          ? `${pending.workspaces} workspace. ${pending.missingExpiry} hóa đơn thiếu hạn hợp lệ. ${pending.multiple} workspace có nhiều phiên có thể thu tiền.`
          : `${pending.workspaces} workspaces. ${pending.missingExpiry} invoices without valid expiry. ${pending.multiple} workspaces with multiple potentially payable sessions.`}</span>
        <span>{vi ? "Tra từng phiên trên Dodo trước khi mở lại thanh toán. Đóng sự kiện không hủy hóa đơn."
          : "Verify sessions in Dodo before reopening checkout. Closing an event leaves invoices unchanged."}</span>
      </div>
    )}
    {reviews.loading ? <Loading/> : !reviews.error && reviews.data?.items.map(item =>
      <form key={`${item.provider}:${item.eventId}:${item.revision}`} className="card stack"
        onSubmit={e=>{
          e.preventDefault();
          const ticket = String(new FormData(e.currentTarget).get("ticket"));
          const btn = (e.nativeEvent as SubmitEvent).submitter;
          if (btn?.getAttribute("value")==="close") setClosing({item,ticket});
          else if (btn) void decide(item,ticket,"retry");
        }}>
        <strong>{item.provider.toUpperCase()} · {item.eventType} · {item.reason}</strong>
        <span>{item.eventId} · {relativeTime(item.receivedAt)}</span>
        {item.invoiceId && <span>{item.invoiceId} · {item.status}</span>}
        <span>{vi ? "Ghi nhận" : "Reported"} {money(item.amount,item.currency)}
          {" · "}{vi ? "Giá gốc" : "List price"} {money(item.expected,item.provider==="sepay"?"VND":"USD")}</span>
        <label>{vi ? "Mã phiếu đối soát" : "Review ticket ID"}
          <input required name="ticket" maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._\-]{2,63}" placeholder="OPS-123" />
        </label>
        <div className="row wrap">
          <button type="submit" value="retry" disabled={busy}>{vi ? "Kiểm tra lại" : "Recheck"}</button>
          <button type="submit" value="close" disabled={busy}>{vi ? "Đóng sự kiện" : "Close event"}</button>
        </div>
      </form>)}
    {!reviews.loading && !reviews.error && reviews.data?.items.length===0 &&
      <p>{vi ? "Không còn sự kiện cần đối soát trên trang này." : "No events to review on this page."}</p>}
    {!!after && <button type="button" onClick={()=>setAfter(0)}>{vi ? "Trang đầu" : "First page"}</button>}
    {!!reviews.data?.next && !reviews.loading && <button type="button" onClick={()=>setAfter(reviews.data!.next!)}>{vi ? "Trang sau" : "Next page"}</button>}
    {closing && <ConfirmDialog danger title={vi ? "Đóng sự kiện?" : "Close event?"}
      description={<span style={{overflowWrap:"anywhere"}}>{closing.item.eventId} · {closing.ticket}. {vi
        ? "Chỉ đóng sau khi đã đối soát. Nội dung sự kiện sẽ bị xóa và ngừng thử lại. Hóa đơn và gói giữ nguyên."
        : "Close only after reconciliation. This discards the payload and stops retries. Invoice and plan stay unchanged."}</span>}
      confirmLabel={vi ? "Xác nhận đóng" : "Confirm close"} onClose={()=>setClosing(null)}
      onConfirm={()=>void decide(closing.item,closing.ticket,"close")} />}
  </section>;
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

  const billing = useAsync(() => api.billingStatus(), []);
  const plansReq = useAsync(() => api.billingPlans(), []);
  const [showReviews,setShowReviews] = useState(false);
  const [editPlan, setEditPlan] = useState<PlanRevisionInput["plan"] | null>(null);
  const [localChange, setPendingChange] = useState<string | null>(null);
  const pendingChange = billing.data?.pendingChange ?? localChange;
  const [localInvoice, setPendingInvoice] = useState<BillingInvoice | null>(null);
  const invoices = billing.data?.invoices;
  const pendingInvoice = invoices?.find((inv) => inv.id === localInvoice?.id) ?? localInvoice;
  const canManage = session?.workspace?.role === "owner" || session?.workspace?.role === "admin";
  const verified = session?.user?.emailVerified === true;
  const b = billing.data;
  const vi = lang() === "vi";
  const isReturn = !!(returnInvoiceId || returnResult || legacySuccess);
  const returned = canManage && returnInvoiceId ? invoices?.find(inv =>
    inv.id === returnInvoiceId && inv.provider === "dodo" && inv.workspaceId === session?.workspace?.id,
  ) : undefined;
  const confirmed = returned?.status === "PAID";
  const unverifiedReturn = isReturn && !returned;
  const awaitingPayment = returned?.status === "PENDING";
  const [polls, setPolls] = useState(0);
  const canSyncInvoice = (inv: BillingInvoice | undefined) => Boolean(
    inv && canManage && verified && inv.status === "PENDING" && inv.provider === "dodo" &&
    inv.workspaceId === session?.workspace?.id && inv.providerRef,
  );
  const shouldPoll = canSyncInvoice(returned) && b?.providersConfigured.dodo &&
    !b.checkoutReview && !pendingChange && !billing.error && polls < 6 &&
    (returnResult === "pending" || returnResult === "succeeded" || legacySuccess);
  const [copiedCode, setCopiedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const planRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!selectedPlan) return;
    const el = planRefs.current[selectedPlan];
    if (el) {
      el.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
  }, [selectedPlan, plansReq.data]);

  useEffect(() => {
    if (confirmed) onSessionRefresh?.();
  }, [confirmed, returnInvoiceId]);

  // A checkout redirect is only a hint. Serialize sync with manual requests and the status reload.
  useEffect(() => setPolls(0), [returnInvoiceId]);
  useEffect(() => {
    if (!shouldPoll || billing.loading || busy || syncingId) return;
    const timer = window.setTimeout(() => {
      setPolls(n => n + 1);
      void handleSyncInvoice(returned, true);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [shouldPoll, returnInvoiceId, billing.loading, busy, syncingId, polls]);

  const plans = plansReq.data?.plans ?? [];
  const providersConfigured = b?.providersConfigured ?? { dodo: false, sepay: false };
  const isPayable = (inv: BillingInvoice) => canManage && verified && !billing.error &&
    !unverifiedReturn && !b?.checkoutReview && !pendingChange && inv.status === "PENDING" &&
    (inv.provider !== "dodo" || (inv.id !== returnInvoiceId && !!inv.providerRef && inv.workspaceId === session?.workspace?.id)) &&
    Date.parse(inv.expiresAt ?? "") > Date.now() &&
    (inv.provider === "dodo" || inv.provider === "sepay") && providersConfigured[inv.provider];
  const openInvoice = pendingInvoice && isPayable(pendingInvoice) ? pendingInvoice : invoices?.find(isPayable);
  const activeQrInvoice = openInvoice?.provider === "sepay" && openInvoice.qrUrl ? openInvoice : null;
  const activeDodoPending = openInvoice?.provider === "dodo" && isAllowedCheckoutUrl(openInvoice.checkoutUrl)
    ? openInvoice : null;

  useEffect(() => {
    if (!openInvoice?.expiresAt) return;
    const timer = setTimeout(billing.reload, Math.max(0, Date.parse(openInvoice.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [openInvoice?.expiresAt]);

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
  const currentTier = b?.effectivePlan ?? session?.workspace?.effectivePlan ?? "FREE";

  useEffect(() => {
    if (!pendingChange) return;
    if (b?.effectivePlan === pendingChange) {
      setNotice(t("billing.planChangedOk", { plan: pendingChange }));
      setPendingChange(null);
      onSessionRefresh?.();
      return;
    }
    let tries = 0;
    const timer = setInterval(() => {
      billing.reload();
      if (++tries >= 12) clearInterval(timer);
    }, 5000);
    return () => clearInterval(timer);
  }, [pendingChange, b?.effectivePlan]);

  async function startCheckout(plan: "PRO" | "TEAM" | "AGENCY", provider: CheckoutProvider) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const inv = await api.billingCheckout({ plan, provider });
      if (inv.mode === "pending_change") {
        if (inv.checkoutUrl && isAllowedCheckoutUrl(inv.checkoutUrl)) window.location.assign(inv.checkoutUrl);
        setPendingChange(inv.plan);
        setPendingInvoice(null);
        billing.reload();
        return;
      }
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
      billing.reload();
      setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncInvoice(invoice: BillingInvoice | undefined, automatic = false) {
    if (!invoice || syncingId || busy || billing.loading || billing.error || !canSyncInvoice(invoice)) return;
    const invoiceId = invoice.id;
    setSyncingId(invoiceId);
    if (!automatic) {
      setErr(null);
      setNotice(null);
    }
    try {
      const updated = await api.billingSyncInvoice(invoiceId);
      if (!automatic) setNotice(t("billing.syncDone", { status: updated.status }));
      if (pendingInvoice?.id === updated.id) setPendingInvoice(updated);
      if (updated.status === "PAID" && updated.id !== returnInvoiceId) onSessionRefresh?.();
    } catch (e) {
      if (!automatic) setErr(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      billing.reload();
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

  const usageRows = usageMetrics(b);
  const hasOpenInvoice = !!openInvoice || invoices?.some(inv => inv.status === "PENDING" && (!inv.expiresAt || Date.parse(inv.expiresAt) > Date.now()));
  const cannotBuy = !b || b.isSelfHostedExempt || !canManage || !verified || billing.loading || !!billing.error || !!syncingId ||
    !plansReq.data?.plans?.length || !!plansReq.error || b?.checkoutReview || hasOpenInvoice ||
    unverifiedReturn || awaitingPayment;
  const noCheckoutProviders =
    Boolean(b) &&
    !b?.isSelfHostedExempt &&
    !providersConfigured.dodo &&
    !providersConfigured.sepay;

  function setupAction() {
    if (!b || billing.error || billing.loading || busy || syncingId || !canManage || !verified ||
        b.isSelfHostedExempt || b.checkoutReview || pendingChange || hasOpenInvoice ||
        (b.status !== "ACTIVE" && b.status !== "TRIALING") ||
        (isReturn && (!confirmed || returned.plan !== b.effectivePlan)) ||
        (selectedPlan && selectedPlan !== b.effectivePlan)) return null;

    if (session?.controlPlaneOnly) {
      const byoc = session.byoc;
      if (!byoc?.connected || byoc.missingRequired?.length || byoc.tokenVerified === false)
        return { href: "/onboarding", label: vi ? "Kết nối Cloudflare" : "Connect Cloudflare" };
      if (!b.usage.domains && !byoc.domains?.length && !byoc.primaryDomain)
        return { href: byoc.hasStoredToken ? "/onboarding?step=2" : "/onboarding",
          label: vi ? "Chọn tên miền và địa chỉ nhận" : "Choose a domain and mailbox" };
      return { href: "/console/byoc", label: vi ? "Kiểm tra DNS và thư thử" : "Check DNS and test delivery" };
    }
    if (b.usage.domains === 0)
      return { href: "/console/domains", label: t("switcher.addDomain") };
    if (b.usage.aliases?.used === 0)
      return { href: "/console/aliases?new=1", label: vi ? "Tạo bí danh" : "Create alias" };
    return { href: "/inbox", label: vi ? "Mở hộp thư" : "Open mailbox" };
  }
  const nextAction = setupAction();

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
      {billing.error ? (
        <div className="row wrap">
          <ErrorBanner message={billing.error} />
          <button type="button" onClick={billing.reload}>{t("common.retry")}</button>
        </div>
      ) : unverifiedReturn && !billing.loading ? (
        <div className="banner warn row wrap" role="status">
          {vi ? "Chưa xác minh được hóa đơn trong không gian này. Kiểm tra trước khi thanh toán lại."
            : "Invoice not verified for this workspace. Check billing before paying again."}
          <Link to="/console/billing" className="btn small">{t("console.navBilling")}</Link>
        </div>
      ) : confirmed ? (
        <div className="banner ok">{t("billing.returnSucceeded")}</div>
      ) : returnResult === "cancelled" ? (
        <div className="banner" role="status">{t("billing.returnCancelled")}</div>
      ) : returnResult === "failed" ? (
        <ErrorBanner message={t("billing.returnFailed")} />
      ) : awaitingPayment && !b?.checkoutReview ? (
        <div className="banner row wrap" role="status">
          {shouldPoll ? t("billing.returnPending") : vi ? "Chưa xác nhận thanh toán. Kiểm tra hóa đơn trước khi trả tiền lại."
            : "Payment unconfirmed. Check your invoice before paying again."}
          {canSyncInvoice(returned) ? (
            <button type="button" disabled={!!syncingId || billing.loading} onClick={() => void handleSyncInvoice(returned)}>
              {t("billing.syncStatus")}
            </button>
          ) : null}
        </div>
      ) : returned?.status === "FAILED" || returned?.status === "EXPIRED" ? (
        <ErrorBanner message={t("billing.returnFailed")} />
      ) : null}
      {notice ? <div className="banner ok">{notice}</div> : null}
      {err ? <ErrorBanner message={err} /> : null}

      {nextAction && (
        <div className="card row spread wrap" style={{ gap: 12 }}>
          <b>{vi ? "Bước tiếp theo" : "Next step"}</b>
          <Link to={nextAction.href} className="btn primary small">{nextAction.label}</Link>
        </div>
      )}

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
              disabled={!!syncingId || billing.loading}
              onClick={() => void handleSyncInvoice(activeDodoPending)}
            >
              {syncingId === activeDodoPending.id ? t("common.working") : t("billing.syncStatus")}
            </button>
          </div>
        </div>
      ) : null}

      {usageRows.length > 0 ? (
        <div className="card stack" style={{ gap: 12 }}>
          <div className="row spread wrap">
            <h2 style={{ fontSize: 16, margin: 0 }}>{t("billing.usageTitle")} · {currentTier}</h2>
            <button type="button" className="small ghost" disabled={billing.loading || busy || !!syncingId}
              onClick={billing.reload}><IconRefresh size={14} /> {t("common.refresh")}</button>
          </div>
          <div className="usage-grid">
            {usageRows.map((u) => (
              <ProgressBar key={u.label} label={u.label} value={u.value} limit={u.limit} />
            ))}
          </div>
        </div>
      ) : null}

      {session?.isOperator && !session.controlPlaneOnly &&
        <details className="card" onToggle={e=>setShowReviews(e.currentTarget.open)}>
          <summary>{lang()==="vi" ? "Đối soát thanh toán" : "Payment review"} · REVIEW</summary>
          {showReviews && <ReviewPanel />}
        </details>}
      {session?.isOperator && !session.controlPlaneOnly && (
        <details className="card">
          <summary>{lang() === "vi" ? "Quản lý hạn mức gói" : "Manage plan limits"}</summary>
          <div className="row wrap">
            {(["PRO","TEAM","AGENCY"] as const).map(tier =>
              <button key={tier} type="button" aria-pressed={editPlan === tier} onClick={() => setEditPlan(tier)}>{tier}</button>)}
          </div>
          {editPlan && <PlanEditor key={editPlan} plan={editPlan} refresh={plansReq.reload} />}
        </details>
      )}

      {noCheckoutProviders ? (
        <div
          className="banner warn stack"
          role="status"
          style={{ gap: 4, flexDirection: "column", alignItems: "stretch" }}
        >
          <b>{t("billing.noProvidersTitle")}</b>
          <span style={{ fontSize: 13 }}>{t("billing.noProvidersDesc")}</span>
        </div>
      ) : null}

      {pendingChange ? (
        <div className="banner row wrap" role="status">
          {t("billing.planChangePending", { plan: pendingChange })}
          {!billing.error && canManage && verified && !b?.checkoutReview && !unverifiedReturn && b?.pendingChangeUrl && isAllowedCheckoutUrl(b.pendingChangeUrl) &&
            <a className="btn small primary" href={b.pendingChangeUrl} rel="noopener noreferrer">{t("billing.continuePayment")}</a>}
          <button type="button" className="small" onClick={() => billing.reload()}>
            {t("billing.syncStatus")}
          </button>
        </div>
      ) : null}
      {b?.checkoutReview ? <p className="banner warn" role="status">{lang() === "vi"
        ? "Cần đối soát hóa đơn cũ. Hãy đồng bộ trạng thái bên dưới hoặc liên hệ hỗ trợ trước khi trả tiền."
        : "Earlier invoices require review. Sync their status below or contact support before paying."}</p>
        : !awaitingPayment && !unverifiedReturn && hasOpenInvoice && <p role="status">{lang() === "vi"
        ? "Hoàn tất hóa đơn đang chờ hoặc đợi hết hạn trước khi mua gói khác."
        : "Finish your pending payment or wait for it to expire before starting another checkout."}</p>}
      <p className="muted">{t("mkt.faq2A")}</p>
      {providersConfigured.sepay && !hasActiveDodoSub && (
        <p className="muted">{lang() === "vi"
          ? "VietQR trả trước 30 ngày. Thẻ Dodo tự gia hạn theo tháng."
          : "VietQR prepays 30 days. Dodo cards renew monthly."}</p>
      )}
      {plansReq.error && <div className="row wrap">
        <ErrorBanner message={plansReq.error} />
        <button type="button" onClick={plansReq.reload}>{t("common.retry")}</button>
      </div>}
      {plansReq.loading && !plans.length && <SkeletonCards count={4} />}
      <div className="console-pricing-grid">
        {plans.map((p) => {
          const isCurrent = currentTier === p.tier;
          const isSelected = selectedPlan === p.tier && !isCurrent;
          const isPopular = p.tier === "PRO";
          return (
            <div
              key={p.tier}
              ref={(el) => {
                planRefs.current[p.tier] = el;
              }}
              style={{ display: "flex", flexDirection: "column" }}
            >
              <PricingCard
                plan={isCurrent && b ? { ...p, ...b.entitlements } : p}
                variant="console"
                isPopular={isPopular}
                isCurrent={isCurrent}
                isSelected={isSelected}
              >
                {p.tier !== "FREE" ? (
                  <div className="billing-cta-group" style={{ marginTop: "auto" }}>
                    <button
                      type="button"
                      className="small primary block"
                      disabled={cannotBuy || busy || !!pendingChange || isCurrent || !providersConfigured.dodo}
                      title={!providersConfigured.dodo ? t("billing.dodoUnavailable") : undefined}
                      onClick={() => void startCheckout(p.tier as "PRO" | "TEAM" | "AGENCY", "dodo")}
                    >
                      {hasActiveDodoSub ? t("billing.switchPlanDodo") : t("billing.upgradeDodo")}
                    </button>
                    {providersConfigured.sepay && !hasActiveDodoSub ? (
                      <button
                        type="button"
                        className="small block"
                        disabled={cannotBuy || busy || !!pendingChange || isCurrent}
                        onClick={() => void startCheckout(p.tier as "PRO" | "TEAM" | "AGENCY", "sepay")}
                      >
                        {t("billing.upgradeSepayShort")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </PricingCard>
            </div>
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
                  const canPay = isPayable(inv) && isAllowedCheckoutUrl(inv.checkoutUrl);
                  const canSync = canSyncInvoice(inv);
                  return (
                    <tr key={inv.id}>
                      <td><b>{inv.plan}</b></td>
                      <td>{String(inv.provider).toUpperCase()}</td>
                      <td>
                        {inv.currency === "VND"
                          ? formatVnd(inv.amountCents)
                          : `$${((inv.chargedAmount ?? inv.amountCents) / 100).toFixed(2)}`}
                        {inv.refundedAmount ? <div>{lang()==="vi" ? "Đã hoàn" : "Refunded"} ${(inv.refundedAmount / 100).toFixed(2)}</div> : null}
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
                              disabled={!!syncingId || billing.loading || !!billing.error}
                              onClick={() => void handleSyncInvoice(inv)}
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
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errObj, setErrObj] = useState<unknown>(null);
  const [freshInvite, setFreshInvite] = useState<{
    email: string;
    inviteUrl: string;
    expiresAt?: string;
  } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ userId: string; email: string } | null>(null);

  const callerRole = members.data?.workspace.role ?? session?.workspace?.role ?? "member";
  const canManage = callerRole === "owner" || callerRole === "admin";
  const selfUserId = session?.user?.id ?? null;
  const seats = members.data?.seats;
  const seatsFull = Boolean(seats && seats.used >= seats.limit);
  const invitations = members.data?.invitations ?? [];
  const activeLang: "en" | "vi" = lang() === "vi" ? "vi" : "en";

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !canManage) return;
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      const added = await api.inviteWorkspaceMember({
        email: email.trim(),
        displayName: name.trim() || undefined,
        role,
        lang: activeLang,
      });
      setEmail("");
      setName("");
      if (added.inviteUrl) {
        setFreshInvite({
          email: added.email,
          inviteUrl: added.inviteUrl,
          expiresAt: added.expiresAt,
        });
      }
      setNotice(
        added.emailSent === false
          ? t("console.inviteCreatedNoMail", { email: added.email, role: added.role })
          : t("console.inviteSentOk", { email: added.email, role: added.role }),
      );
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleResendInvite(invitationId: string) {
    setResendingId(invitationId);
    setErrObj(null);
    setNotice(null);
    try {
      const resent = await api.resendWorkspaceInvitation(invitationId, activeLang);
      if (resent.inviteUrl) {
        setFreshInvite({
          email: resent.email,
          inviteUrl: resent.inviteUrl,
          expiresAt: resent.expiresAt,
        });
      }
      setNotice(t("team.inviteResent", { email: resent.email }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setResendingId(null);
    }
  }

  async function handleRevokeInvite(invitationId: string) {
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.revokeWorkspaceInvitation(invitationId);
      setNotice(t("console.inviteRevoked"));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(userId: string, memberEmail: string, nextRole: WorkspaceRole) {
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.updateWorkspaceMemberRole(userId, nextRole);
      setNotice(t("console.memberRoleUpdated", { email: memberEmail, role: nextRole }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveMember() {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    setBusy(true);
    setErrObj(null);
    setNotice(null);
    try {
      await api.removeWorkspaceMember(target.userId);
      setNotice(t("console.memberRemoved", { email: target.email }));
      members.reload();
    } catch (e2) {
      setErrObj(e2);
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
          <span className={`pill ${seatsFull ? "conflict" : "ready"}`}>
            {t("console.seatsCounter", { used: seats.used, limit: seats.limit })}
          </span>
        ) : null}
      </div>

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {errObj ? <EntitlementErrorBanner error={errObj} /> : null}

      {seatsFull && seats ? (
        <div
          className="banner warn row spread wrap"
          role="status"
          style={{ gap: 10 }}
        >
          <div className="stack" style={{ gap: 2 }}>
            <b>{t("team.seatsFullTitle", { used: seats.used, limit: seats.limit })}</b>
            <span style={{ fontSize: 13 }}>{t("team.seatsFullDesc")}</span>
          </div>
          <Link to="/console/billing?plan=TEAM" className="btn primary small">
            {t("billing.upgradeQuotaCta")}
          </Link>
        </div>
      ) : null}

      {freshInvite ? (
        <div
          className="banner ok stack"
          role="status"
          style={{ gap: 8, flexDirection: "column", alignItems: "stretch" }}
        >
          <div className="row spread wrap" style={{ gap: 8 }}>
            <b>{t("team.inviteLinkCalloutTitle", { email: freshInvite.email })}</b>
            <CopyButton text={freshInvite.inviteUrl} label={t("team.copyInvite")} small />
          </div>
          <code className="mono-box" style={{ wordBreak: "break-all" }}>
            {freshInvite.inviteUrl}
          </code>
          <span className="faint" style={{ fontSize: 12.5 }}>
            {t("team.inviteLinkCalloutDesc")}
          </span>
        </div>
      ) : null}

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
                      <div className="row wrap" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="small"
                          disabled={busy || resendingId === inv.id}
                          onClick={() => void handleResendInvite(inv.id)}
                        >
                          {resendingId === inv.id ? t("common.working") : t("team.resendInvite")}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busy || resendingId === inv.id}
                          onClick={() => void handleRevokeInvite(inv.id)}
                        >
                          {t("console.revokeInvite")}
                        </button>
                      </div>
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

  const navGroups: Array<{
    title: string;
    items: Array<{ id: ConsoleSection; to: string; label: string; Icon: typeof IconCloud }>;
  }> = [
    {
      title: t("console.opsGroup"),
      items: [
        { id: "overview", to: "/console", label: t("console.navOverview"), Icon: IconGauge },
        ...(!controlPlaneOnly
          ? [
              { id: "domains" as const, to: "/console/domains", label: t("nav.domains"), Icon: IconGlobe },
              { id: "aliases" as const, to: "/console/aliases", label: t("nav.aliases"), Icon: IconAlias },
              { id: "contacts" as const, to: "/console/contacts", label: t("nav.contacts"), Icon: IconUsers },
            ]
          : []),
      ],
    },
    {
      title: t("console.orgGroup"),
      items: [
        { id: "team", to: "/console/team", label: t("console.navTeam"), Icon: IconUsers },
        { id: "billing", to: "/console/billing", label: t("console.navBilling"), Icon: IconCreditCard },
        { id: "byoc", to: "/console/byoc", label: t("console.navByoc"), Icon: IconCloud },
        { id: "ai", to: "/console/ai", label: t("console.navAi"), Icon: IconSparkles },
      ],
    },
    {
      title: t("console.prefsGroup"),
      items: [
        { id: "security", to: "/console/security", label: t("console.navSecurity"), Icon: IconShieldCheck },
        { id: "preferences", to: "/console/preferences", label: t("console.navPreferences"), Icon: IconSliders },
      ],
    },
  ];
  const activeId: ConsoleSection =
    section === "preferences" || section === "overview" || section === "byoc" || section === "billing" || section === "team" || section === "ai" || section === "security" || section === "domains" || section === "aliases" || section === "contacts"
      ? section
      : "overview";

  return (
    <div className="console-layout">
      <aside className="console-nav" ref={navRef} aria-label={t("console.title")}>
        <span className="rail-heading">{t("console.title")}</span>
        {navGroups.map((group) => (
          <div key={group.title} className="console-nav-group">
            <span className="console-nav-group-title">{group.title}</span>
            {group.items.map(({ id, to, label, Icon }) => (
              <Link key={id} to={to} className={`rail-link${activeId === id ? " active" : ""}`}>
                <Icon size={17} />
                <span className="rail-link-label">{label}</span>
              </Link>
            ))}
          </div>
        ))}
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
              <AiEngineCard session={session} />
            </div>
          ) : section === "security" ? (
            <ConsoleSecurity
              session={session}
              controlPlaneOnly={controlPlaneOnly}
              onSessionRefresh={onSessionRefresh}
            />
          ) : section === "preferences" ? (
            <div className="console-content console-preferences">
              <Settings embedded />
            </div>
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
