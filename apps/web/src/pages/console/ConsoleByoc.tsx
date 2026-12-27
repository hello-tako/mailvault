import { useEffect, useRef, useState } from "react";
import type { ByocDeliverabilityResult, ByocDomainSummary, ByocProbeResult, ByocProvisioningEventView, FleetNodeHealthResult, SaasSessionView } from "@mailvault/shared";
import { api, ApiClientError } from "../../lib/api";
import { relativeTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Link } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { ByocCloudCard } from "../../components/ByocCloudCard";
import { IconHeartPulse, IconKey, IconRefresh, IconSent, IconTrash, IconWrench } from "../../components/Icons";
import { ConfirmDialog, CopyButton, DomainBadge, EntitlementErrorBanner, ErrorBanner, Loading, PageHeader } from "../../components/ui";
import { authPillTone, checkTone, deliverabilityScoreClass } from "./helpers";

export function ConsoleByoc({
  session,
  isOperator,
  onSessionRefresh,
  part = "infra",
}: {
  session: SaasSessionView | null;
  isOperator: boolean;
  onSessionRefresh?: () => void;
  /**
   * One page, three jobs, now in three places: "infra" (connection, node, deployments) is
   * BYOC infrastructure, "domains" (the Cloudflare domains control center) sits under
   * Domains, and "fleet" (release & rolling upgrade) is operator-only under Operations.
   */
  part?: "infra" | "domains" | "fleet";
}) {
  const showInfra = part === "infra";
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
      setErrObj(e);
    } finally {
      setBusy(false);
    }
  }

  const health = fleetHealth.data;

  return (
    <div className={part === "infra" ? "page stack g-16" : "stack g-16"}>
      {showInfra ? <PageHeader title={t("console.navByoc")} lede={t("console.tileByocDesc")} /> : null}

      {notice ? <div className="banner ok" role="status">{notice}</div> : null}
      {warn ? <div className="banner warn" role="status">{warn}</div> : null}
      {errObj ? <EntitlementErrorBanner error={errObj} /> : null}

      {showInfra ? (
      <ByocCloudCard
        onChanged={() => {
          domains.reload();
          deployments.reload();
          fleet.reload();
          fleetHealth.reload();
          if (eventsLoaded) void loadEvents();
          onSessionRefresh?.();
        }}
      />
      ) : null}

      {part === "domains" && (byocConnected || domains.loading || domains.error || (domains.data?.items?.length ?? 0) > 0) ? (
        <div className="card stack g-12">
          <div className="row spread wrap g-8">
            <h2 className="t-lg m-0">{t("console.connectedDomains")}</h2>
            {byocConnected ? (
              <Link to="/onboarding?step=2&addDomain=1" className="btn primary small">
                {t("console.addDomainBtn")}
              </Link>
            ) : null}
          </div>

          {domains.loading && !domains.data ? (
            <Loading />
          ) : domains.error ? (
            <div className="row spread wrap g-8">
              <ErrorBanner message={domains.error} />
              <button type="button" className="small ghost" onClick={() => domains.reload()}>
                {t("common.retry")}
              </button>
            </div>
          ) : (domains.data?.items?.length ?? 0) === 0 ? (
            <p className="muted m-0 t-sm">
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
                    <div className="row spread wrap g-10">
                      <div className="row wrap g-6 items-center">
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

                      <div className="row wrap g-6">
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

                    <div className="row wrap faint g-12 t-xs">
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
                      <div className="stack g-10 pt-8 rule-top">
                        <div className="deliv-head">
                          <div className={`deliv-score ${deliverabilityScoreClass(deliv.score)}`}>
                            {deliv.score}
                          </div>
                          <div className="stack g-4">
                            <div className="row wrap g-6">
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
                            <span className="faint t-xs">
                              {deliv.sendingIdentity ?? deliv.domain}
                            </span>
                          </div>
                        </div>

                        <div className="deliv-checks">
                          {deliv.checks.map((chk) => (
                            <div key={chk.id} className="deliv-check">
                              <span className={`pill ${checkTone(chk.status)}`}>{chk.label}</span>
                              <span className="faint t-xs">
                                {chk.summary}
                              </span>
                            </div>
                          ))}
                        </div>

                        {deliv.driftItems.length > 0 ? (
                          <div className="banner warn stack g-4 col items-stretch">
                            <b>{t("console.driftDetected")}</b>
                            {deliv.driftItems.map((dr) => (
                              <div className="t-xs" key={dr.id}>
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
                        } g-8 flex-wrap`}
                        role="status"
                      >
                        {probeState.error ? (
                          <span>{probeState.error}</span>
                        ) : probeState.result?.arrived ? (
                          <div className="row wrap g-8 items-center">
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
                              <span className="faint t-xs">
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

      {showInfra ? (
      <div className="card stack g-12">
        <div className="row spread wrap g-8">
          <div className="row wrap g-8 items-center">
            <h2 className="t-lg m-0">{t("billing.fleetTitle")}</h2>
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
          <div className="row wrap g-6">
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
          <div className="row wrap g-6 items-center">
            <span className="faint t-xs">{t("fleet.bindingsLabel")}:</span>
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
            className="banner warn stack g-8 col items-stretch"
            role="status"
          >
            <div className="row spread wrap g-8">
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
              <p className="muted m-0 t-sm">
                {health.changelog}
              </p>
            ) : null}
          </div>
        ) : null}

        {rotatedKey ? (
          <div
            className="banner ok stack g-8 col items-stretch"
            role="status"
          >
            <div className="row spread wrap g-8">
              <b className="row g-6">
                <IconKey size={15} />
                <span>{t("byoc.accessKeyTitle")}</span>
              </b>
              <div className="row wrap g-6">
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
            <code className="mono-box break-all">
              {showRotatedKey ? rotatedKey : "•".repeat(Math.min(32, rotatedKey.length))}
            </code>
            <span className="faint t-xs">{t("byoc.accessKeyHint")}</span>
          </div>
        ) : null}

        <div className="row wrap g-8">
          <input className="fill-160 maxw-220"
            aria-label={t("console.workerNameLabel")}
            value={workerName}
            onChange={(e) => {
              workerNameTouchedRef.current = true;
              setWorkerName(e.target.value);
            }}
            placeholder="mail-vault"
          />
          <input className="fill-220 maxw-300"
            aria-label={t("console.customDomainLabel")}
            value={customDomain}
            onChange={(e) => {
              customDomainTouchedRef.current = true;
              setCustomDomain(e.target.value);
            }}
            placeholder="mail.yourdomain.com"
          />
          <button type="button" className="primary small" disabled={busy} onClick={() => void deployBundle()}>
            {busy ? t("fleet.upgrading") : t("billing.fleetBtn")}
          </button>
        </div>
      </div>

      ) : null}

      {showInfra && (deployments.data?.items?.length ?? 0) > 0 ? (
        <div className="card">
          <h2 className="t-lg mb-12">{t("cloud.deploymentsTitle")}</h2>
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

      {showInfra ? (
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
        <div className="fold-body stack g-10">
          <div className="row spread wrap g-8">
            <span className="muted t-xs">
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
            <p className="muted m-0 t-sm">
              {t("console.noProvisioningEvents")}
            </p>
          ) : (
            <ul className="record-list m-0">
              {events.map((ev) => {
                const detailText = JSON.stringify(ev.detail ?? {}, null, 2);
                const hasDetail = detailText !== "{}";
                return (
                  <li key={ev.id} className="stack g-6">
                    <div className="row spread wrap g-8">
                      <div className="row wrap g-6">
                        <span className="pill neutral">{ev.eventType}</span>
                        {ev.domainName ? <b>{ev.domainName}</b> : null}
                      </div>
                      <div className="row wrap g-6">
                        <span className="faint t-xs">
                          {relativeTime(ev.createdAt)}
                        </span>
                        {hasDetail ? <CopyButton text={detailText} small /> : null}
                      </div>
                    </div>
                    {hasDetail ? (
                      <pre className="m-0 t-2xs pre-wrap break-word c-muted maxh-180 ov-auto"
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
      ) : null}

      {part === "fleet" && isOperator ? (
        <details className="fold">
          <summary>{t("cloud.operatorTitle")}</summary>
          <div className="fold-body">
            <form className="stack g-10" onSubmit={(e) => void publishRelease(e)}>
              <div className="row wrap g-8">
                <input className="maxw-160"
                  aria-label={t("cloud.releaseVer")}
                  value={releaseVer}
                  onChange={(e) => setReleaseVer(e.target.value)}
                  placeholder={t("cloud.releaseVer")}
                />
                <input className="fill-220"
                  aria-label={t("cloud.releaseNotes")}
                  value={releaseNotes}
                  onChange={(e) => setReleaseNotes(e.target.value)}
                  placeholder={t("cloud.releaseNotes")}
                />
                <label className="btn small cursor-pointer">
                  <span>{releaseFileName || t("cloud.releaseFileLabel")}</span>
                  <input className="d-none"
                    type="file"
                    accept=".mjs,.js,text/javascript,application/javascript"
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
              <p className="faint m-0 t-xs">
                {t("cloud.releaseFileRequired")}
              </p>
            </form>
            {(fleet.data?.releases?.length ?? 0) > 0 ? (
              <div className="row wrap g-8">
                <select className="w-auto minw-160"
                  aria-label={t("cloud.releaseVer")}
                  value={rolloutVer || fleet.data!.releases[0]!.version}
                  onChange={(e) => setRolloutVer(e.target.value)}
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
