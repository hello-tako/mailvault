import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiClientError } from "../../lib/api";
import { withStepUp } from "../../lib/passkeys";
import { copyText } from "../../lib/clipboard";
import { fullTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Modal } from "../ui";
import { MailStatus, PreflightClassification } from "@mailvault/shared/constants";
import type { OwnerDomainHealResult, OwnerProbeAuthResults } from "@mailvault/shared";

/**
 * The Mail Setup wizard (plan W2, docs/DOMAIN-SETUP-WIZARD-2026-10-25.md): one screen that
 * takes a freshly added zone to "mail arrives and leaves" without leaving the dashboard.
 * Every mutation button here calls the same tested routes the rest of the Domains page
 * uses — the wizard's own contribution is the diagnosis, the order, and the copy-paste
 * for the one step an app cannot do for its owner.
 */

interface SetupResponse {
  domain: { id: string; zoneId: string; name: string; mailStatus: string; sendingStatus: string; sendingVia: string | null };
  token: { readsZone: boolean; hint: string | null };
  receiving: {
    classification: PreflightClassification;
    routing: boolean;
    catchAllOurs: boolean;
    mxCloudflare: number;
    mxForeign: number;
    mxProviders: string[];
  };
  dnsPublic: { resolvable: boolean | null };
  sending: { enabled: boolean; records: Array<Record<string, unknown>>; dmarcConflict: boolean };
  spf: { count: number; records: string[] };
  queueSubscription?: {
    subscribed: boolean;
    subscriptionId: string | null;
    domain: string;
    queueId: string | null;
    error?: string | null;
  };
  next: string[];
}

interface ProvisioningEventItem {
  id: string;
  step: string;
  status: string;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

const PROBE_INTERVAL_MS = 2500;
const PROBE_MAX_POLLS = 24;

const CLASS_KEY: Partial<Record<PreflightClassification, string>> = {
  [PreflightClassification.ReadyToProvision]: "cls.readyToProvision",
  [PreflightClassification.AlreadyConfigured]: "cls.alreadyConfigured",
  [PreflightClassification.MxConflict]: "cls.mxConflict",
  [PreflightClassification.CatchAllConflict]: "cls.catchAllConflict",
  [PreflightClassification.ZoneInactive]: "cls.zoneInactive",
  [PreflightClassification.UnsupportedZone]: "cls.unsupportedZone",
  [PreflightClassification.ApiPermissionError]: "cls.apiPermissionError",
};

function StepCard({
  tone,
  title,
  detail,
  children,
}: {
  tone: "ok" | "warn" | "error" | "quiet";
  title: string;
  detail?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className={`card setup-step ${tone}`} style={{ marginTop: 10 }}>
      <div className="row spread wrap">
        <b>{title}</b>
        {children}
      </div>
      {detail ? <div className="faint" style={{ marginTop: 6 }}>{detail}</div> : null}
    </div>
  );
}

export function SetupWizard({
  zoneId,
  onClose,
  onOpenSending,
  onChanged,
}: {
  zoneId: string;
  onClose: () => void;
  /** The sending half reuses the page's existing dialog — wizard shows its state here. */
  onOpenSending: () => void;
  onChanged: () => void;
}) {
  const [data, setData] = useState<SetupResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [subBusy, setSubBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [takeover, setTakeover] = useState(false);
  const [showTakeoverOption, setShowTakeoverOption] = useState(false);
  // W6: the one-button run and the alias local part it seeds.
  const [primaryLocal, setPrimaryLocal] = useState("hello");
  const [runResult, setRunResult] = useState<Array<{ id: string; status: string; detail: string }> | null>(null);
  // W4: one probe at a time — send, then poll every 2.5s up to 60s; the worker cleans up on arrival.
  const [probe, setProbe] = useState<{
    arrived: boolean;
    aliasId: string;
    messageId?: string;
    startedAt: number;
    authVerdict?: string | null;
    authResults?: OwnerProbeAuthResults | null;
  } | null>(null);
  const [probeElapsed, setProbeElapsed] = useState(0);
  const [probeBusy, setProbeBusy] = useState(false);
  const [deliv, setDeliv] = useState<OwnerDomainHealResult["deliverability"] | null>(null);
  const [delivBusy, setDelivBusy] = useState(false);
  const [healBusy, setHealBusy] = useState(false);
  const [events, setEvents] = useState<ProvisioningEventItem[] | null>(null);
  const [eventsBusy, setEventsBusy] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const pollCountRef = useRef(0);
  const probeRunIdRef = useRef(0);
  const loadSeqRef = useRef(0);
  const loadedZoneRef = useRef<string | null>(null);

  const stopProbePolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    probeRunIdRef.current += 1;
    pollInFlightRef.current = false;
    setProbeBusy(false);
  }, []);

