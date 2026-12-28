import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  LedgerCurrencyTotal,
  LedgerEntryView,
  LedgerMerchantTotal,
  LedgerMonthPoint,
  LedgerOverview,
  LedgerSubscriptionView,
} from "@mailvault/shared";
import { BriefingCard } from "../components/BriefingCard";
import { IconChevronLeft, IconChevronRight, IconMoreHorizontal } from "../components/Icons";
import { cssVars, ErrorBanner, Loading, Menu, Modal } from "../components/ui";
import { api, ApiClientError } from "../lib/api";
import { t, useLang } from "../lib/i18n";
import { Link, navigate, useRoute } from "../lib/router";

/**
 * The ledger (M4): what the mailbox learned about money, read from receipts, orders,
 * renewals and trials as they arrived. Totals are per currency — yen and dong are never
 * added together — and every amount shows the line of the mail it came from.
 */

const ZERO_DECIMAL = new Set(["JPY", "VND", "KRW", "IDR"]);

export function money(amountMinor: number, currency: string, lang: string): string {
  const digits = ZERO_DECIMAL.has(currency) ? 0 : 2;
  try {
    return new Intl.NumberFormat(lang === "vi" ? "vi-VN" : "en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amountMinor / 10 ** digits);
  } catch {
    return `${(amountMinor / 10 ** digits).toFixed(digits)} ${currency}`;
  }
}

function thisMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(month: string, lang: string, short = false): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  // vi-VN's short month is "Thg 7"/"tháng 7" — too wide under a 26px bar. "T7" is how
  // Vietnamese writes it on a calendar.
  if (short && lang === "vi") return `T${m}`;
  return new Intl.DateTimeFormat(lang === "vi" ? "vi-VN" : "en-US", {
    month: short ? "short" : "long",
    ...(short ? {} : { year: "numeric" }),
  }).format(new Date(y, m - 1, 1));
}

function dayLabel(iso: string, lang: string): string {
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  // vi-VN's "28 thg 12" wraps in a 44px column; a bare 28/12 is how dates are written there.
  if (lang === "vi") return `${d.getDate()}/${d.getMonth() + 1}`;
  return new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" }).format(d);
}

/**
 * The currency the bars and the headline figure speak: the one the mailbox pays in most
 * often this month (entries, then live subscriptions), not the one with the biggest digits —
 * 245.000 ₫ of one Shopee order must not outrank five yen receipts.
 */
export function mainCurrency(
  entries: Pick<LedgerEntryView, "currency" | "amountMinor">[],
  subs: Pick<LedgerSubscriptionView, "currency" | "status">[],
  series: LedgerMonthPoint[],
  totals: LedgerCurrencyTotal[],
): string | null {
  const score = new Map<string, number>();
  const bump = (c: string | null | undefined, w: number) => {
    if (c) score.set(c, (score.get(c) ?? 0) + w);
  };
  for (const e of entries) if (e.amountMinor !== null) bump(e.currency, 10);
  for (const s of subs) if (s.status !== "cancelled") bump(s.currency, 3);
  for (const p of series) for (const x of p.totals) if (x.amountMinor > 0) bump(x.currency, 1);
  for (const x of totals) bump(x.currency, 0);
  let best: string | null = null;
  let bestN = -1;
  for (const [c, n] of score) if (n > bestN) [best, bestN] = [c, n];
  return best;
}

/** Trials, and charges within a week, are the rows worth a visible "I cancelled it" button. */
export function cancelSoon(s: Pick<LedgerSubscriptionView, "status" | "dueInDays">): boolean {
  if (s.status === "cancelled") return false;
  if (s.status === "trial") return true;
  return s.dueInDays !== null && s.dueInDays >= 0 && s.dueInDays <= 7;
}

function dueText(s: LedgerSubscriptionView): string | null {
  if (s.dueInDays === null || s.status === "cancelled") return null;
  const d = s.dueInDays;
  const when = d < 0 ? t("ledger.duePast") : d === 0 ? t("ledger.dueToday") : d === 1 ? t("ledger.dueTomorrow") : t("ledger.dueIn", { n: d });
  return s.status === "trial" ? t("ledger.trialEnds", { when }) : t("ledger.charges", { when });
}

