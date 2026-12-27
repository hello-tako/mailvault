import { useEffect, useRef, useState } from "react";
import { SAAS_PLAN_CATALOG, SAAS_PLAN_ORDER } from "@mailvault/shared/constants";
import type { BillingInvoice, PlanEntitlements, SaasSessionView } from "@mailvault/shared";
import { api, ApiClientError, type CheckoutProvider } from "../../lib/api";
import { formatVnd, relativeTime } from "../../lib/format";
import { copyText } from "../../lib/clipboard";
import { t } from "../../lib/i18n";
import { useRoute } from "../../lib/router";
import { useAsync } from "../../lib/useAsync";
import { PricingCard } from "../../components/PricingCard";
import { ConfirmDialog, ErrorBanner, ProgressBar } from "../../components/ui";
import { formatShortDate, isAllowedCheckoutUrl } from "./helpers";

export function ConsoleBilling({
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
  const planRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!selectedPlan) return;
    const el = planRefs.current[selectedPlan];
    if (el) {
      el.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
  }, [selectedPlan, plansReq.data]);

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
        {
          label: t("billing.usageAliases"),
          used: b.usage.aliases?.used ?? 0,
          limit: b.usage.aliases?.limit ?? b.entitlements.aliasesLimit,
        },
        { label: t("billing.usageSends"), used: b.usage.sendsToday, limit: b.entitlements.sendsPerDayLimit },
        { label: t("billing.usageAi"), used: b.usage.aiRequestsToday, limit: b.entitlements.aiRequestsPerDay },
      ]
    : [];
  const noCheckoutProviders =
    Boolean(b) &&
    !b?.isSelfHostedExempt &&
    !providersConfigured.dodo &&
    !providersConfigured.sepay;

  return (
    <div className="page stack g-20">
      <div className="page-head">
        <div>
          <h1>{t("console.navBilling")}</h1>
          <p>{t("console.tileBillingDesc")}</p>
        </div>
        <div className="row wrap g-8">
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
        <div className="card row spread wrap g-12">
          <div>
            <b>{t("billing.pendingTitle", { plan: activeDodoPending.plan })}</b>
            <p className="muted mt-4 mb-0 ml-0 mr-0 t-sm">
              {t("billing.pendingDesc")}
            </p>
          </div>
          <div className="row wrap g-8">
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
        <div className="card stack g-12">
          <h2 className="t-lg m-0">{t("billing.usageTitle")}</h2>
          <div className="usage-grid">
            {usageRows.map((u) => (
              <ProgressBar key={u.label} label={u.label} value={u.used} limit={u.limit} />
            ))}
          </div>
        </div>
      ) : null}

      {noCheckoutProviders ? (
        <div
          className="banner warn stack g-4 col items-stretch"
          role="status"
        >
          <b>{t("billing.noProvidersTitle")}</b>
          <span className="t-sm">{t("billing.noProvidersDesc")}</span>
        </div>
      ) : null}

      <div className="console-pricing-grid">
        {plans.map((p) => {
          const isCurrent = currentTier === p.tier;
          const isSelected = selectedPlan === p.tier && !isCurrent;
          const isPopular = p.tier === "PRO";
          return (
            <div className="d-flex col"
              key={p.tier}
              ref={(el) => {
                planRefs.current[p.tier] = el;
              }}
            >
              <PricingCard
                plan={p}
                variant="console"
                isPopular={isPopular}
                isCurrent={isCurrent}
                isSelected={isSelected}
              >
                {p.tier !== "FREE" ? (
                  <div className="billing-cta-group mt-auto">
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
          <div className="stack grow minw-220">
            <b>VietQR: {activeQrInvoice.plan} ({formatVnd(activeQrInvoice.amountCents)})</b>
            {b?.sepayBank ? (
              <div className="faint t-sm">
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
            <p className="muted m-0 t-sm">
              {t("billing.qrHint", { code: activeQrInvoice.paymentCode ?? "" })}
            </p>
            {activeQrInvoice.expiresAt ? (
              <span className="faint t-xs">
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
        <h2 className="t-lg mb-12">{t("cloud.invoicesTitle")}</h2>
        {(b?.invoices?.length ?? 0) === 0 ? (
          <p className="muted m-0 t-sm">{t("cloud.noInvoices")}</p>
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
                        <div className="row g-6">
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
