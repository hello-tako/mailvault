import { useMemo, useState } from "react";
import type { SenderDecision } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { ErrorBanner, Loading, PillTabs, SectionCard, Switch } from "./ui";

type Filter = "all" | "allow" | "block";

/**
 * Settings › Mail & addresses › Rules & screening: the Screener switch and every decision
 * the owner made in it, each one reversible ("Back to Screener" undoes it, and the mail it
 * moved returns to the Screener tab).
 */
export function ScreenerSettingsCard() {
  const decisions = useAsync(() => api.screenerDecisions(), []);
  const waiting = useAsync(() => api.screener(), [], { live: true });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");

  const enabled = decisions.data?.enabled ?? waiting.data?.enabled ?? false;
  const items = useMemo(() => decisions.data?.items ?? [], [decisions.data]);
  const counts = useMemo(
    () => ({
      all: items.length,
      allow: items.filter((d) => d.decision === "allow").length,
      block: items.filter((d) => d.decision === "block").length,
    }),
    [items],
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((d) => (filter === "all" || d.decision === filter) && (!q || d.value.includes(q)));
  }, [items, filter, query]);
  const waitingSenders = waiting.data?.totalSenders ?? 0;

  async function toggle(next: boolean) {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      await api.screenerSetEnabled(next);
      decisions.reload();
      waiting.reload();
      window.dispatchEvent(new Event("mailvault:counters-changed"));
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("common.updateFail"));
    } finally {
      setBusy(false);
    }
  }

  async function revert(d: SenderDecision) {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      const res = await api.screenerUndo({ id: d.id });
      setNotice(t("scr.revertedToast", { value: d.scope === "domain" ? `@${d.value}` : d.value, n: res.returned }));
      decisions.reload();
      waiting.reload();
      window.dispatchEvent(new Event("mailvault:counters-changed"));
    } catch (err) {
      setProblem(err instanceof ApiClientError ? err.message : t("scr.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SectionCard title={t("scr.settingsTitle")} description={t("scr.settingsDesc")}>
        {problem ? <ErrorBanner message={problem} /> : null}
        <Switch
          checked={enabled}
          // Either answer knows whether the Screener is on; waiting for one that failed would
          // leave the switch dead until a reload.
          disabled={busy || (!decisions.data && !waiting.data)}
          onChange={(next) => void toggle(next)}
          label={t("scr.toggle")}
          hint={t("scr.offNote")}
        />
        {waitingSenders > 0 ? (
          <div className="scr-waiting">
            <span>{t("scr.waiting", { n: waitingSenders })}</span>
            <button type="button" className="small" onClick={() => navigate("/inbox?tab=screener")}>
              {t("scr.open")}
            </button>
          </div>
        ) : null}
      </SectionCard>

      <SectionCard title={t("scr.decisionsTitle")}>
        {decisions.error ? (
          <ErrorBanner message={decisions.error} onRetry={decisions.reload} retrying={decisions.loading} />
        ) : null}
        {notice ? (
          <p className="scr-notice" role="status">
            {notice}
          </p>
        ) : null}
        {decisions.loading && !decisions.data ? <Loading /> : null}
        {decisions.data ? (
          <>
            <div className="scr-dec-tools">
              <PillTabs<Filter>
                label={t("scr.decisionsTitle")}
                value={filter}
                onChange={setFilter}
                items={[
                  { id: "all", label: t("scr.filterAll"), count: counts.all },
                  { id: "allow", label: t("scr.filterAllowed"), count: counts.allow },
                  { id: "block", label: t("scr.filterBlocked"), count: counts.block },
                ]}
              />
              {items.length > 6 ? (
                <input
                  type="search"
                  className="scr-dec-search"
                  placeholder={t("scr.searchDecisions")}
                  aria-label={t("scr.searchDecisions")}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              ) : null}
            </div>
            {items.length === 0 ? <p className="muted scr-dec-empty">{t("scr.noDecisions")}</p> : null}
            {shown.length > 0 ? (
              <ul className="scr-dec-list">
                {shown.map((d) => (
                  <li key={d.id} className="scr-dec">
                    <span className={`scr-dec-mark${d.decision === "block" ? " is-block" : ""}`}>
                      {t(d.decision === "allow" ? "scr.allow" : "scr.block")}
                    </span>
                    <span className="scr-dec-value">{d.scope === "domain" ? `@${d.value}` : d.value}</span>
                    {d.scope === "domain" ? <span className="scr-dec-tag">{t("scr.domainTag")}</span> : null}
                    <span className="scr-dec-time">{relativeTime(d.updatedAt)}</span>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      aria-label={t("scr.revertLabel", { value: d.scope === "domain" ? `@${d.value}` : d.value })}
                      onClick={() => void revert(d)}
                    >
                      {t("scr.revert")}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </SectionCard>
    </>
  );
}