  const checkProbeOnce = useCallback(
    async (aliasId: string, startedAt: number, runId: number) => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const r = await api.setupProbeStatus(zoneId, aliasId);
        if (probeRunIdRef.current !== runId) return;
        setProbeElapsed(Math.max(1, Math.round((Date.now() - startedAt) / 1000)));
        if (r.arrived) {
          stopProbePolling();
          setProbe({
            arrived: true,
            aliasId,
            messageId: r.messageId,
            startedAt,
            authVerdict: r.authVerdict ?? null,
            authResults: r.authResults ?? null,
          });
          setNotice(t("wiz.probeArrived"));
          onChanged();
        }
      } catch {
        if (probeRunIdRef.current === runId) {
          setProbeElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
        }
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [zoneId, onChanged, stopProbePolling],
  );

  const pollProbe = useCallback(
    (aliasId?: string, startedAtOverride?: number) => {
      const id = aliasId ?? probe?.aliasId;
      if (!id) return;
      const startedAt = startedAtOverride ?? probe?.startedAt ?? Date.now();
      stopProbePolling();
      const runId = probeRunIdRef.current;
      pollCountRef.current = 0;
      setProbeBusy(true);
      setProbeElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
      const tick = () => {
        if (probeRunIdRef.current !== runId) return;
        pollCountRef.current += 1;
        if (pollCountRef.current > PROBE_MAX_POLLS) {
          stopProbePolling();
          setProbeElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
          return;
        }
        setProbeElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
        void checkProbeOnce(id, startedAt, runId);
      };
      pollTimerRef.current = window.setInterval(tick, PROBE_INTERVAL_MS);
      tick();
    },
    [probe?.aliasId, probe?.startedAt, checkProbeOnce, stopProbePolling],
  );

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current;
    const zoneChanged = loadedZoneRef.current !== null && loadedZoneRef.current !== zoneId;
    loadedZoneRef.current = zoneId;
    if (zoneChanged) {
      setData(null);
      setRunResult(null);
      setTakeover(false);
      setShowTakeoverOption(false);
      setCopied(false);
      setProbe(null);
      setProbeElapsed(0);
      setDeliv(null);
      setEvents(null);
      setEventsError(null);
      stopProbePolling();
    }
    setError(null);
    void api
      .domainSetup(zoneId)
      .then((r) => {
        if (loadSeqRef.current !== seq) return;
        const parsed = r as unknown as SetupResponse;
        setData(parsed);
        if (parsed.domain?.id) {
          setDelivBusy(true);
          void api
            .domainDeliverability(parsed.domain.id)
            .then((dRes) => {
              if (loadSeqRef.current === seq) setDeliv(dRes);
            })
            .catch(() => {
              /* non-blocking deliverability lookup */
            })
            .finally(() => {
              if (loadSeqRef.current === seq) setDelivBusy(false);
            });
        }
      })
      .catch((e) => {
        if (loadSeqRef.current === seq) setError(e instanceof Error ? e.message : String(e));
      });
  }, [zoneId, stopProbePolling]);

  useEffect(() => {
    load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);

  useEffect(() => stopProbePolling, [stopProbePolling]);

  const loadEvents = useCallback(async () => {
    setEventsBusy(true);
    setEventsError(null);
    try {
      const res = await api.domainProvisioningEvents(zoneId);
      setEvents(res.items);
    } catch (e) {
      setEventsError(e instanceof ApiClientError ? e.message : String(e));
    } finally {
      setEventsBusy(false);
    }
  }, [zoneId]);

  async function runAutoHeal() {
    setHealBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.domainHeal(zoneId, { allowTakeover: takeover });
      setDeliv(res.deliverability);
      setNotice(
        res.repaired.length > 0
          ? t("console.healedSummary", {
              domain: res.domain,
              items: res.repaired.join(", "),
            })
          : t("console.healedNoChanges", { domain: res.domain }),
      );
      if (res.errors.length > 0) {
        setError(res.errors.join("; "));
      }
      onChanged();
      load();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    } finally {
      setHealBusy(false);
    }
  }

  async function enableEventSubscription() {
    setSubBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createDomainEventSubscription(zoneId);
      setCopied(false);
      setNotice(
        `${t("wiz.queueTitle")}: ${res.domain}${res.subscriptionId ? ` (${res.subscriptionId})` : ""} — ${t("common.saved")}`,
      );
      onChanged();
      load();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    } finally {
      setSubBusy(false);
    }
  }

  async function enableReceiving() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await withStepUp(() =>
        api.provisionDomains([zoneId], {
          allowCatchAllTakeover: takeover,
          allowMxTakeover: takeover,
        }),
      );
      const outcome = result.results[0];
      if (outcome?.ok) {
        setTakeover(false);
        setShowTakeoverOption(false);
        setNotice(t("wiz.receivingDone"));
        onChanged();
        load();
      } else {
        const msg = outcome?.error ?? t("dom.eProvision");
        setError(msg);
        if (outcome?.status === MailStatus.Conflict || /MX|catch-all|conflict/i.test(msg)) {
          setShowTakeoverOption(true);
        }
      }
    } catch (e) {
      const msg = e instanceof ApiClientError ? e.message : String(e);
      setError(msg);
      // Reveal the takeover checkbox without checking it — the owner must opt in explicitly.
      if (/MX|catch-all|conflict/i.test(msg)) setShowTakeoverOption(true);
    } finally {
      setBusy(false);
    }
  }

  const next = data?.next ?? [];
  const receivingOk = !!data && data.receiving.classification === PreflightClassification.AlreadyConfigured;
  const dnsProbeKnown = data?.dnsPublic.resolvable !== null && data?.dnsPublic.resolvable !== undefined;
  const canShowTakeover =
    showTakeoverOption ||
    data?.receiving.classification === PreflightClassification.MxConflict ||
    data?.receiving.classification === PreflightClassification.CatchAllConflict;
  const queueTarget = data ? data.domain.sendingVia ?? data.domain.name : "";
  const queueCmd = data
    ? `CF_API_TOKEN=<token> CF_ACCOUNT_ID=<account-id> ./scripts/ops/queues-subscription.sh ${zoneId} ${queueTarget}`
    : "";

  return (
    <Modal title={t("wiz.title", { name: data?.domain.name ?? "" })} onClose={onClose}>
      {error ? <div className="banner error">{error}</div> : null}
      {notice ? <div className="banner ok">{notice}</div> : null}
      {!data && !error ? <div className="banner">{t("common.loading")}</div> : null}

      {data ? (
        <>
          {/* Deliverability Health Score + 1-click Auto-Heal DNS & Subscriptions */}
          <div className="card setup-step quiet stack" style={{ marginTop: 10, gap: 10 }}>
            <div className="row spread wrap" style={{ gap: 10 }}>
              <div className="deliv-head">
                <div
                  className={`deliv-score ${
                    !deliv
                      ? ""
                      : deliv.score >= 85
                        ? "is-ok"
                        : deliv.score >= 60
                          ? "is-warn"
                          : "is-danger"
                  }`}
                >
                  {deliv ? deliv.score : "—"}
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <b>{t("deliverability.title")}</b>
                    {deliv ? (
                      <>
                        <span className="pill accent">
                          {t("deliverability.gradeLabel", { grade: deliv.grade })}
                        </span>
                        <span className={`pill ${deliv.spfLookups > 10 ? "error" : "neutral"}`}>
                          {t("deliverability.checkSpfLookups", { n: deliv.spfLookups })}
                        </span>
                      </>
                    ) : delivBusy ? (
                      <span className="pill neutral">{t("common.loading")}</span>
                    ) : null}
                  </div>
                  <span className="faint" style={{ fontSize: 12.5 }}>
                    {deliv?.sendingIdentity ?? data.domain.name}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="primary small"
                disabled={busy || healBusy || !data.token.readsZone}
                onClick={() => void runAutoHeal()}
              >
                {healBusy ? t("deliverability.healing") : t("deliverability.healFullBtn")}
              </button>
            </div>
            {deliv ? (
              <>
                <div className="deliv-checks">
                  {deliv.checks.map((chk) => (
                    <div key={chk.id} className="deliv-check">
                      <span
                        className={`pill ${
                          chk.status === "pass"
                            ? "ready"
                            : chk.status === "fail"
                              ? "error"
                              : chk.status === "warn"
                                ? "conflict"
                                : "neutral"
                        }`}
                      >
                        {chk.label}
                      </span>
                      <span className="faint" style={{ fontSize: 12.5 }}>
                        {chk.summary}
                      </span>
                    </div>
                  ))}
                </div>
                {deliv.recommendations.length > 0 ? (
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5 }} className="muted">
                    {deliv.recommendations.map((rec, idx) => (
                      <li key={idx}>{rec}</li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}
          </div>

          {/* The one button (W6): the whole clean-path chain, server-side. */}
          <div className="card setup-step quiet" style={{ marginTop: 10 }}>
            <div className="row spread wrap">
              <div>
                <b>{t("wiz.runTitle")}</b>
                <div className="faint" style={{ marginTop: 4 }}>{t("wiz.runDetail")}</div>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <input
                  aria-label={t("wiz.runLocal")}
                  placeholder="hello"
                  defaultValue={primaryLocal}
                  onChange={(e) => setPrimaryLocal(e.target.value.trim().toLowerCase())}
                  style={{ width: 110 }}
                />
                <button
                  type="button"
                  className="primary small"
                  disabled={busy || !data.token.readsZone}
                  title={data.token.readsZone ? undefined : t("wiz.tokenBad")}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    setNotice(null);
                    setRunResult(null);
                    void api
                      .domainSetupRun(zoneId, primaryLocal || undefined)
                      .then((r) => {
                        setRunResult(r.steps);
                        setNotice(r.ok ? t("wiz.runOk") : t("wiz.runBlocked"));
                        onChanged();
                        load();
                      })
                      .catch((e) => setError(e instanceof ApiClientError ? e.message : String(e)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("wiz.runButton")}
                </button>
              </div>
            </div>
            {runResult ? (
              <ol className="help-list" style={{ marginTop: 10 }}>
                {runResult.map((st) => (
                  <li key={st.id}>
                    <kbd>{t(`wiz.step.${st.id === "sending-via" ? "sendingVia" : st.id}`)}</kbd>
                    <span>
                      {st.status === "ok" ? "✓ " : st.status === "skipped" ? "· " : st.status === "blocked" ? "⚠ " : "✕ "}
                      {st.detail}
                    </span>
                  </li>
                ))}
              </ol>
            ) : null}
          </div>

          <StepCard
            tone={data.token.readsZone ? "quiet" : "error"}
            title={t("wiz.tokenTitle")}
            detail={data.token.readsZone ? t("wiz.tokenOk") : data.token.hint ?? t("wiz.tokenBad")}
          />

          <StepCard
            tone={receivingOk ? "ok" : data.token.readsZone ? "warn" : "quiet"}
            title={t("wiz.receivingTitle")}
            detail={
              receivingOk
                ? t("wiz.receivingOkDetail", {
                    mx: data.receiving.mxCloudflare,
                    dns: dnsProbeKnown
                      ? t(data.dnsPublic.resolvable ? "wiz.dnsSeen" : "wiz.dnsNotSeen")
                      : t("wiz.dnsUnknown"),
                  })
                : t("wiz.receivingPendingDetail", {
                    cls: t(CLASS_KEY[data.receiving.classification] ?? "cls.provisioningError"),
                    foreign: data.receiving.mxForeign,
                    providers: data.receiving.mxProviders.join(", ") || t("common.dash"),
                  })
            }
          >
            {next.includes("enable-receiving") ? (
              <span className="row wrap" style={{ gap: 8 }}>
                {canShowTakeover ? (
                  <label className="check small">
                    <input type="checkbox" checked={takeover} onChange={(e) => setTakeover(e.target.checked)} />
                    {t("wiz.takeoverTick")}
                  </label>
                ) : null}
                <button type="button" className="primary small" disabled={busy} onClick={() => void enableReceiving()}>
                  {t("wiz.enableReceiving")}
                </button>
              </span>
            ) : null}
          </StepCard>

          <StepCard
            tone={data.sending.enabled ? "ok" : data.token.readsZone ? "warn" : "quiet"}
            title={t("wiz.sendingTitle")}
            detail={
              data.sending.enabled
                ? t("wiz.sendingOkDetail", { via: data.domain.sendingVia ?? t("wiz.viaNone") })
                : t("wiz.sendingPendingDetail")
            }
          >
            <button type="button" className="small" onClick={onOpenSending}>
              {t(data.sending.enabled ? "wiz.reviewSending" : "wiz.enableSending")}
            </button>
          </StepCard>

          {next.includes("queue-subscription") ? (
            <StepCard
              tone="warn"
              title={t("wiz.queueTitle")}
              detail={
                <>
                  <div>{t("wiz.queueDetail")}</div>
                  {data.queueSubscription?.error ? (
                    <div style={{ marginTop: 4 }}>{data.queueSubscription.error}</div>
                  ) : null}
                  <details className="fold" style={{ marginTop: 8 }}>
                    <summary>{t("byoc.advancedManual")}</summary>
                    <div className="fold-body">
                      <code className="mono" style={{ display: "block", wordBreak: "break-all" }}>
                        {queueCmd}
                      </code>
                      <button
                        type="button"
                        className="ghost small"
                        style={{ marginTop: 6 }}
                        onClick={() => {
                          void copyText(queueCmd).then((ok) => {
                            if (ok) {
                              setCopied(true);
                              setNotice(t("wiz.queueCopied"));
                            }
                          });
                        }}
                      >
                        {t(copied ? "common.copied" : "wiz.queueCopy")}
                      </button>
                    </div>
                  </details>
                </>
              }
            >
              <button
                type="button"
                className="primary small"
                disabled={busy || subBusy}
                onClick={() => void enableEventSubscription()}
              >
                {t(subBusy ? "dom.enabling" : "aliases.enable")}
              </button>
            </StepCard>
          ) : null}

          {next.includes("spf-merge") ? (
            <StepCard tone="warn" title={t("wiz.spfTitle")} detail={data.spf.records.join(" | ")}>
              <span className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                <span className="faint">{t("wiz.spfDetail")}</span>
                <button
                  type="button"
                  className="small"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    setNotice(null);
                    void withStepUp(() => api.mergeSpf(zoneId))
                      .then((r) => {
                        setNotice(r.merged ? t("wiz.spfMerged", { content: r.content ?? "" }) : t("wiz.spfSkip", { reason: r.reason ?? "" }));
                        onChanged();
                        load();
                      })
                      .catch((e) => setError(e instanceof ApiClientError ? e.message : String(e)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("wiz.spfMerge")}
                </button>
              </span>
            </StepCard>
          ) : null}

          {receivingOk && data.sending.enabled ? (
            <StepCard
              tone={probe ? (probe.arrived ? "ok" : "warn") : "quiet"}
              title={t("wiz.probeTitle")}
              detail={
                probe ? (
                  probe.arrived ? (
                    <div className="stack" style={{ gap: 6 }}>
                      <span>{t("wiz.probeArrived")}</span>
                      {probe.authResults ? (
                        <div className="row wrap" style={{ gap: 6 }}>
                          {probe.authVerdict ? (
                            <span
                              className={`pill ${
                                probe.authVerdict.toLowerCase() === "pass" ? "ready" : "conflict"
                              }`}
                            >
                              {probe.authVerdict}
                            </span>
                          ) : null}
                          <span
                            className={`pill ${
                              probe.authResults.spf.toLowerCase() === "pass" ? "ready" : "error"
                            }`}
                          >
                            SPF: {probe.authResults.spf}
                          </span>
                          <span
                            className={`pill ${
                              probe.authResults.dkim.toLowerCase() === "pass" ? "ready" : "error"
                            }`}
                          >
                            DKIM: {probe.authResults.dkim}
                          </span>
                          <span
                            className={`pill ${
                              probe.authResults.dmarc.toLowerCase() === "pass" ? "ready" : "error"
                            }`}
                          >
                            DMARC: {probe.authResults.dmarc}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    t("wiz.probeWaiting")
                  )
                ) : (
                  t("wiz.probeDetail")
                )
              }
            >
              {probe && !probe.arrived ? (
                <span className="row" style={{ gap: 8 }}>
                  <span className="faint">{probeElapsed > 0 ? `${probeElapsed}s` : ""}</span>
                  <button
                    type="button"
                    className="small"
                    disabled={probeBusy}
                    onClick={() => pollProbe(probe.aliasId, probe.startedAt)}
                  >
                    {t(probeBusy ? "common.working" : "wiz.dnsRetry")}
                  </button>
                  {probeBusy ? (
                    <button type="button" className="ghost small" onClick={stopProbePolling}>
                      {t("common.cancel")}
                    </button>
                  ) : null}
                </span>
              ) : !probe ? (
                <button
                  type="button"
                  className="small"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    setNotice(null);
                    stopProbePolling();
                    void api
                      .sendSetupProbe(zoneId)
                      .then((r) => {
                        const startedAt = Date.now();
                        setProbe({ arrived: false, aliasId: r.aliasId, startedAt });
                        setNotice(t("wiz.probeSent", { address: r.probeAddress }));
                        pollProbe(r.aliasId, startedAt);
                      })
                      .catch((e) => setError(e instanceof ApiClientError ? e.message : String(e)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("wiz.probeSend")}
                </button>
              ) : null}
            </StepCard>
          ) : null}

          {next.includes("probe-dns") ? (
            <StepCard tone="error" title={t("wiz.dnsTitle")} detail={t("wiz.dnsDetail")}>
              <button type="button" className="small" disabled={busy} onClick={load}>
                {t("wiz.dnsRetry")}
              </button>
            </StepCard>
          ) : null}

          <details
            className="fold"
            style={{ marginTop: 10 }}
            onToggle={(e) => {
              if (e.currentTarget.open && events === null && !eventsBusy) {
                void loadEvents();
              }
            }}
          >
            <summary>{t("wiz.eventsTitle")}</summary>
            <div className="fold-body">
              <div className="row spread wrap" style={{ gap: 8 }}>
                <span className="faint">{data.domain.name}</span>
                <button
                  type="button"
                  className="ghost small"
                  disabled={eventsBusy}
                  onClick={() => void loadEvents()}
                >
                  {t(eventsBusy ? "common.loading" : "common.refresh")}
                </button>
              </div>
              {eventsError ? <div className="banner error" style={{ marginTop: 8 }}>{eventsError}</div> : null}
              {eventsBusy && events === null ? (
                <div className="faint" style={{ marginTop: 8 }}>{t("common.loading")}</div>
              ) : events && events.length === 0 ? (
                <div className="faint" style={{ marginTop: 8 }}>{t("dom.noSteps")}</div>
              ) : events && events.length > 0 ? (
                <ol className="help-list" style={{ marginTop: 8 }}>
                  {events.map((ev) => (
                    <li key={ev.id}>
                      <kbd>{ev.step}</kbd>
                      <span>
                        {ev.status ? `${ev.status} ` : ""}
                        <span className="faint">{fullTime(ev.createdAt) || ev.createdAt}</span>
                        {ev.detail ? (
                          <div className="mono faint" style={{ marginTop: 2, wordBreak: "break-word" }}>
                            {JSON.stringify(ev.detail)}
                          </div>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          </details>
        </>
      ) : null}
    </Modal>
  );
}
