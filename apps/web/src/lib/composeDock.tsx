import {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SendOutcome } from "@mailvault/shared";
import { Loading } from "../components/ui";
import { t } from "./i18n";
import { useOutbox, type Outbox } from "./useOutbox";

const MAX_DOCK_WINDOWS = 3;

const Composer = lazy(() =>
  import("../components/Composer").then((m) => ({ default: m.Composer })),
);

export interface ComposeLaunchOptions {
  initialTo?: string;
  initialCc?: string;
  initialSubject?: string;
  initialBody?: string;
  initialBodyHtml?: string;
  onSent?: (outcome: SendOutcome) => void;
  onScheduled?: (scheduled: { id: string; sendAt: string }) => void;
}

interface DockWindow extends ComposeLaunchOptions {
  id: string;
  minimized: boolean;
  maximized: boolean;
  liveSubject?: string;
}

interface ComposeDockContextValue {
  openCompose: (opts?: ComposeLaunchOptions) => void;
  windowCount: number;
  outbox: Outbox | null;
}

const ComposeDockContext = createContext<ComposeDockContextValue>({
  openCompose: () => {},
  windowCount: 0,
  outbox: null,
});

export function useComposeDock(): ComposeDockContextValue {
  return useContext(ComposeDockContext);
}

/** Reads the shared outbox loaded by `ComposeDockProvider`, or `null` outside it. */
export function useSharedOutbox(): Outbox | null {
  return useContext(ComposeDockContext).outbox;
}

/**
 * Phase 4: Persistent Multi-Window Docked Composer Tray (bottom-right Gmail/Outlook style).
 * Allows opening multiple concurrent draft windows, minimizing/maximizing them, and keeping
 * drafts open while switching between Inbox, Contacts, Aliases, and Settings.
 */
