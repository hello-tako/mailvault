import { createContext, useContext } from "react";
/**
 * Inside Settings every page is titled by the settings map, not by the component it
 * renders: the screen provides the name, lede and breadcrumb here and the page's own
 * PageHeader shows them, keeping only its actions. One header per page, always the same
 * words as the nav item that opened it.
 */
export const PageHeaderOverride = createContext<{
  eyebrow: React.ReactNode;
  title: React.ReactNode;
  lede: React.ReactNode;
} | null>(null);

/** Page header: small eyebrow, big display title, optional lede and actions on the right. */
export function PageHeader({
  eyebrow: ownEyebrow,
  title: ownTitle,
  lede: ownLede,
  actions,
  className = "",
}: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  lede?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  const override = useContext(PageHeaderOverride);
  const eyebrow = override ? override.eyebrow : ownEyebrow;
  const title = override ? override.title : ownTitle;
  const lede = override ? override.lede : ownLede;
  return (
    <header className={`page-head ${className}`.trim()}>
      <div className="page-head-text">
        {eyebrow ? <div className="eyebrow">{eyebrow}</div> : null}
        <h1>{title}</h1>
        {lede ? <p className="page-lede">{lede}</p> : null}
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </header>
  );
}

export type ChipTone = "lemon" | "coral" | "mint" | "sky" | "violet" | "pink" | "plain" | "ink";

const CHIP_CLS: Record<ChipTone, string> = {
  lemon: "chip--lemon",
  coral: "chip--coral",
  mint: "chip--mint",
  sky: "chip--sky",
  violet: "chip--violet",
  pink: "chip--pink",
  plain: "chip--plain",
  ink: "chip--ink",
};

const KPI_CLS = {
  plain: "kpi",
  lemon: "kpi kpi--lemon",
  violet: "kpi kpi--violet",
  mint: "kpi kpi--mint",
  sky: "kpi kpi--sky",
} as const;

/** A small uppercase sticker for labels, auth verdicts and counts. */
export function Chip({
  tone = "plain",
  className = "",
  children,
  title,
}: {
  tone?: ChipTone;
  className?: string;
  children: React.ReactNode;
  title?: string;
}) {
  return (
    <span className={`chip ${CHIP_CLS[tone]} ${className}`.trim()} title={title}>
      {children}
    </span>
  );
}

/** Horizontal numbered stepper: done steps go mint, the current one lemon. */
export function Stepper({
  steps,
  current,
  label,
}: {
  steps: Array<{ title: React.ReactNode; hint?: React.ReactNode }>;
  current: number;
  label: string;
}) {
  return (
    <ol className="stepper" aria-label={label}>
      {steps.map((s, i) => {
        const state = i < current ? "is-done" : i === current ? "is-current" : "";
        return (
          <li key={i} className={`stepper-step ${state}`.trim()} aria-current={i === current ? "step" : undefined}>
            <span className="stepper-n" aria-hidden="true">
              {i < current ? "✓" : i + 1}
            </span>
            <span className="stepper-text">
              <b>{s.title}</b>
              {s.hint ? <small>{s.hint}</small> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Big-number KPI card. */
export function Kpi({
  label,
  value,
  foot,
  tone = "plain",
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  foot?: React.ReactNode;
  tone?: "plain" | "lemon" | "violet" | "mint" | "sky";
}) {
  return (
    <div className={KPI_CLS[tone]}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {foot ? <div className="kpi-foot">{foot}</div> : null}
    </div>
  );
}

/** Pill tabs (one dark pill = current), rendered as real tabs for assistive tech. */
export function PillTabs<T extends string>({
  items,
  value,
  onChange,
  label,
  className = "",
}: {
  items: Array<{ id: T; label: React.ReactNode; count?: number }>;
  value: T;
  onChange: (id: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div className={`pill-tabs ${className}`.trim()} role="tablist" aria-label={label}>
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="tab"
          aria-selected={it.id === value}
          className={`pill-tab${it.id === value ? " is-on" : ""}`}
          onClick={() => onChange(it.id)}
        >
          {it.label}
          {it.count ? <span className="pill-tab-n">{it.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

/**
 * A titled card: display-face heading, optional one-line description and actions on the
 * right, then the body. The building block for settings-style pages.
 */
const SECTION_TONE_CLS = {
  lemon: "card--lemon",
  mint: "card--mint",
  sky: "card--sky",
  violet: "card--violet",
} as const;

export function SectionCard({
  title,
  titleId,
  description,
  actions,
  tone,
  flush,
  className = "",
  children,
}: {
  title?: React.ReactNode;
  titleId?: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  tone?: "lemon" | "mint" | "sky" | "violet";
  flush?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  const cls = ["card", "section-card", flush ? "card--flush" : "", tone ? SECTION_TONE_CLS[tone] : "", className]
    .filter(Boolean)
    .join(" ");
  return (
    <section className={cls} aria-labelledby={title && titleId ? titleId : undefined}>
      {title || description || actions ? (
        <header className="card-head">
          <div className="card-head-text">
            {title ? <h2 id={titleId}>{title}</h2> : null}
            {description ? <p>{description}</p> : null}
          </div>
          {actions ? <div className="card-head-actions">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}
