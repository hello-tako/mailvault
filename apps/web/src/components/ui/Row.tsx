import { useEffect, useId, useState } from "react";
import { t } from "../../lib/i18n";
import { copyText } from "../../lib/clipboard";
import { IconMoreHorizontal } from "../Icons";

/**
 * Which list row currently has its actions unfolded. One at a time: a list where every
 * row is open is the same list as before this existed.
 */
export function useOpenRow() {
  const [open, setOpen] = useState<string | null>(null);
  return {
    open,
    toggle: (id: string) => setOpen((cur) => (cur === id ? null : id)),
    close: () => setOpen(null),
  };
}

/**
 * A list row that reads as information first and controls second.
 *
 * The identity of the row is always visible; its actions are folded until the owner
 * engages with it — tapped on a touch screen, hovered or keyboard-focused on a desktop.
 * Folding is done with `grid-template-rows: 0fr` rather than `display: none` or
 * `visibility: hidden`, so the controls stay in the tab order and `:focus-within`
 * unfolds them: a keyboard user never walks into an action they cannot see, and a screen
 * reader still announces what a row can do.
 */
export function Row({
  id,
  open,
  onToggle,
  summary,
  actions,
  children,
}: {
  id: string;
  open: boolean;
  onToggle: (id: string) => void;
  summary: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const panel = useId();
  return (
    <div className={`entity ${open ? "is-open" : ""}`} data-row={id}>
      <div
        className="entity-summary"
        onClick={(e) => {
          // A control that is already inside the row does its own job; tapping it must not
          // also fold the row shut underneath the user's finger.
          if ((e.target as HTMLElement).closest("a,button,select,input,label")) return;
          onToggle(id);
        }}
      >
        <div className="entity-id">{summary}</div>
        {actions ? (
          <button
            type="button"
            className="ghost small entity-toggle"
            aria-expanded={open}
            aria-controls={panel}
            aria-label={t("common.showActions")}
            onClick={() => onToggle(id)}
          >
            <IconMoreHorizontal size={16} />
          </button>
        ) : null}
      </div>
      {actions ? (
        <div className="entity-fold" id={panel}>
          <div className="entity-actions">{actions}</div>
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** Clipboard with a transient "Copied" confirmation. */
export function CopyButton({ text, label, small }: { text: string; label?: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    if (await copyText(text)) setCopied(true);
  }

  return (
    <button
      type="button"
      className={`small ${small ? "ghost" : ""} ${copied ? "is-copied" : ""}`}
      onClick={copy}
      aria-label={t("common.copyX", { what: text })}
    >
      {copied ? t("common.copied") : (label ?? t("common.copy"))}
    </button>
  );
}


/** Violet-emerald Dual-Brain AI action button primitive. */
export function AiButton({
  className = "",
  type = "button",
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={`btn btn-ai ${className}`.trim()} {...rest}>
      {children}
    </button>
  );
}

