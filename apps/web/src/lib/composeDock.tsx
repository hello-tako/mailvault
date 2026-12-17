import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { SendOutcome } from "@mailvault/shared";
import { t } from "./i18n";
import { useOutbox } from "./useOutbox";

const Composer = lazy(() =>
  import("../components/Composer").then((m) => ({ default: m.Composer })),
);

export interface ComposeLaunchOptions {
  initialTo?: string;
  initialSubject?: string;
  initialBody?: string;
  onSent?: (outcome: SendOutcome) => void;
  onScheduled?: (scheduled: { id: string; sendAt: string }) => void;
}

interface DockWindow extends ComposeLaunchOptions {
  id: string;
  minimized: boolean;
  maximized: boolean;
}

interface ComposeDockContextValue {
  openCompose: (opts?: ComposeLaunchOptions) => void;
  windowCount: number;
}

const ComposeDockContext = createContext<ComposeDockContextValue>({
  openCompose: () => {},
  windowCount: 0,
});

export function useComposeDock(): ComposeDockContextValue {
  return useContext(ComposeDockContext);
}

/**
 * Phase 4: Persistent Multi-Window Docked Composer Tray (bottom-right Gmail/Outlook style).
 * Allows opening multiple concurrent draft windows, minimizing/maximizing them, and keeping
 * drafts open while switching between Inbox, Contacts, Aliases, and Settings.
 */
export function ComposeDockProvider({ children }: { children: ReactNode }) {
  const [windows, setWindows] = useState<DockWindow[]>([]);
  const outbox = useOutbox();

  const openCompose = useCallback((opts: ComposeLaunchOptions = {}) => {
    setWindows((prev) => {
      // Cap at 3 simultaneous docked windows so the viewport stays tidy.
      const next = prev.length >= 3 ? prev.slice(1) : prev;
      return [
        ...next,
        {
          ...opts,
          id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          minimized: false,
          maximized: false,
        },
      ];
    });
  }, []);

  const closeWindow = useCallback((id: string) => {
    setWindows((prev) => prev.filter((w) => w.id !== id));
  }, []);

  const toggleMinimize = useCallback((id: string) => {
    setWindows((prev) =>
      prev.map((w) =>
        w.id === id ? { ...w, minimized: !w.minimized, maximized: false } : w,
      ),
    );
  }, []);

  const toggleMaximize = useCallback((id: string) => {
    setWindows((prev) =>
      prev.map((w) =>
        w.id === id ? { ...w, maximized: !w.maximized, minimized: false } : w,
      ),
    );
  }, []);

  const value = useMemo(
    () => ({ openCompose, windowCount: windows.length }),
    [openCompose, windows.length],
  );

  return (
    <ComposeDockContext.Provider value={value}>
      {children}
      {windows.length > 0 ? (
        <div className="compose-dock" aria-label={t("composer.title")}>
          {windows.map((win) => (
            <section
              key={win.id}
              role="dialog"
              aria-label={t("composer.title")}
              className={`compose-win${win.minimized ? " is-min" : ""}${win.maximized ? " is-expanded" : ""}`}
            >
              <div
                className="compose-win-head"
                onClick={() => toggleMinimize(win.id)}
              >
                <span className="compose-win-title">
                  {win.initialSubject || win.initialTo || t("composer.dockNew")}
                </span>
                <div
                  className="row"
                  style={{ gap: 4 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t("composer.minimize")}
                    title={t("composer.minimize")}
                    onClick={() => toggleMinimize(win.id)}
                  >
                    {win.minimized ? "▲" : "—"}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t("composer.expand")}
                    title={t("composer.expand")}
                    onClick={() => toggleMaximize(win.id)}
                  >
                    {win.maximized ? "⤡" : "⤢"}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t("common.close")}
                    title={t("common.close")}
                    onClick={() => closeWindow(win.id)}
                  >
                    ✕
                  </button>
                </div>
              </div>
              {!win.minimized ? (
                <div className="compose-win-body">
                  <Suspense fallback={null}>
                    <Composer
                      docked
                      initialTo={win.initialTo}
                      initialSubject={win.initialSubject}
                      initialBody={win.initialBody}
                      sendableAliases={outbox.aliases}
                      remaining={outbox.capabilities?.remaining ?? 0}
                      bindingMissing={outbox.capabilities?.bindingMissing}
                      onClose={() => closeWindow(win.id)}
                      onScheduled={(sched) => {
                        win.onScheduled?.(sched);
                        closeWindow(win.id);
                      }}
                      onSent={(outcome) => {
                        win.onSent?.(outcome);
                        outbox.reload();
                        closeWindow(win.id);
                      }}
                    />
                  </Suspense>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      ) : null}
    </ComposeDockContext.Provider>
  );
}