export function Ledger() {
  const lang = useLang();
  const { query } = useRoute();
  const focusSub = query.get("sub");
  const [month, setMonth] = useState(query.get("month") ?? thisMonth());
  const [data, setData] = useState<LedgerOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState<LedgerSubscriptionView | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.ledger(month));
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : t("common.error"));
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!focusSub || !data) return;
    document.querySelector(`[data-sub="${CSS.escape(focusSub)}"]`)?.scrollIntoView({ block: "center" });
  }, [focusSub, data]);

  const active = useMemo(() => (data?.subscriptions ?? []).filter((s) => s.status !== "cancelled"), [data]);
  const cancelled = useMemo(() => (data?.subscriptions ?? []).filter((s) => s.status === "cancelled"), [data]);
  const isCurrent = month === thisMonth();

  return (
    <div className="ledger" data-testid="ledger">
      <header className="ledger-head">
        <h1>{t("ledger.title")}</h1>
        <div className="ledger-month" role="group" aria-label={t("ledger.month")}>
          <button type="button" className="icon-btn" aria-label={t("ledger.prevMonth")} onClick={() => setMonth((m) => shiftMonth(m, -1))}>
            <IconChevronLeft size={15} />
          </button>
          <span className="ledger-month-label">{monthLabel(month, lang)}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("ledger.nextMonth")}
            disabled={isCurrent}
            onClick={() => setMonth((m) => shiftMonth(m, 1))}
          >
            <IconChevronRight size={15} />
          </button>
        </div>
        {data && data.pendingAi > 0 ? <span className="ledger-meta">{t("ledger.aiPending", { n: data.pendingAi })}</span> : null}
      </header>

      {/* While another month loads, the one on screen stays but reads as stale. */}
      <div className={`ledger-body${loading && data ? " is-stale" : ""}`} aria-busy={loading}>
        {isCurrent ? <BriefingCard variant="panel" /> : null}
        {error ? <ErrorBanner message={error} onRetry={() => void load()} retrying={loading} /> : null}
        {toast ? (
          <div className="banner ok" role="status">
            {toast}
          </div>
        ) : null}

        {loading && !data ? (
          <Loading />
        ) : data ? (
          <>
            <Totals
              totals={data.totals}
              series={data.series}
              month={month}
              lang={lang}
              main={mainCurrency(data.entries, data.subscriptions, data.series, data.totals)}
            />

            <div className="ledger-grid">
              <section className="ledger-sec" aria-labelledby="ledger-subs">
                <h2 id="ledger-subs">
                  {t("ledger.subscriptions")}
                  <span className="ledger-count">{active.length}</span>
                </h2>
                {active.length === 0 ? (
                  <p className="ledger-empty">{t("ledger.noSubs")}</p>
                ) : (
                  <ul className="ledger-list">
                    {active.map((s) => (
                      <SubscriptionRow
                        key={s.id}
                        sub={s}
                        lang={lang}
                        focused={s.id === focusSub}
                        onCancel={() => setCancelling(s)}
                      />
                    ))}
                  </ul>
                )}
                {cancelled.length > 0 ? (
                  <details className="ledger-cancelled">
                    <summary>{t("ledger.cancelledN", { n: cancelled.length })}</summary>
                    <ul className="ledger-list">
                      {cancelled.map((s) => (
                        <SubscriptionRow
                          key={s.id}
                          sub={s}
                          lang={lang}
                          focused={false}
                          onReactivate={async () => {
                            await api.ledgerSubscriptionStatus(s.id, "active");
                            await load();
                          }}
                        />
                      ))}
                    </ul>
                  </details>
                ) : null}
              </section>

              <section className="ledger-sec" aria-labelledby="ledger-merchants">
                <h2 id="ledger-merchants">{t("ledger.byMerchant")}</h2>
                <MerchantTable merchants={data.merchants} totals={data.totals} lang={lang} />
              </section>
            </div>

            <section className="ledger-sec" aria-labelledby="ledger-entries">
              <h2 id="ledger-entries">
                {t("ledger.entries")}
                <span className="ledger-count">{data.entries.length}</span>
              </h2>
              {data.entries.length === 0 ? (
                <p className="ledger-empty">{t("ledger.noEntries")}</p>
              ) : (
                <ul className="ledger-entries">
                  {data.entries.map((e) => (
                    <EntryRow
                      key={e.id}
                      entry={e}
                      lang={lang}
                      editing={editing === e.id}
                      onEdit={() => setEditing(e.id)}
                      onDone={async (changed) => {
                        setEditing(null);
                        if (changed) await load();
                      }}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>

      {cancelling ? (
        <CancelDialog
          sub={cancelling}
          sharedWith={
            (data?.subscriptions ?? []).filter(
              (s) => s.id !== cancelling.id && s.aliasId && s.aliasId === cancelling.aliasId && s.status !== "cancelled",
            ).length
          }
          onClose={() => setCancelling(null)}
          onDone={async (burned) => {
            setCancelling(null);
            setToast(burned ? t("ledger.cancelledBurned", { alias: cancelling.aliasAddress ?? "" }) : t("ledger.cancelledOk"));
            window.setTimeout(() => setToast(null), 6000);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

function Totals({
  totals,
  series,
  month,
  lang,
  main,
}: {
  totals: LedgerCurrencyTotal[];
  series: LedgerMonthPoint[];
  month: string;
  lang: string;
  main: string | null;
}) {
  // The headline figure is the main currency; the others follow, smaller, never summed.
  const ordered = [...totals].sort((a, b) => Number(b.currency === main) - Number(a.currency === main));
  const values = series.map((p) => p.totals.find((x) => x.currency === main)?.amountMinor ?? 0);
  const max = Math.max(1, ...values);
  return (
    <section className="ledger-totals" aria-label={t("ledger.spent")}>
      <div className="ledger-total-figs">
        <span className="ledger-label">{t("ledger.spentIn", { month: monthLabel(month, lang) })}</span>
        {totals.length === 0 ? (
          <span className="ledger-total-main">—</span>
        ) : (
          <div className="ledger-total-list">
            {ordered.map((x, i) => (
              <span key={x.currency} className={i === 0 ? "ledger-total-main" : "ledger-total-alt"} data-currency={x.currency}>
                {money(x.amountMinor, x.currency, lang)}
              </span>
            ))}
          </div>
        )}
      </div>
      {main ? (
        <figure className="ledger-trend">
          <figcaption className="ledger-trend-cap">{t("ledger.sixMonths", { currency: main })}</figcaption>
          <div className="ledger-bars" role="img" aria-label={t("ledger.sixMonths", { currency: main })} data-currency={main}>
            {series.map((p, i) => (
              <div key={p.month} className={`ledger-bar${p.month === month ? " is-now" : ""}`} title={money(values[i] ?? 0, main, lang)}>
                <span className="ledger-bar-track">
                  <span className="ledger-bar-fill" style={cssVars({ "--h": `${Math.round(((values[i] ?? 0) / max) * 100)}%` })} />
                </span>
                <span className="ledger-bar-label">{monthLabel(p.month, lang, true)}</span>
              </div>
            ))}
          </div>
        </figure>
      ) : null}
    </section>
  );
}

function SubscriptionRow({
  sub,
  lang,
  focused,
  onCancel,
  onReactivate,
}: {
  sub: LedgerSubscriptionView;
  lang: string;
  focused: boolean;
  onCancel?: () => void;
  onReactivate?: () => Promise<void>;
}) {
  const due = dueText(sub);
  const soon = sub.status !== "cancelled" && sub.dueInDays !== null && sub.dueInDays >= 0 && sub.dueInDays <= 3;
  const showCancel = Boolean(onCancel) && cancelSoon(sub);
  const items = [
    ...(onCancel && !showCancel ? [{ id: "cancel", label: t("ledger.markCancelled"), onSelect: onCancel }] : []),
    ...(sub.lastMessageId
      ? [{ id: "open", label: t("ledger.openMail"), onSelect: () => navigate(`/messages/${encodeURIComponent(sub.lastMessageId!)}`) }]
      : []),
    ...(sub.aliasId
      ? [{ id: "alias", label: t("ledger.openAlias"), onSelect: () => navigate(`/settings/addresses/${encodeURIComponent(sub.aliasId!)}`) }]
      : []),
    ...(onReactivate ? [{ id: "react", label: t("ledger.reactivate"), onSelect: () => void onReactivate() }] : []),
  ];
  return (
    <li className={`ledger-sub${showCancel ? " has-cancel" : ""}${focused ? " is-focused" : ""}${sub.status === "cancelled" ? " is-cancelled" : ""}`} data-sub={sub.id}>
      <div className="ledger-sub-main">
        <span className="ledger-merchant">{sub.merchant}</span>
        <span className="ledger-sub-meta">
          {sub.status === "trial" ? <span className="ledger-tag">{t("ledger.trial")}</span> : null}
          {sub.aliasAddress ? (
            <Link to={`/settings/addresses/${encodeURIComponent(sub.aliasId ?? "")}`} className="ledger-alias" title={t("ledger.openAlias")}>
              {sub.aliasAddress}
            </Link>
          ) : null}
          {sub.aliasStatus === "DISABLED" ? <span className="ledger-tag">{t("ledger.aliasOff")}</span> : null}
        </span>
      </div>
      <div className="ledger-sub-side">
        <span className="ledger-amount">
          {sub.amountMinor !== null && sub.currency ? money(sub.amountMinor, sub.currency, lang) : "—"}
          {sub.period ? <span className="ledger-period">/{t(`ledger.per.${sub.period}`)}</span> : null}
        </span>
        {due ? <span className={`ledger-due${soon ? " is-soon" : ""}`}>{due}</span> : null}
        {sub.status === "cancelled" && sub.cancelledAt ? (
          <span className="ledger-due">{t("ledger.cancelledOn", { day: dayLabel(sub.cancelledAt, lang) })}</span>
        ) : null}
      </div>
      <div className="ledger-sub-actions">
        {showCancel ? (
          <button type="button" className="small" onClick={onCancel}>
            {t("ledger.cancelBtn")}
          </button>
        ) : null}
        {items.length > 0 ? <Menu ariaLabel={t("common.more")} items={items} label={<IconMoreHorizontal size={15} />} triggerClassName="icon-btn ledger-more" /> : null}
      </div>
    </li>
  );
}

function MerchantTable({
  merchants,
  totals,
  lang,
}: {
  merchants: LedgerMerchantTotal[];
  totals: LedgerCurrencyTotal[];
  lang: string;
}) {
  if (merchants.length === 0) return <p className="ledger-empty">{t("ledger.noSpend")}</p>;
  const byCurrency = new Map(totals.map((x) => [x.currency, x.amountMinor]));
  return (
    <ul className="ledger-merchants">
      {merchants.slice(0, 12).map((m) => {
        const share = Math.max(0, Math.min(1, m.amountMinor / Math.max(1, byCurrency.get(m.currency) ?? 1)));
        return (
          <li key={`${m.merchantKey}-${m.currency}`}>
            <span className="ledger-merchant">{m.merchant}</span>
            <span className="ledger-share" aria-hidden="true">
              <span style={cssVars({ "--w": `${Math.round(share * 100)}%` })} />
            </span>
            <span className="ledger-amount">{money(m.amountMinor, m.currency, lang)}</span>
            <span className="ledger-n">×{m.count}</span>
          </li>
        );
      })}
    </ul>
  );
}

const CURRENCIES = ["JPY", "VND", "USD", "EUR", "GBP", "SGD", "AUD", "CAD", "KRW"];

function EntryRow({
  entry,
  lang,
  editing,
  onEdit,
  onDone,
}: {
  entry: LedgerEntryView;
  lang: string;
  editing: boolean;
  onEdit: () => void;
  onDone: (changed: boolean) => Promise<void>;
}) {
  const digits = entry.currency && ZERO_DECIMAL.has(entry.currency) ? 0 : 2;
  const [amount, setAmount] = useState(entry.amountMinor !== null ? String(entry.amountMinor / 10 ** digits) : "");
  const [currency, setCurrency] = useState(entry.currency ?? "JPY");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const n = Number(amount.replace(/[^\d.]/g, ""));
    if (!Number.isFinite(n) || n < 0) return;
    setBusy(true);
    try {
      const d = ZERO_DECIMAL.has(currency) ? 0 : 2;
      await api.ledgerEntryPatch(entry.id, { amountMinor: Math.round(n * 10 ** d), currency });
      await onDone(true);
    } finally {
      setBusy(false);
    }
  };

  const items = [
    { id: "open", label: t("ledger.openMail"), onSelect: () => navigate(`/messages/${encodeURIComponent(entry.messageId)}`) },
    { id: "edit", label: t("ledger.editAmount"), onSelect: onEdit },
    {
      id: "dismiss",
      label: t("ledger.notMoney"),
      onSelect: () => void api.ledgerEntryPatch(entry.id, { dismiss: true }).then(() => onDone(true)),
    },
  ];

  return (
    <li className="ledger-entry" data-entry={entry.id}>
      <span className="ledger-date">{dayLabel(entry.occurredAt, lang)}</span>
      <div className="ledger-entry-main">
        <span className="ledger-entry-top">
          <span className="ledger-merchant">{entry.merchant}</span>
          <span className="ledger-kind">{t(`ledger.kind.${entry.kind}`)}</span>
          {entry.source === "ai" ? (
            <span className="ledger-tag" title={t("ledger.aiTitle")}>
              AI
            </span>
          ) : null}
        </span>
        {entry.evidence ? (
          <span className="ledger-evidence" title={entry.subject ?? undefined}>
            {entry.evidence}
          </span>
        ) : null}
      </div>
      {editing ? (
        <form
          className="ledger-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            aria-label={t("ledger.amount")}
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            autoFocus
          />
          <select aria-label={t("ledger.currency")} value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <button type="submit" className="small" disabled={busy}>
            {t("common.save")}
          </button>
          <button type="button" className="ghost small" onClick={() => void onDone(false)}>
            {t("common.cancel")}
          </button>
        </form>
      ) : (
        <span className="ledger-amount">
          {entry.amountMinor !== null && entry.currency ? (
            <>
              {entry.kind === "refund" ? "−" : ""}
              {money(entry.amountMinor, entry.currency, lang)}
            </>
          ) : entry.kind === "shipping" || entry.kind === "trial" ? (
            ""
          ) : (
            <span className="ledger-unknown">{t("ledger.unknownAmount")}</span>
          )}
        </span>
      )}
      <Menu ariaLabel={t("common.more")} items={items} label={<IconMoreHorizontal size={15} />} triggerClassName="icon-btn ledger-more" />
    </li>
  );
}

function CancelDialog({
  sub,
  sharedWith,
  onClose,
  onDone,
}: {
  sub: LedgerSubscriptionView;
  sharedWith: number;
  onClose: () => void;
  onDone: (burned: boolean) => Promise<void>;
}) {
  const [burn, setBurn] = useState(Boolean(sub.aliasId) && sharedWith === 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={t("ledger.cancelTitle", { merchant: sub.merchant })} onClose={onClose}>
      <div className="stack g-12 ledger-cancel">
        <p className="m-0">{t("ledger.cancelLede")}</p>
        {sub.aliasId && sub.aliasAddress ? (
          <label className="ledger-burn">
            <input type="checkbox" checked={burn} onChange={(e) => setBurn(e.target.checked)} />
            <span>
              <strong>{t("ledger.burnLabel", { alias: sub.aliasAddress })}</strong>
              <span className="field-hint">
                {sharedWith > 0 ? t("ledger.burnShared", { n: sharedWith }) : t("ledger.burnHint")}
              </span>
            </span>
          </label>
        ) : null}
        {error ? <ErrorBanner message={error} /> : null}
        <div className="row g-8 ledger-cancel-actions">
          {sub.aliasId ? (
            <Link to={`/settings/addresses/${encodeURIComponent(sub.aliasId)}`} className="btn ghost small">
              {t("ledger.openAlias")}
            </Link>
          ) : null}
          <span className="ledger-spacer" />
          <button type="button" className="ghost small" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="small danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              api
                .ledgerCancel(sub.id, burn)
                .then((r) => onDone(r.aliasBurned))
                .catch((e: unknown) => setError(e instanceof Error ? e.message : t("common.error")))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? t("common.working") : burn ? t("ledger.cancelAndBurn") : t("ledger.markCancelled")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
