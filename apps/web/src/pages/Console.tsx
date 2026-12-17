import { Suspense, lazy, useEffect, useState } from "react";
import {
  SAAS_PLAN_CATALOG,
  type BillingInvoice,
  type PlanEntitlements,
  type SaasSessionView,
  type WorkspaceRole,
} from "@mailvault/shared";
import { api, ApiClientError, type CheckoutProvider } from "../lib/api";
import { relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { registerPasskey, removePasskey } from "../lib/passkeys";
import { Link, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { ByocCloudCard } from "../components/ByocCloudCard";
import { AiEngineCard } from "../components/AiEngineCard";
import { EcosystemSuiteCard } from "../components/EcosystemSuiteCard";
import {
  IconAlias,
  IconCloud,
  IconCreditCard,
  IconGauge,
  IconGlobe,
  IconShieldCheck,
  IconSliders,
  IconSparkles,
  IconUsers,
} from "../components/Icons";
import { ConfirmDialog, ErrorBanner, Loading, SkeletonCards } from "../components/ui";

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

const PLAN_ORDER: Array<"FREE" | "PRO" | "TEAM" | "AGENCY"> = ["FREE", "PRO", "TEAM", "AGENCY"];

function formatVnd(amount: number): string {
  return `${amount.toLocaleString("vi-VN")}₫`;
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
          <p>{session?.workspace?.name ?? "MailVault Workspace"}</p>
        </div>
        <Link to="/onboarding" className="btn primary small">
          <IconSparkles size={14} />
          <span>{t("console.launch60s")}</span>
        </Link>
      </div>

      {billing.loading && fleet.loading ? (
        <SkeletonCards count={4} />
      ) : (
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiPlan")}</span>
          <span className="kpi-value">
            {billing.data?.effectivePlan ?? billing.data?.plan ?? session?.workspace?.plan ?? "FREE"}
          </span>
          <span className="pill ready" style={{ width: "fit-content" }}>
            {billing.data?.isSelfHostedExempt
              ? t("billing.selfHostedBadge")
              : (billing.data?.status ?? "ACTIVE")}
          </span>
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiByoc")}</span>
          <span className="kpi-value" style={{ fontSize: 20 }}>
            {byoc?.connected ? t("console.connected") : t("console.notReady")}
          </span>
          <span className="faint" style={{ fontSize: 12.5 }}>
            {byoc?.zones?.length ? `${byoc.zones.length} zone(s)` : t("console.connectHint")}
          </span>
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiNode")}</span>
          <span className="kpi-value" style={{ fontSize: 20 }}>
            {fleet.data?.node?.currentVersion ? `v${fleet.data.node.currentVersion}` : "—"}
          </span>
          <span className="faint" style={{ fontSize: 12.5 }}>
            {fleet.data?.node?.customDomain ?? t("console.noNodeYet")}
          </span>
        </div>
        <div className="kpi-card">
          <span className="faint" style={{ fontSize: 12.5 }}>{t("console.kpiQuota")}</span>
          <span className="kpi-value" style={{ fontSize: 20 }}>
            {billing.data?.entitlements.sendsPerDayLimit ?? 50}/day
          </span>
          <span className="faint" style={{ fontSize: 12.5 }}>
            {billing.data?.entitlements.domainsLimit ?? 1} domains
          </span>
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
  isOperator,
  onSessionRefresh,
}: {
  isOperator: boolean;
  onSessionRefresh?: () => void;
}) {
  const deployments = useAsync(() => api.cloudflareDeployments(), []);
  const fleet = useAsync(() => api.fleetStatus(), []);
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
          deployments.reload();
          fleet.reload();
          onSessionRefresh?.();
        }}
      />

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
            value={workerName}
            onChange={(e) => setWorkerName(e.target.value)}
            placeholder="mail-vault"
            style={{ flex: "1 1 160px", maxWidth: 220 }}
          />
          <input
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
                  <th>Account</th>
                  <th>Domain</th>
                  <th>Status</th>
                  <th>Started</th>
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

      {isOperator ? (
        <details className="fold">
          <summary>{t("cloud.operatorTitle")}</summary>
          <div className="fold-body">
            <form className="stack" style={{ gap: 10 }} onSubmit={(e) => void publishRelease(e)}>
              <div className="row wrap" style={{ gap: 8 }}>
                <input
                  value={releaseVer}
                  onChange={(e) => setReleaseVer(e.target.value)}
                  placeholder={t("cloud.releaseVer")}
                  style={{ maxWidth: 160 }}
                />
                <input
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
    plansReq.data?.plans?.length ? plansReq.data.plans : PLAN_ORDER.map((k) => SAAS_PLAN_CATALOG[k]);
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
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1600);
    } catch {
      /* ignore */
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
            <article
              key={p.tier}
              className={`pricing-card${isCurrent ? " is-current" : ""}${isSelected ? " is-selected" : ""}${isPopular && !isSelected ? " is-popular" : ""}`}
            >
              <div className="row spread wrap" style={{ gap: 6 }}>
                <h3 style={{ fontSize: 16, margin: 0 }}>{p.name}</h3>
                {isCurrent ? (
                  <span className="pill ready">{t("cloud.currentPlanBadge")}</span>
                ) : isSelected ? (
                  <span className="pill accent">{t("billing.selectedPlanBadge", { plan: p.tier })}</span>
                ) : isPopular ? (
                  <span className="pill accent">{t("cloud.recommendedBadge")}</span>
                ) : null}
              </div>

              <div className="pricing-price">
                {p.priceUsdMonthly === 0 ? (
                  <>
                    <strong>{t("cloud.freePrice")}</strong>
                    <div className="faint" style={{ width: "100%", fontSize: 12.5 }} aria-hidden="true">
                      &nbsp;
                    </div>
                  </>
                ) : (
                  <>
                    <strong>${p.priceUsdMonthly}</strong>
                    <span className="faint">{t("cloud.perMonth")}</span>
                    <div className="faint" style={{ width: "100%", fontSize: 12.5 }}>
                      {formatVnd(p.priceVndMonthly)}
                      {t("cloud.perMonth")}
                    </div>
                  </>
                )}
              </div>

              <ul className="pricing-features">
                <li>✓ {t("cloud.featureSeats", { n: p.seatsLimit })}</li>
                <li>✓ {t("cloud.featureDomains", { n: p.domainsLimit })}</li>
                <li>✓ {t("cloud.featureAliases", { n: p.aliasesLimit })}</li>
                <li>✓ {t("cloud.featureSends", { n: p.sendsPerDayLimit })}</li>
                <li>✓ {t("cloud.featureAi", { n: p.aiRequestsPerDay })}</li>
                <li className={p.byocFleetAutoUpdate ? "" : "faint"}>
                  {p.byocFleetAutoUpdate ? "✓" : "—"} {t("cloud.featureFleet")}
                </li>
                <li className={p.sharedInbox ? "" : "faint"}>
                  {p.sharedInbox ? "✓" : "—"} {t("cloud.featureShared")}
                </li>
              </ul>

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
            </article>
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
                  <th>Plan</th>
                  <th>Provider</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Created</th>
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
              placeholder={t("cloud.inviteEmail")}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              style={{ flex: "1 1 220px" }}
            />
            <input
              type="text"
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

        {(members.data?.items?.length ?? 0) === 0 ? (
          <p className="muted" style={{ margin: 0 }}>{t("cloud.noMembers")}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Role</th>
                  <th>Joined</th>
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
                  <th>Email</th>
                  <th>Role</th>
                  <th>Status</th>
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
  const { data, loading, reload } = useAsync(() => api.securityStatus(), []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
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

  async function drop(id: string) {
    setBusy(true);
    setStatus(null);
    try {
      await removePasskey(id);
      setStatus({ tone: "ok", text: t("set.passRemoved") });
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

  return (
    <div className="card stack">
      <div>
        <h2 style={{ fontSize: 17 }}>{t("set.passTitle")}</h2>
        <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>{t("set.passIntro")}</p>
      </div>

      {loading && !data ? (
        <p className="faint" style={{ margin: 0 }}>{t("common.loading")}</p>
      ) : (
        <>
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
                    <button type="button" className="ghost small" disabled={busy} onClick={() => void drop(p.id)}>
                      {t("common.remove")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="banner">{t("set.passNone")}</div>
          )}

          {status ? (
            <div className={`banner ${status.tone === "ok" ? "ok" : "error"}`}>{status.text}</div>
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
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function handleChangePw(e: React.FormEvent) {
    e.preventDefault();
    if (newPw.length < 8) return;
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
              <input
                id="sec-cur-pw"
                type="password"
                required={hasPassword}
                placeholder={t("console.currentPwHint")}
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
              />
            </div>
            <div className="field" style={{ flex: "1 1 200px" }}>
              <label htmlFor="sec-new-pw">{t("auth.newPassword")}</label>
              <input
                id="sec-new-pw"
                type="password"
                required
                minLength={8}
                placeholder="••••••••"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
              />
            </div>
            <button type="submit" className="primary small" disabled={busy || newPw.length < 8}>
              {busy ? t("common.working") : t("console.updatePwBtn")}
            </button>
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
                    <th>Device</th>
                    <th>IP</th>
                    <th>Created</th>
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
  const controlPlaneOnly = Boolean(session?.controlPlaneOnly);
  const isOperator = Boolean((session?.isOperator ?? true) && !controlPlaneOnly);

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
      <aside className="console-nav" aria-label={t("console.title")}>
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
            <ConsoleByoc isOperator={isOperator} onSessionRefresh={onSessionRefresh} />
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
