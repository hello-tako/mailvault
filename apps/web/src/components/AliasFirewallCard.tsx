import { useEffect, useId, useState } from "react";
import type { AliasFirewall, FirewallSender } from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { fullTime, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { Link } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { BurnAliasDialog } from "./BurnAliasDialog";
import { ErrorBanner, Loading, SectionCard, Switch } from "./ui";

const STATUS_KEY: Record<FirewallSender["status"], string> = {
  owner: "fw.st.owner",
  allowed: "fw.st.allowed",
  blocked: "fw.st.blocked",
  foreign: "fw.st.foreign",
};

const SOURCE_KEY: Record<FirewallSender["source"], string> = {
  learned: "fw.src.learned",
  history: "fw.src.history",
  declared: "fw.src.declared",
  otp: "fw.src.otp",
  user: "fw.src.user",
  inherited: "fw.src.inherited",
  seen: "fw.src.seen",
};

function stateLine(fw: AliasFirewall): string {
  switch (fw.state) {
    case "learning":
      return fw.learnUntil ? t("fw.state.learningUntil", { at: fullTime(fw.learnUntil) }) : t("fw.state.learning");
    case "armed":
      return t("fw.state.armed");
    case "off":
      return t("fw.state.off");
    case "burned":
      return t("fw.state.burned", { at: fw.burnedAt ? relativeTime(fw.burnedAt) : "" });
  }
}

/**
 * Alias page › Tường lửa: the alias's privacy score, who it was made for, every site that
 * wrote to it (rightful, let in, sent to Trash, or a stranger), and the one-tap burn.
 */
export function AliasFirewallCard({ aliasId, onChanged }: { aliasId: string; onChanged?: () => void }) {
  const { data, error, loading, reload } = useAsync(() => api.firewall(aliasId), [aliasId]);
  const [madeFor, setMadeFor] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [burning, setBurning] = useState(false);
  const id = useId();

  useEffect(() => {
    setMadeFor(data?.madeFor ?? "");
  }, [data?.madeFor]);

  async function run(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await fn();
      reload();
      onChanged?.();
    } catch (e) {
      setProblem(e instanceof ApiClientError ? e.message : t("common.updateFail"));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <Loading />;
  if (!data) return error ? <ErrorBanner message={error} onRetry={reload} retrying={loading} /> : null;
  const fw = data;
  const burned = fw.state === "burned";
  const score = fw.score;
  const levelKey = `fw.level.${score.level}`;

  return (
    <SectionCard
      title={t("fw.title")}
      titleId={`${id}-fw`}
      description={t("fw.desc")}
      actions={
        burned ? (
          <button type="button" className="small" disabled={busy} onClick={() => void run(() => api.firewallUnburn(aliasId))}>
            {t("fw.unburn")}
          </button>
        ) : (
          <button type="button" className="small" onClick={() => setBurning(true)}>
            {t("fw.burn")}
          </button>
        )
      }
    >
      {problem ? <ErrorBanner message={problem} /> : null}
      <div className="fw-summary">
        <div className="fw-score" data-level={score.level} role="img" aria-label={t("fw.scoreLabel", { score: score.score ?? "—" })}>
          <span className="fw-score-n">{score.score ?? "—"}</span>
          <span className="fw-score-max">/100</span>
        </div>
        <div className="fw-summary-text">
          <div className="fw-level">{t(levelKey)}</div>
          <div className="faint t-xs">
            {stateLine(fw)}
            {score.leaks > 0 ? ` · ${t("fw.leaksN", { n: score.leaks })}` : ""}
            {score.held > 0 ? ` · ${t("fw.heldN", { n: score.held })}` : ""}
          </div>
          {fw.replacedBy ? (
            <div className="t-xs mt-4">
              {t("fw.replacedBy")}{" "}
              <Link to={`/settings/addresses/${fw.replacedBy.id}`} className="mono">
                {fw.replacedBy.address}
              </Link>
            </div>
          ) : null}
          {fw.replaces ? (
            <div className="faint t-xs mt-4">
              {t("fw.replaces")} <span className="mono">{fw.replaces.address}</span>
            </div>
          ) : null}
        </div>
        {!burned ? (
          <div className="fw-switch">
            <Switch
              checked={fw.enabled}
              disabled={busy}
              label={t("fw.toggle")}
              onChange={(next) => void run(() => api.firewallUpdate(aliasId, { enabled: next }))}
            />
          </div>
        ) : null}
      </div>

      <form
        className="fw-madefor"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => api.firewallUpdate(aliasId, { madeFor: madeFor.trim() || null }));
        }}
      >
        <label htmlFor={`${id}-madefor`}>{t("fw.madeFor")}</label>
        <input
          id={`${id}-madefor`}
          value={madeFor}
          placeholder={t("fw.madeForPlaceholder")}
          maxLength={300}
          onChange={(e) => setMadeFor(e.target.value)}
        />
        <button type="submit" className="small" disabled={busy || madeFor.trim() === (fw.madeFor ?? "")}>
          {t("common.save")}
        </button>
      </form>

      {fw.senders.length === 0 ? (
        <p className="faint t-sm fw-empty">{t("fw.noSenders")}</p>
      ) : (
        <ul className="fw-table" aria-label={t("fw.sendersLabel")}>
          {fw.senders.map((s) => (
            <li key={s.domain} className="fw-row" data-status={s.status}>
              <span className="fw-row-domain">{s.domain}</span>
              <span className="fw-row-status">
                {t(STATUS_KEY[s.status])}
                <span className="faint"> · {t(SOURCE_KEY[s.source])}</span>
                {s.authenticated ? <span className="fw-row-auth" title={t("fw.authHint")}> ✓</span> : null}
              </span>
              <span className="fw-row-count">{s.messageCount}</span>
              <span className="fw-row-act">
                {s.status === "foreign" ? (
                  <button type="button" className="ghost small" disabled={busy} onClick={() => void run(() => api.firewallDecide(aliasId, s.domain, "allow"))}>
                    {t("fw.allowShort")}
                  </button>
                ) : s.status === "blocked" || (s.status === "allowed" && s.source === "user") ? (
                  <button type="button" className="ghost small" disabled={busy} onClick={() => void run(() => api.firewallUndo(aliasId, s.domain))}>
                    {t("fw.undoShort")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={busy}
                    aria-label={t("fw.removeLabel", { domain: s.domain })}
                    onClick={() => void run(() => api.firewallRemoveSender(aliasId, s.domain))}
                  >
                    {t("common.remove")}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="fw-foot">
        <span>{t("fw.hibp")}</span>
        <span className="faint">{t("fw.hibpSoon")}</span>
      </div>

      {burning ? (
        <BurnAliasDialog
          aliasId={aliasId}
          address={fw.address}
          onClose={() => {
            setBurning(false);
            reload();
            onChanged?.();
          }}
        />
      ) : null}
    </SectionCard>
  );
}
