import { t } from "../../lib/i18n";
import { parseEntitlementError } from "../../lib/entitlementError";
import { Link } from "../../lib/router";
import { ArtAlias, ArtDomain, ArtMailbox, ArtSearch, IconSparkles } from "../Icons";
import { cssVars } from "./Identity";

export function Loading({ label }: { label?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" /> {label ?? t("common.loading")}
    </div>
  );
}

/**
 * The shape of the list that is about to arrive. A spinner in an empty page tells the owner
 * nothing about how long the list will be or where to look; this reserves the space and
 * fills it, so the first row lands without the page moving under their thumb.
 */
export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return (
    <div className="skeleton-list" role="status" aria-label={t("common.loading")}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton skeleton--row" />
      ))}
    </div>
  );
}

export function SkeletonCards({ count = 4 }: { count?: number }) {
  return (
    <div className="skeleton-card-grid" role="status" aria-label={t("common.loading")}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="skeleton skeleton--card" />
      ))}
    </div>
  );
}

/**
 * An error line. Pass `onRetry` when the thing that failed was a load the owner can simply ask
 * for again: the button sits inside the banner, so it can never be pushed off a narrow screen.
 */
export function ErrorBanner({
  message,
  onRetry,
  retrying = false,
}: {
  message: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  if (!onRetry) return <div className="banner error" role="alert">{message}</div>;
  return (
    <div className="banner error banner--action" role="alert">
      <span className="banner-text">{message}</span>
      <button type="button" className="small banner-retry" onClick={onRetry} disabled={retrying}>
        {retrying ? t("common.working") : t("common.retry")}
      </button>
    </div>
  );
}

/**
 * Renders a contextual commercial upgrade card when given a 402 entitlement error
 * (`PLAN_LIMIT_EXCEEDED` / `FEATURE_NOT_IN_PLAN`), or falls back cleanly to `ErrorBanner`.
 */
export function EntitlementErrorBanner({
  error,
  fallbackMessage,
}: {
  error: unknown;
  fallbackMessage?: string;
}) {
  if (error === null || error === undefined || error === "") return null;
  const parsed = parseEntitlementError(error);
  if (!parsed) {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : (fallbackMessage ?? t("common.error"));
    return <ErrorBanner message={message} />;
  }
  const hasUsage = parsed.current !== undefined && parsed.limit !== undefined;
  return (
    <div className="entitlement-banner" role="alert">
      <div className="entitlement-banner-body">
        <div className="entitlement-banner-title">
          <IconSparkles size={16} />
          <span>{t("entitlement.limitTitle", { plan: parsed.currentPlan })}</span>
        </div>
        <div className="entitlement-banner-meta">
          {parsed.message}
          {hasUsage
            ? ` · ${t("entitlement.usageMeta", { current: parsed.current!, limit: parsed.limit! })}`
            : ""}
        </div>
      </div>
      <Link to={parsed.upgradeUrl} className="btn primary small">
        {t("entitlement.upgradeTo", { plan: parsed.requiredPlan })}
      </Link>
    </div>
  );
}

/** Accessible quota/usage meter with automatic ok / warn (>=80%) / danger (>=100%) tone. */
export function ProgressBar({
  label,
  value,
  limit,
  unit,
  tone,
}: {
  label: string;
  value: number;
  limit: number;
  unit?: string;
  tone?: "ok" | "warn" | "danger";
}) {
  const safeVal = Math.max(0, value);
  const safeLimit = Math.max(0, limit);
  const pct = safeLimit > 0 ? Math.min(100, Math.round((safeVal / safeLimit) * 100)) : 0;
  const effectiveTone = tone ?? (pct >= 100 ? "danger" : pct >= 80 ? "warn" : "ok");
  const fillTone =
    effectiveTone === "danger" ? "is-danger" : effectiveTone === "warn" ? "is-warn" : "is-ok";
  const summary = `${safeVal} / ${safeLimit}${unit ? ` ${unit}` : ""} (${pct}%)`;
  return (
    <div className="progress-wrap">
      <div className="progress-head">
        <span className="progress-label">{label}</span>
        <span className="progress-meta">{summary}</span>
      </div>
      <div
        className="progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={safeLimit}
        aria-valuenow={safeVal}
        aria-valuetext={summary}
      >
        <div className={`progress-fill ${fillTone}`} style={cssVars({ "--pct": `${pct}%` })} />
      </div>
    </div>
  );
}

const ART = { mailbox: ArtMailbox, search: ArtSearch, alias: ArtAlias, domain: ArtDomain };

export function EmptyState({
  title,
  hint,
  action,
  art = "mailbox",
}: {
  title: string;
  hint?: string;
  action?: React.ReactNode;
  art?: keyof typeof ART;
}) {
  const Picture = ART[art];
  return (
    <div className="empty">
      <Picture />
      <strong>{title}</strong>
      {hint ? <span className="muted">{hint}</span> : null}
      {action}
    </div>
  );
}