export function ComposeDockProvider({ children }: { children: ReactNode }) {
  const [dock, setDock] = useState<{ windows: DockWindow[]; capHitCount: number }>({
    windows: [],
    capHitCount: 0,
  });
  const [capNotice, setCapNotice] = useState<string | null>(null);
  const { windows, capHitCount } = dock;
  const outbox = useOutbox();

  const outboxReloadRef = useRef(outbox.reload);
  outboxReloadRef.current = outbox.reload;
  const sharedOutbox = useMemo<Outbox>(
    () => ({
      capabilities: outbox.capabilities,
      aliases: outbox.aliases,
      reload: () => outboxReloadRef.current(),
    }),
    [outbox.capabilities, outbox.aliases],
  );

  useEffect(() => {
    if (capHitCount === 0) return;
    setCapNotice(t("composer.dockLimit", { n: MAX_DOCK_WINDOWS }));
    const timer = setTimeout(() => setCapNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [capHitCount]);

  const openCompose = useCallback((opts: ComposeLaunchOptions = {}) => {
    setDock((prev) => {
      // Cap at 3 simultaneous docked windows without dropping an existing draft.
      if (prev.windows.length >= MAX_DOCK_WINDOWS) {
        return { windows: prev.windows, capHitCount: prev.capHitCount + 1 };
      }
      return {
        windows: [
          ...prev.windows,
          {
            ...opts,
            id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            minimized: false,
            maximized: false,
          },
        ],
        capHitCount: prev.capHitCount,
      };
    });
  }, []);

  const closeWindow = useCallback((id: string) => {
    setDock((prev) => ({
      ...prev,
      windows: prev.windows.filter((w) => w.id !== id),
    }));
    setCapNotice(null);
  }, []);

  const toggleMinimize = useCallback((id: string) => {
    setDock((prev) => ({
      ...prev,
      windows: prev.windows.map((w) =>
        w.id === id ? { ...w, minimized: !w.minimized, maximized: false } : w,
      ),
    }));
  }, []);

  const toggleMaximize = useCallback((id: string) => {
    setDock((prev) => ({
      ...prev,
      windows: prev.windows.map((w) =>
        w.id === id ? { ...w, maximized: !w.maximized, minimized: false } : w,
      ),
    }));
  }, []);

  const updateSubject = useCallback((id: string, liveSubject: string) => {
    setDock((prev) => {
      const target = prev.windows.find((w) => w.id === id);
      if (!target || target.liveSubject === liveSubject) return prev;
      return {
        ...prev,
        windows: prev.windows.map((w) => (w.id === id ? { ...w, liveSubject } : w)),
      };
    });
  }, []);

  const value = useMemo(
    () => ({ openCompose, windowCount: windows.length, outbox: sharedOutbox }),
    [openCompose, windows.length, sharedOutbox],
  );

  return (
    <ComposeDockContext.Provider value={value}>
      {children}
      {windows.length > 0 || capNotice ? (
        <div className="compose-dock" aria-label={t("composer.title")}>
          {capNotice ? (
            <div
              className="banner"
              role="status"
              style={{ alignSelf: "flex-end", marginBottom: 12, maxWidth: 320, gap: 8 }}
            >
              <span>{capNotice}</span>
              <button
                type="button"
                className="ghost small"
                aria-label={t("common.close")}
                title={t("common.close")}
                onClick={() => setCapNotice(null)}
              >
                ✕
              </button>
            </div>
          ) : null}
          {windows.map((win) => {
            const title =
              (win.liveSubject !== undefined ? win.liveSubject : win.initialSubject) ||
              win.initialTo ||
              t("composer.dockNew");
            const minLabel = t(win.minimized ? "composer.expand" : "composer.minimize");
            const maxLabel = t(win.maximized ? "composer.minimize" : "composer.expand");
            return (
              <section
                key={win.id}
                role="dialog"
                aria-label={t("composer.title")}
                className={`compose-win${win.minimized ? " is-min" : ""}${win.maximized ? " is-expanded" : ""}`}
              >
                <div className="compose-win-head" style={{ cursor: "default" }}>
                  <button
                    type="button"
                    className="ghost compose-win-title"
                    aria-expanded={!win.minimized}
                    title={title}
                    style={{
                      display: "block",
                      flex: 1,
                      minWidth: 0,
                      textAlign: "left",
                      justifyContent: "flex-start",
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      minHeight: 0,
                      color: "var(--text)",
                      fontWeight: 700,
                    }}
                    onClick={() => toggleMinimize(win.id)}
                  >
                    {title}
                  </button>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className="ghost small"
                      aria-label={minLabel}
                      title={minLabel}
                      aria-expanded={!win.minimized}
                      onClick={() => toggleMinimize(win.id)}
                    >
                      {win.minimized ? "▲" : "—"}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      aria-label={maxLabel}
                      title={maxLabel}
                      aria-pressed={win.maximized}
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
                <div className="compose-win-body" aria-hidden={win.minimized}>
                  <Suspense fallback={<Loading />}>
                    <Composer
                      docked
                      draftSlot={win.id}
                      initialTo={win.initialTo}
                      initialCc={win.initialCc}
                      initialSubject={win.initialSubject}
                      initialBody={win.initialBody}
                      initialBodyHtml={win.initialBodyHtml}
                      sendableAliases={sharedOutbox.aliases}
                      remaining={sharedOutbox.capabilities?.remaining ?? 0}
                      bindingMissing={sharedOutbox.capabilities?.bindingMissing}
                      onSubjectChange={(subj) => updateSubject(win.id, subj)}
                      onClose={() => closeWindow(win.id)}
                      onScheduled={(sched) => {
                        win.onScheduled?.(sched);
                        if (typeof window !== "undefined") {
                          window.dispatchEvent(new CustomEvent("mailvault:scheduled-changed"));
                        }
                        closeWindow(win.id);
                      }}
                      onSent={(outcome) => {
                        win.onSent?.(outcome);
                        sharedOutbox.reload();
                        closeWindow(win.id);
                      }}
                    />
                  </Suspense>
                </div>
              </section>
            );
          })}
        </div>
      ) : null}
    </ComposeDockContext.Provider>
  );
}
