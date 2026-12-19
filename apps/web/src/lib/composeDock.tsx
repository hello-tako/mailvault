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
import type { ByocMailboxAlias, SendOutcome } from "@mailvault/shared";
import { Loading } from "../components/ui";
import { t } from "./i18n";
import { useOutbox, type Outbox } from "./useOutbox";

const MAX_DOCK_WINDOWS = 3;

const Composer = lazy(() =>
  import("../components/Composer").then((m) => ({ default: m.Composer })),
);

export interface ByocComposeContext {
  draftScope?: string;
  recipientMode?: string | null;
  aliases: ByocMailboxAlias[];
  onSent?: () => void;
}

export interface ComposeLaunchOptions {
  draftContext?: string;
  initialFrom?: string;
  initialFromName?: string;
  initialTo?: string;
  initialCc?: string;
  initialSubject?: string;
  initialBody?: string;
  initialBodyHtml?: string;
  inReplyTo?: string;
  references?: string[];
  onSent?: (outcome: SendOutcome) => void;
  onByocSent?: (res: { id: string; messageId: string | null; sent: boolean }) => void;
  onScheduled?: (scheduled: { id: string; sendAt: string }) => void;
}

interface DockWindow extends ComposeLaunchOptions {
  id: string;
  slot?: string;
  minimized: boolean;
  maximized: boolean;
  liveSubject?: string;
}

interface ComposeDockContextValue {
  openCompose: (opts?: ComposeLaunchOptions) => void;
  windowCount: number;
  outbox: Outbox | null;
  mode: "owner" | "byoc";
}

const ComposeDockContext = createContext<ComposeDockContextValue>({
  openCompose: () => {},
  windowCount: 0,
  outbox: null,
  mode: "owner",
});

export function useComposeDock(): ComposeDockContextValue {
  return useContext(ComposeDockContext);
}

/** Reads the shared outbox loaded by `ComposeDockProvider`, or `null` outside it. */
export function useSharedOutbox(): Outbox | null {
  return useContext(ComposeDockContext).outbox;
}

function ComposeDockCore({
  children,
  mode,
  sharedOutbox,
  draftScope,
  recipientMode,
  byocAliasFromNames,
  onByocGlobalSent,
}: {
  children: ReactNode;
  mode: "owner" | "byoc";
  sharedOutbox: Outbox;
  draftScope?: string;
  recipientMode?: string | null;
  byocAliasFromNames?: Record<string, string | null>;
  onByocGlobalSent?: () => void;
}) {
  const [dock, setDock] = useState<{ windows: DockWindow[]; capHitCount: number }>({
    windows: [],
    capHitCount: 0,
  });
  const [capNotice, setCapNotice] = useState<string | null>(null);
  const { windows, capHitCount } = dock;

  useEffect(() => {
    if (capHitCount === 0) return;
    setCapNotice(t("composer.dockLimit", { n: MAX_DOCK_WINDOWS }));
    const timer = setTimeout(() => setCapNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [capHitCount]);

  const openCompose = useCallback((opts: ComposeLaunchOptions = {}) => {
    setDock((prev) => {
      if (prev.windows.length >= MAX_DOCK_WINDOWS) {
        return { windows: prev.windows, capHitCount: prev.capHitCount + 1 };
      }
      const blank = !opts.initialTo && !opts.initialSubject && !opts.initialBody && !opts.initialBodyHtml;
      const context = opts.draftContext ?? (blank ? opts.initialFrom ?? "" : null);
      const slot = draftScope && context !== null
        ? Array.from({ length: MAX_DOCK_WINDOWS }, (_, i) => `${mode}:${draftScope}:${context}:${i}`)
            .find(s => !prev.windows.some(w => w.slot === s))
        : undefined;
      return {
        windows: [
          ...prev.windows,
          {
            ...opts,
            slot,
            id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            minimized: false,
            maximized: false,
          },
        ],
        capHitCount: prev.capHitCount,
      };
    });
  }, [draftScope, mode]);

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
    () => ({ openCompose, windowCount: windows.length, outbox: sharedOutbox, mode }),
    [openCompose, windows.length, sharedOutbox, mode],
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
                      mode={mode}
                      draftSlot={win.slot ?? (mode === "byoc" ? null : win.id)}
                      recipientMode={recipientMode}
                      initialFrom={win.initialFrom}
                      initialFromName={win.initialFromName}
                      initialTo={win.initialTo}
                      initialCc={win.initialCc}
                      initialSubject={win.initialSubject}
                      initialBody={win.initialBody}
                      initialBodyHtml={win.initialBodyHtml}
                      byocAliasFromNames={byocAliasFromNames}
                      byocReplyHeaders={
                        win.inReplyTo || win.references?.length
                          ? { inReplyTo: win.inReplyTo, references: win.references }
                          : undefined
                      }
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
                      onByocSent={(res) => {
                        win.onByocSent?.(res);
                        onByocGlobalSent?.();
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

function OwnerComposeDockProvider({ children, draftScope }: { children: ReactNode; draftScope?:string }) {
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
  return (
    <ComposeDockCore mode="owner" sharedOutbox={sharedOutbox} draftScope={draftScope}>
      {children}
    </ComposeDockCore>
  );
}

function ByocComposeDockProvider({
  children,
  byocContext,
}: {
  children: ReactNode;
  byocContext: ByocComposeContext;
}) {
  const onSentRef = useRef(byocContext.onSent);
  onSentRef.current = byocContext.onSent;

  const sharedOutbox = useMemo<Outbox>(() => ({
    capabilities: null,
    aliases: byocContext.aliases.map((a) => ({
      id: a.address,
      address: a.address,
      label: a.fromName || a.label || null,
      signatureHtml: a.signatureHtml ?? null,
      sendingAddress: a.address,
    })),
    reload: () => onSentRef.current?.(),
  }), [byocContext.aliases]);

  const fromNames = useMemo(
    () => Object.fromEntries(byocContext.aliases.map((a) => [a.address.toLowerCase(), a.fromName ?? null])),
    [byocContext.aliases],
  );

  return (
    <ComposeDockCore
      mode="byoc"
      sharedOutbox={sharedOutbox}
      draftScope={byocContext.draftScope}
      recipientMode={byocContext.recipientMode}
      byocAliasFromNames={fromNames}
      onByocGlobalSent={() => onSentRef.current?.()}
    >
      {children}
    </ComposeDockCore>
  );
}

/**
 * Persistent Multi-Window Docked Composer Tray (bottom-right Gmail/Outlook style)
 * unified across both Owner (self-hosted D1) and BYOC (customer sovereign D1) modes.
 */
export function ComposeDockProvider({
  children,
  mode = "owner",
  ownerScope,
  byocContext,
}: {
  children: ReactNode;
  mode?: "owner" | "byoc";
  ownerScope?:string;
  byocContext?: ByocComposeContext;
}) {
  if (mode === "byoc") {
    return (
      <ByocComposeDockProvider
        byocContext={byocContext ?? { aliases: [] }}
      >
        {children}
      </ByocComposeDockProvider>
    );
  }
  return <OwnerComposeDockProvider draftScope={ownerScope}>{children}</OwnerComposeDockProvider>;
}
