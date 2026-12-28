import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../lib/i18n";
import { IconClose } from "../Icons";
import { ErrorBanner } from "./Feedback";
import { cssVars } from "./Identity";

/** Shared focus-trap, Escape-to-close, scroll-lock, and focus-restore hook for dialogs & sheets. */
function useDialogFocusTrap(
  dialogRef: React.RefObject<HTMLDivElement | null>,
  active: boolean,
  onClose: () => void,
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);

    const raf = requestAnimationFrame(() => {
      const nodes = focusables();
      // A form field gets focus straight away. A dialog with nothing to type into (the
      // keyboard sheet, a confirm) focuses itself: the screen reader still announces it, Tab
      // reaches its buttons, and the close ✕ no longer opens wearing a focus ring.
      const firstField = nodes.find((n) => n.tagName !== "BUTTON");
      const target = firstField ?? (dialogRef.current?.hasAttribute("tabindex") ? dialogRef.current : nodes[0]);
      target?.focus({ preventScroll: true });
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const nodes = focusables();
      if (nodes.length === 0) {
        e.preventDefault();
        return;
      }
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      if (e.shiftKey) {
        if (document.activeElement === first || !dialogRef.current?.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialogRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      prevFocus?.focus({ preventScroll: true });
    };
  }, [active, dialogRef]);
}

/**
 * The one overlay that is not a child of the screen it was opened from.
 *
 * A dialog covers the whole window, so living inside a view's DOM makes it inherit that view's
 * stacking and layout — and any ancestor that animates, transforms or filters quietly becomes
 * the containing block of its `position: fixed` backdrop. Mounting on `document.body` removes
 * the whole class of problem, and keeps a sheet above the bottom navigation instead of under it.
 */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(dialogRef, true, onClose);

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
            <IconClose size={16} />
          </button>
        </div>
        <div className="mt">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Portal-mounted, focus-trapped bottom sheet (on phones < 640px) / centered dialog (tablet & desktop)
 * with a mobile drag handle and scrollable body.
 */
export function BottomSheet({
  open = true,
  title,
  subtitle,
  onClose,
  children,
  className,
}: {
  open?: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  /** Extra class on the panel (e.g. a quiet variant). */
  className?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panelRef, open, onClose);

  if (!open) return null;

  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        ref={panelRef}
        tabIndex={-1}
        className={className ? `sheet-panel ${className}` : "sheet-panel"}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div>
            <h2 className="sheet-title">{title}</h2>
            {subtitle ? <p className="sheet-sub">{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("common.close")}>
            <IconClose size={16} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * A small dropdown for the actions that should not crowd a row. Hand-rolled because the
 * alternative is a dependency for one widget: this keeps the same keyboard contract the
 * rest of the app has — Escape and clicking away close it, arrows move focus, and focus
 * returns to the trigger.
 */
export interface MenuItem {
  id?: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export function Menu({
  label,
  ariaLabel,
  triggerClassName,
  items,
  small,
}: {
  label?: React.ReactNode;
  ariaLabel?: string;
  triggerClassName?: string;
  items: MenuItem[];
  small?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [left, setLeft] = useState(false);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left?: number; right?: number; maxHeight?: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      setUp(false);
      setLeft(false);
      return;
    }
    const pop = popRef.current;
    const trigger = triggerRef.current;

    // Portal + viewport-fixed placement ensures popovers are never clipped by horizontally
    // scrollable action strips (such as mobile `.mail-actions`) or `.card` overflow boundaries.
    const place = () => {
      if (!pop || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      const popWidth = Math.max(pop.offsetWidth || 196, 196);
      const bars = Array.from(document.querySelectorAll<HTMLElement>(".tabbar, .reader-mobile-dock"));
      const bar = bars
        .map((el) => el.getBoundingClientRect())
        .find((r) => r.height > 0 && r.top > window.innerHeight / 2 && r.bottom >= window.innerHeight - 1);
      const floor = bar ? bar.top : window.innerHeight;
      const desiredHeight = Math.min(pop.scrollHeight || pop.offsetHeight || 180, 460);
      const spaceBelow = floor - rect.bottom - 14;
      const spaceAbove = rect.top - 14;
      const openUp = spaceBelow < desiredHeight && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(460, openUp ? spaceAbove : spaceBelow, floor - 16));
      const renderedHeight = Math.min(desiredHeight, maxHeight);
      const alignLeft = rect.right - popWidth < 8;
      setUp(openUp);
      setLeft(alignLeft);
      setCoords({
        ...(openUp
          ? { bottom: Math.max(window.innerHeight - floor + 8, window.innerHeight - rect.top + 6) }
          : { top: Math.max(8, Math.min(rect.bottom + 6, floor - renderedHeight - 8)) }),
        ...(alignLeft
          ? { left: Math.max(8, Math.min(rect.left, window.innerWidth - popWidth - 8)) }
          : { right: Math.max(8, window.innerWidth - rect.right) }),
        maxHeight,
      });
    };
    place();
    pop?.querySelector<HTMLButtonElement>("[role='menuitem']:not([disabled])")?.focus({ preventScroll: true });

    const close = () => {
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!wrapRef.current?.contains(target) && !popRef.current?.contains(target)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const nodes = Array.from(
        popRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled])") ?? [],
      );
      if (nodes.length === 0) return;
      e.preventDefault();
      const at = nodes.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === "ArrowDown" ? (at + 1) % nodes.length : (at - 1 + nodes.length) % nodes.length;
      nodes[next]?.focus();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  if (items.length === 0) return null;

  return (
    <div className="menu" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className={triggerClassName ?? (small ? "small" : "")}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {label ?? t("common.more")}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            role="menu"
            className={`menu-pop ${up ? "menu-up" : ""} ${left ? "menu-left" : ""} ${coords ? "" : "is-measuring"}`}
            style={cssVars({
              "--menu-top": coords?.top != null ? `${coords.top}px` : "auto",
              "--menu-bottom": coords?.bottom != null ? `${coords.bottom}px` : "auto",
              "--menu-left": coords?.left != null ? `${coords.left}px` : "auto",
              "--menu-right": coords?.right != null ? `${coords.right}px` : "auto",
              "--menu-max-h": `${coords?.maxHeight ?? 460}px`,
            })}
          >
            {items.map((item, idx) => (
              <button
                type="button"
                key={item.id ?? `${item.label}-${idx}`}
                role="menuitem"
                className={item.danger ? "danger" : ""}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Destructive-action confirm requiring the owner to click an explicit danger button. */
export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  danger = true,
  busy = false,
  error = null,
  onConfirm,
  onClose,
}: {
  title: string;
  description: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <div className="stack">
        <div className="muted">{description}</div>
        {error ? <ErrorBanner message={error} /> : null}
        <div className="row-end">
          <button type="button" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={danger ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? t("common.working") : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
