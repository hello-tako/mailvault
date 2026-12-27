import type { SaasSessionView } from "@mailvault/shared";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { IconAlias, IconCloud, IconCreditCard, IconGlobe, IconHeartPulse, IconRefresh, IconSparkles, IconUsers } from "../../components/Icons";
import { ErrorBanner, Loading, ProgressBar, SkeletonCards } from "../../components/ui";
import { guardrailTone } from "./helpers";

export function ConsoleOverview({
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
  const aliasesUsed = b?.usage.aliases?.used ?? 0;
  const aliasesLimit = b?.usage.aliases?.limit ?? b?.entitlements.aliasesLimit ?? 0;
  const overviewMetrics =
    b && !b.isSelfHostedExempt
      ? [
          { label: t("billing.usageSeats"), value: b.usage.seats, limit: b.entitlements.seatsLimit },
          { label: t("billing.usageDomains"), value: b.usage.domains, limit: b.entitlements.domainsLimit },
          { label: t("billing.usageAliases"), value: aliasesUsed, limit: aliasesLimit },
          { label: t("billing.usageSends"), value: b.usage.sendsToday, limit: b.entitlements.sendsPerDayLimit },
          { label: t("billing.usageAi"), value: b.usage.aiRequestsToday, limit: b.entitlements.aiRequestsPerDay },
        ]
      : [];
  const nearQuotaLimit = overviewMetrics.some((m) => m.limit > 0 && m.value / m.limit >= 0.8);
  const opsData = ops.data;

  return (
    <div className="page stack g-20">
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
          <span className="faint t-xs">{t("console.kpiPlan")}</span>
          {billing.loading && !billing.data ? (
            <Loading />
          ) : billing.error && !billing.data ? (
            <>
              <span className="kpi-value">{t("common.dash")}</span>
              <span className="pill error w-fit">
                {t("status.error")}
              </span>
            </>
          ) : (
            <>
              <span className="kpi-value">
                {billing.data?.effectivePlan ?? billing.data?.plan ?? t("common.dash")}
              </span>
              {billing.data ? (
                <span className="pill ready w-fit">
                  {billing.data.isSelfHostedExempt
                    ? t("billing.selfHostedBadge")
                    : billing.data.status}
                </span>
              ) : null}
            </>
          )}
        </div>
        <div className="kpi-card">
          <span className="faint t-xs">{t("console.kpiByoc")}</span>
          {!session ? (
            <span className="kpi-value t-h3">{t("common.dash")}</span>
          ) : (
            <>
              <span className="kpi-value t-h3">
                {byoc?.connected ? t("console.connected") : t("console.notReady")}
              </span>
              <span className="faint t-xs">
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
          <span className="faint t-xs">{t("console.kpiNode")}</span>
          {fleet.loading && !fleet.data ? (
            <Loading />
          ) : fleet.error && !fleet.data ? (
            <>
              <span className="kpi-value t-h3">{t("common.dash")}</span>
              <span className="faint t-xs">{t("status.error")}</span>
            </>
          ) : (
            <>
              <span className="kpi-value t-h3">
                {fleet.data?.node?.currentVersion ? `v${fleet.data.node.currentVersion}` : t("common.dash")}
              </span>
              <span className="faint t-xs">
                {fleet.data?.node?.customDomain ?? t("console.noNodeYet")}
              </span>
            </>
          )}
        </div>
        <div className="kpi-card">
          <span className="faint t-xs">{t("console.kpiQuota")}</span>
          {billing.loading && !billing.data ? (
            <Loading />
          ) : billing.error && !billing.data ? (
            <>
              <span className="kpi-value t-h3">{t("common.dash")}</span>
              <span className="faint t-xs">{t("status.error")}</span>
            </>
          ) : billing.data ? (
            <>
              <span className="kpi-value t-h3">
                {t("console.perDay", { n: billing.data.entitlements.sendsPerDayLimit })}
              </span>
              <span className="faint t-xs">
                {t(
                  billing.data.entitlements.domainsLimit === 1
                    ? "console.domainsCount"
                    : "console.domainsCountPlural",
                  { n: billing.data.entitlements.domainsLimit },
                )}
              </span>
            </>
          ) : (
            <span className="kpi-value t-h3">{t("common.dash")}</span>
          )}
        </div>
      </div>
      )}

      <div className="console-bento-grid">
        <div className="console-bento-main stack g-16">
          {overviewMetrics.length > 0 ? (
            <div className="card stack g-12">
              <div className="row spread wrap g-8">
                <h2 className="t-lg m-0">{t("console.usagePanelTitle")}</h2>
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
        <div className="card stack g-14">
          <div className="row spread wrap g-8">
            <div className="row g-8">
              <IconHeartPulse className="c-accent" size={18} />
              <h2 className="t-lg m-0">{t("ops.title")}</h2>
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
                  <span className="faint t-xs">{t("ops.d1Status")}</span>
                  <div className="row spread mt-4">
                    <span className={`pill ${opsData.checks.d1.status === "ok" ? "ready" : "error"}`}>
                      {opsData.checks.d1.status.toUpperCase()}
                    </span>
                    <b className="mono t-sm">{opsData.checks.d1.latencyMs}ms</b>
                  </div>
                </div>
                <div className="ops-stat">
                  <span className="faint t-xs">{t("ops.r2Status")}</span>
                  <div className="row spread mt-4">
                    <span className={`pill ${opsData.checks.r2.status === "ok" ? "ready" : "error"}`}>
                      {opsData.checks.r2.status.toUpperCase()}
                    </span>
                    <b className="mono t-sm">{opsData.checks.r2.latencyMs}ms</b>
                  </div>
                </div>
                {opsData.delivery ? (
                  <>
                    <div className="ops-stat">
                      <span className="faint t-xs">{t("ops.delivery24h")}</span>
                      <b className="t-h3">
                        {opsData.delivery.last24h.deliveryRatePct}%
                      </b>
                      <span className="faint t-xs">
                        {t("ops.bounceRate", { pct: opsData.delivery.last24h.bounceRatePct })} ({opsData.delivery.last24h.total})
                      </span>
                    </div>
                    <div className="ops-stat">
                      <span className="faint t-xs">{t("ops.delivery7d")}</span>
                      <b className="t-h3">
                        {opsData.delivery.last7d.deliveryRatePct}%
                      </b>
                      <span className="faint t-xs">
                        {t("ops.bounceRate", { pct: opsData.delivery.last7d.bounceRatePct })} ({opsData.delivery.last7d.total})
                      </span>
                    </div>
                  </>
                ) : null}
              </div>

              {opsData.backlog ? (
                <div className="row wrap g-8 items-center">
                  <span className="faint t-xs fw-6">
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
                <div className="stack g-10">
                  <div className="row spread wrap g-8">
                    <b className="t-sm">{t("ops.guardrailsTitle")}</b>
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
        </div>

        <div className="console-tiles">
          <Link to="/console/byoc" className="console-tile">
            <span className="console-tile-icon"><IconCloud size={18} /></span>
            <div>
              <b>{t("console.navByoc")}</b>
              <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileByocDesc")}</p>
            </div>
          </Link>
          <Link to="/console/billing" className="console-tile">
            <span className="console-tile-icon"><IconCreditCard size={18} /></span>
            <div>
              <b>{t("console.navBilling")}</b>
              <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileBillingDesc")}</p>
            </div>
          </Link>
          <Link to="/console/team" className="console-tile">
            <span className="console-tile-icon"><IconUsers size={18} /></span>
            <div>
              <b>{t("console.navTeam")}</b>
              <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileTeamDesc")}</p>
            </div>
          </Link>
          <Link to="/console/ai" className="console-tile">
            <span className="console-tile-icon"><IconSparkles size={18} /></span>
            <div>
              <b>{t("console.navAi")}</b>
              <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileAiDesc")}</p>
            </div>
          </Link>
          {!controlPlaneOnly ? (
            <>
              <Link to="/console/domains" className="console-tile">
                <span className="console-tile-icon"><IconGlobe size={18} /></span>
                <div>
                  <b>{t("nav.domains")}</b>
                  <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileDomainsDesc")}</p>
                </div>
              </Link>
              <Link to="/console/aliases" className="console-tile">
                <span className="console-tile-icon"><IconAlias size={18} /></span>
                <div>
                  <b>{t("nav.aliases")}</b>
                  <p className="muted mt-3 mb-0 ml-0 mr-0 t-xs">{t("console.tileAliasesDesc")}</p>
                </div>
              </Link>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
