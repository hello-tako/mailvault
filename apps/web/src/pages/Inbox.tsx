import { withStepUp } from "../lib/passkeys";
import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { useComposeDock } from "../lib/composeDock";
import { localMailCache } from "../lib/localCache";
import { navigate, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { useOutbox } from "../lib/useOutbox";
import { useSelection } from "../lib/useSelection";
import { VIEWS, queryFor, type View } from "../lib/mailviews";
import { selectableMailboxes } from "../lib/mailboxes";
import { useMediaQuery } from "../lib/useMediaQuery";
import { MQ_BELOW_DESKTOP, MQ_SPLIT_PANE } from "../lib/breakpoints";
import { NEW_MAIL_EVENT } from "../lib/live";
import { t, lang } from "../lib/i18n";
import { ConfirmDialog, EmptyState, ErrorBanner, Loading, SkeletonList } from "../components/ui";
import { IconChevronDown, IconCompose, IconTag } from "../components/Icons";
import { MsgItem } from "../components/MessageRow";
import { BulkBar } from "../components/mail/BulkBar";
import { InboxToolbar } from "../components/mail/InboxToolbar";
import { BulkMessageAction } from "@mailvault/shared/constants";
import type { InboxCategoryTab, MessageSummary } from "@mailvault/shared";

const JEV_CATEGORIES: Array<{ key: InboxCategoryTab; label: string }> = [
  { key: "primary", label: "inbox.catPrimary" },
  { key: "updates", label: "inbox.catUpdates" },
  { key: "finance", label: "inbox.catFinance" },
  { key: "promotions", label: "inbox.catPromotions" },
  { key: "social", label: "inbox.catSocialShort" },
];

const LABEL_COLORS = ["#4f46e5", "#047857", "#b45309", "#dc2626", "#0369a1", "#be185d", "#7c3aed"];

function labelChipStyle(color: string) {
  return {
    background: `color-mix(in srgb, ${color} 18%, var(--surface))`,
    borderColor: `color-mix(in srgb, ${color} 45%, var(--border))`,
    color: "var(--text)",
  };
}

const MessageDetail = lazy(() => import("./MessageDetail").then((m) => ({ default: m.MessageDetail })));
const Composer = lazy(() => import("../components/Composer").then((m) => ({ default: m.Composer })));

const PAGE = 50;

function parseViewParam(raw: string | null): View {
  if (raw && (VIEWS as string[]).includes(raw)) return raw as View;
  return "all";
}

function daySeparator(prevIso: string | undefined, iso: string): React.ReactNode {
  const label = (d: Date): string => {
    const now = new Date();
    const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
    if (diffDays <= 0) return t("inbox.today");
    if (diffDays === 1) return t("inbox.yesterday");
    return d.toLocaleDateString(lang() === "vi" ? "vi-VN" : "en-GB", {
      day: "numeric",
      month: "short",
      year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
    });
  };
  const current = label(new Date(iso));
  if (prevIso && label(new Date(prevIso)) === current) return null;
  return (
    <li className="list-sep" role="presentation">
      {current}
    </li>
  );
}

export function Inbox({ aliasId, domainId }: { aliasId?: string; domainId?: string }) {
  const { query: route } = useRoute();
  const routeView = parseViewParam(route.get("view"));
  const routeQuery = route.get("q") ?? "";

  const [q, setQ] = useState(routeQuery);
  const [search, setSearch] = useState(routeQuery);
  const [view, setView] = useState<View>(routeView);
  const [category, setCategory] = useState<InboxCategoryTab | null>(null);
  const [labelId, setLabelId] = useState<string | null>(null);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [addingLabel, setAddingLabel] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [newLabelColor, setNewLabelColor] = useState(LABEL_COLORS[0]!);
  const [undoTrashIds, setUndoTrashIds] = useState<string[] | null>(null);
  const [undoToastNotice, setUndoToastNotice] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const { openCompose } = useComposeDock();
  const [pages, setPages] = useState<{ cursor: string | null; shown: number }[]>([{ cursor: null, shown: 0 }]);
  const [offset, setOffset] = useState(0);
  const [composing, setComposing] = useState(false);
  const [scheduledNonce, setScheduledNonce] = useState(0);
  const [grouped, setGrouped] = useState(() => localStorage.getItem("mailvault-threaded") !== "0");
  const [busy, setBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const labelPopoverRef = useRef<HTMLDivElement | null>(null);

  const wide = useMediaQuery(MQ_SPLIT_PANE);
  const belowDesktop = useMediaQuery(MQ_BELOW_DESKTOP);
  const openId = wide ? route.get("open") : null;

  // Keep local folder view & top-bar search synchronized with URL parameters.
  useEffect(() => {
    setView(routeView);
    if (routeView !== "all") setCategory(null);
  }, [routeView]);

  useEffect(() => {
    setQ(routeQuery);
    setSearch(routeQuery);
  }, [routeQuery]);

  // Close the Labels popover on outside click or Escape.
  useEffect(() => {
    if (!labelsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!labelPopoverRef.current?.contains(e.target as Node)) {
        setLabelsOpen(false);
        setAddingLabel(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLabelsOpen(false);
        setAddingLabel(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [labelsOpen]);

  const selectView = useCallback(
    (next: View) => {
      setView(next);
      if (next !== "all") setCategory(null);
      const sp = new URLSearchParams(route.toString());
      sp.delete("open");
      if (next === "all") sp.delete("view");
      else sp.set("view", next);
      const qs = sp.toString();
      navigate(`/inbox${qs ? `?${qs}` : ""}`);
    },
    [route],
  );

  const cursorMode = !search && !grouped;
  const page = pages[pages.length - 1]!;

  const query = useMemo(
    () =>
      queryFor(view, {
        q: search,
        aliasId,
        domainId,
        category,
        labelId,
        offset: cursorMode ? 0 : offset,
        before: cursorMode ? (page.cursor ?? undefined) : undefined,
        limit: PAGE,
        threaded: grouped && !search,
      }),
    [view, search, aliasId, domainId, category, labelId, offset, grouped, cursorMode, page.cursor],
  );

  const { data, error, loading, reload } = useAsync(() => api.listMessages(query), [query], { live: true });
  const { data: counters, reload: reloadCounters } = useAsync(() => api.messageCounters(domainId), [domainId]);
  const { data: labelsData, reload: reloadLabels } = useAsync(() => api.listLabels(), []);
  const syncCounters = useCallback(() => {
    reloadCounters();
    window.dispatchEvent(new Event("mailvault:counters-changed"));
  }, [reloadCounters]);

  useEffect(() => {
    if (!counters) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const op =
      counters.inbox.unread > 0 ? nav.setAppBadge?.(counters.inbox.unread) : nav.clearAppBadge?.();
    if (op && typeof op.catch === "function") op.catch(() => undefined);
  }, [counters]);

  const outbox = useOutbox();
  const domains = useAsync(() => (wide ? Promise.resolve(null) : api.listDomains()), [wide]);

  const mailboxes = useMemo(
    () =>
      selectableMailboxes(
        (domains.data?.items ?? []).map((d) => ({
          domainId: d.id,
          name: d.name,
          mailStatus: d.mailStatus,
        })),
        domainId,
      ),
    [domains.data, domainId],
  );

  useEffect(() => {
    setOffset(0);
    setPages([{ cursor: null, shown: 0 }]);
  }, [view, search, aliasId, domainId, category, labelId]);

  const [flagOverrides, setFlagOverrides] = useState<Record<string, { isRead?: boolean; starred?: boolean }>>({});
  const items = useMemo(() => {
    const raw = data?.items ?? [];
    const merged =
      Object.keys(flagOverrides).length === 0 ? raw : raw.map((m) => (flagOverrides[m.id] ? { ...m, ...flagOverrides[m.id] } : m));
    if (view === "unread") return merged.filter((m) => !m.isRead);
    if (view === "starred") return merged.filter((m) => m.starred);
    return merged;
  }, [data, flagOverrides, view]);
  const orderedIds = useMemo(() => items.map((m) => m.id), [items]);
  const splitRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const saved = localStorage.getItem("mailvault-pane-width");
    if (saved && splitRef.current) splitRef.current.style.setProperty("--pane-w", `${saved}px`);
  }, [openId, wide]);
  const selection = useSelection(orderedIds);

  useEffect(() => {
    selection.clear();
    setFlagOverrides({});
  }, [query]);

  const buildOpenPath = useCallback(
    (id: string | null) => {
      const sp = new URLSearchParams(route.toString());
      if (id) sp.set("open", id);
      else sp.delete("open");
      const qs = sp.toString();
      return `/inbox${qs ? `?${qs}` : ""}`;
    },
    [route],
  );

  const openMessage = useCallback(
    (id: string | null) => {
      navigate(buildOpenPath(id));
    },
    [buildOpenPath],
  );

  const armed = useRef(false);
  const known = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const onNewMail = () => {
      armed.current = true;
    };
    window.addEventListener(NEW_MAIL_EVENT, onNewMail);
    return () => window.removeEventListener(NEW_MAIL_EVENT, onNewMail);
  }, []);

  useEffect(() => {
    if (!data) return;
    void localMailCache.cacheMessages(data.items);
    const ids = new Set(data.items.map((m) => m.id));
    const wasArmed = armed.current;
    const previous = known.current;
    armed.current = false;
    known.current = ids;
    reloadCounters();
    if (!wasArmed || !previous) return;
    const arrived = [...ids].filter((id) => !previous.has(id));
    if (arrived.length === 0) return;
    setFresh(new Set(arrived));
    const timer = setTimeout(() => setFresh(new Set()), 1700);
    return () => clearTimeout(timer);
  }, [data, reloadCounters]);

  const runBulk = useCallback(
    async (action: BulkMessageAction) => {
      if (selection.count === 0 || busy) return;
      setBusy(true);
      setBulkError(null);
      if (action === BulkMessageAction.Read || action === BulkMessageAction.Unread) {
        const isRead = action === BulkMessageAction.Read;
        setFlagOverrides((prev) => {
          const next = { ...prev };
          for (const id of selection.ids) next[id] = { ...next[id], isRead };
          return next;
        });
      } else if (action === BulkMessageAction.Star || action === BulkMessageAction.Unstar) {
        const starred = action === BulkMessageAction.Star;
        setFlagOverrides((prev) => {
          const next = { ...prev };
          for (const id of selection.ids) next[id] = { ...next[id], starred };
          return next;
        });
      }
      try {
        const selectedIds = [...selection.ids];
        await (action === BulkMessageAction.Delete
          ? withStepUp(() => api.bulkMessages(selectedIds, action))
          : api.bulkMessages(selectedIds, action));
        selection.clear();
        setConfirmDelete(false);
        syncCounters();
        if (action === BulkMessageAction.Trash) {
          setUndoTrashIds(selectedIds);
          setUndoToastNotice(null);
        }
        if (
          action === BulkMessageAction.Delete ||
          action === BulkMessageAction.Archive ||
          action === BulkMessageAction.Unarchive ||
          action === BulkMessageAction.Trash ||
          action === BulkMessageAction.Untrash ||
          action === BulkMessageAction.Spam ||
          action === BulkMessageAction.NotSpam
        ) {
          reload();
        }
      } catch (e) {
        setFlagOverrides({});
        setBulkError(e instanceof Error ? e.message : t("bulk.failed"));
      } finally {
        setBusy(false);
      }
    },
    [selection, busy, reload, syncCounters],
  );

  const toggleStar = useCallback(
    async (m: MessageSummary) => {
      setBulkError(null);
      const starred = !m.starred;
      setFlagOverrides((prev) => ({ ...prev, [m.id]: { ...prev[m.id], starred } }));
      try {
        await api.bulkMessages([m.id], starred ? BulkMessageAction.Star : BulkMessageAction.Unstar);
        syncCounters();
      } catch (e) {
        setFlagOverrides((prev) => {
          const { [m.id]: _dropped, ...rest } = prev;
          return rest;
        });
        setBulkError(e instanceof Error ? e.message : t("bulk.failed"));
      }
    },
    [syncCounters],
  );

  const step = useCallback(
    (from: number, dir: 1 | -1) => {
      const order = items.map((_, i) => i);
      const forward = dir === 1 ? order : [...order].reverse();
      const start = dir === 1 ? from + 1 : from - 1;
      const candidates = forward.filter((i) => (dir === 1 ? i > start - 1 : i < start + 1));
      const nextUnread = candidates.find((i) => !items[i]?.isRead);
      const idx =
        nextUnread ?? candidates.find((i) => items[i]) ?? (dir === 1 ? 0 : items.length - 1);
      const target = items[idx];
      if (target) openMessage(target.id);
    },
    [items, openMessage],
  );

  const markRead = useCallback(
    async (id: string, isRead: boolean, advance: boolean) => {
      setFlagOverrides((prev) => ({ ...prev, [id]: { ...prev[id], isRead } }));
      await api.setMessageRead(id, isRead).catch(() => undefined);
      reloadCounters();
      const idx = items.findIndex((m) => m.id === id);
      if (advance && isRead && items.length > 1) step(idx, 1);
    },
    [items, reloadCounters, step],
  );

  useEffect(() => {
    const syncOnce = () => {
      void localMailCache
        .getLastSeq()
        .then((sinceSeq) => api.deltaSync(sinceSeq, 100))
        .then((delta) => localMailCache.applyDelta(delta))
        .catch(() => undefined);
    };
    syncOnce();
    window.addEventListener(NEW_MAIL_EVENT, syncOnce);
    return () => {
      window.removeEventListener(NEW_MAIL_EVENT, syncOnce);
    };
  }, []);

  const launchCompose = useCallback(() => {
    if (wide) {
      openCompose({
        onScheduled: () => setScheduledNonce((n) => n + 1),
        onSent: (outcome) => {
          navigate(`/inbox?view=sent&open=${encodeURIComponent(outcome.id)}`);
          reload();
          outbox.reload();
          syncCounters();
        },
      });
    } else {
      setComposing(true);
    }
  }, [wide, openCompose, reload, outbox, syncCounters]);

  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector(".palette, .modal")) return;
      if (e.key === "Escape" && selection.count > 0) {
        e.preventDefault();
        selection.clear();
        return;
      }
      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      )
        return;
      if (items.length === 0) return;
      const idx = items.findIndex((m) => m.id === openId);
      const key = e.key.toLowerCase();
      if (key === "j" || key === "k") {
        e.preventDefault();
        step(idx, key === "j" ? 1 : -1);
        return;
      }
      if (e.key === "Escape" && openId) {
        e.preventDefault();
        openMessage(null);
        return;
      }
      if (key === "c") {
        e.preventDefault();
        launchCompose();
        return;
      }
      if ((key === "x" || key === "s") && openId) {
        e.preventDefault();
        if (key === "x") selection.toggle(openId);
        else {
          const current = items.find((m) => m.id === openId);
          if (current) void toggleStar(current);
        }
        return;
      }
      if ((key === "e" || key === "u") && openId) {
        e.preventDefault();
        const current = items.find((m) => m.id === openId);
        if (current) void markRead(openId, key === "e" ? true : !current.isRead, key === "e");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wide, items, openId, step, openMessage, markRead, selection, toggleStar, launchCompose]);

  useEffect(() => {
    if (!openId) return;
    document.querySelector(`[data-msg-id="${openId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openId]);

  const total = data?.total ?? 0;
  const hasPrev = cursorMode ? pages.length > 1 : offset > 0;
  const hasNext = cursorMode ? !!data?.nextCursor : data ? offset + PAGE < total : false;

  const scope = aliasId || domainId || search || view !== "all" || category !== null || labelId !== null;
  const scoped = !!(aliasId || domainId);
  const activeLabel = (labelsData?.items ?? []).find((l) => l.id === labelId) ?? null;

  const labelsControl = (
    <div className="label-popover-wrap" ref={labelPopoverRef}>
      <button
        type="button"
        className={`small label-trigger${activeLabel ? " is-active" : ""}`}
        aria-expanded={labelsOpen}
        aria-haspopup="dialog"
        style={activeLabel ? labelChipStyle(activeLabel.color) : undefined}
        onClick={() => setLabelsOpen((o) => !o)}
      >
        {activeLabel ? (
          <span className="label-dot" aria-hidden="true" style={{ background: activeLabel.color }} />
        ) : (
          <IconTag size={14} />
        )}
        <span>{activeLabel ? activeLabel.name : t("inbox.labelsBtn")}</span>
        <IconChevronDown size={13} />
      </button>

      {labelsOpen ? (
        <div className="label-pop" role="dialog" aria-label={t("labels.title")}>
          <button
            type="button"
            className={`label-pop-item${labelId === null ? " active" : ""}`}
            onClick={() => {
              setLabelId(null);
              setLabelsOpen(false);
            }}
          >
            <span>{t("labels.all")}</span>
          </button>

          {(labelsData?.items ?? []).map((lbl) => (
            <button
              key={lbl.id}
              type="button"
              className={`label-pop-item${labelId === lbl.id ? " active" : ""}`}
              style={labelId === lbl.id ? labelChipStyle(lbl.color) : undefined}
              onClick={() => {
                setLabelId(labelId === lbl.id ? null : lbl.id);
                setLabelsOpen(false);
              }}
            >
              <span className="label-dot" aria-hidden="true" style={{ background: lbl.color }} />
              <span className="label-pop-name">{lbl.name}</span>
              {(lbl.messageCount ?? 0) > 0 ? (
                <span className="faint" style={{ fontSize: 11, marginLeft: "auto" }}>
                  {lbl.messageCount}
                </span>
              ) : null}
            </button>
          ))}

          <div className="label-pop-foot">
            {addingLabel ? (
              <div className="stack" style={{ gap: 6 }}>
                <input
                  type="text"
                  value={newLabelName}
                  onChange={(e) => setNewLabelName(e.target.value)}
                  placeholder={t("labels.namePlaceholder")}
                  maxLength={48}
                  style={{ minHeight: 34, padding: "5px 8px", fontSize: 13 }}
                />
                <div className="row spread" style={{ gap: 6 }}>
                  <div className="row" style={{ gap: 4 }}>
                    {LABEL_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        aria-label={c}
                        className={`color-swatch${newLabelColor === c ? " active" : ""}`}
                        style={{ background: c }}
                        onClick={() => setNewLabelColor(c)}
                      />
                    ))}
                  </div>
                  <button
                    type="button"
                    className="small primary"
                    disabled={!newLabelName.trim()}
                    onClick={() => {
                      const name = newLabelName.trim();
                      if (!name) return;
                      void api
                        .createLabel({ name, color: newLabelColor })
                        .then(() => {
                          setNewLabelName("");
                          setAddingLabel(false);
                          reloadLabels();
                        })
                        .catch((err: unknown) =>
                          setBulkError(err instanceof Error ? err.message : t("common.saveFail")),
                        );
                    }}
                  >
                    {t("labels.create")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="ghost small block"
                onClick={() => setAddingLabel(true)}
              >
                {t("labels.new")}
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );

  const list = (
    <>
      {loading && !data && <SkeletonList rows={6} />}

      {data && data.items.length === 0 && (
        <EmptyState
          art={scope ? "search" : "mailbox"}
          title={t(scope ? "inbox.noMatch" : "inbox.empty")}
          hint={t(scope ? "inbox.filterHint" : "inbox.emptyHint")}
          action={
            scope ? (
              <button
                type="button"
                className="small"
                onClick={() => {
                  setQ("");
                  setSearch("");
                  setCategory(null);
                  setLabelId(null);
                  navigate("/inbox");
                }}
              >
                {t("inbox.clearFilters")}
              </button>
            ) : (
              <button type="button" className="primary" onClick={() => navigate("/aliases?new=1")}>
                {t("dash.newAlias")}
              </button>
            )
          }
        />
      )}

      {data && data.items.length > 0 && (
        <>
          <div>
            {selection.count > 0 ? (
              <BulkBar
                count={selection.count}
                allSelected={selection.allSelected}
                someSelected={selection.count > 0}
                busy={busy}
                view={view}
                onToggleAll={selection.toggleAll}
                onAction={(action) => void runBulk(action)}
                onDelete={() => setConfirmDelete(true)}
              />
            ) : null}
            <ul className={`msg-list ${localStorage.getItem("mailvault-density") === "compact" ? "compact" : ""}`}>
              {items.map((m, i) => (
                <Fragment key={m.id}>
                  {daySeparator(items[i - 1]?.receivedAt, m.receivedAt)}
                  <MsgItem
                    key={m.id}
                    m={m}
                    swipe={!wide}
                    onSwipeArchive={() => {
                      void api.bulkMessages([m.id], BulkMessageAction.Archive).then(() => {
                        reload();
                        reloadCounters();
                      });
                    }}
                    onSwipeRead={() => {
                      void api
                        .bulkMessages([m.id], m.isRead ? BulkMessageAction.Unread : BulkMessageAction.Read)
                        .then(() => {
                          reload();
                          reloadCounters();
                        });
                    }}
                    scoped={scoped}
                    fresh={fresh.has(m.id)}
                    active={m.id === openId}
                    wide={wide}
                    openHref={wide ? buildOpenPath(m.id) : undefined}
                    selected={selection.has(m.id)}
                    onOpen={openMessage}
                    onSelect={selection.toggle}
                    onStar={(row) => void toggleStar(row)}
                  />
                </Fragment>
              ))}
            </ul>
          </div>
          <div className="pager">
            <span className="faint" style={{ fontSize: 13 }}>
              {t("inbox.showing", {
                from: cursorMode ? page.shown + 1 : offset + 1,
                to: cursorMode ? page.shown + items.length : Math.min(offset + PAGE, total),
                total,
              })}
            </span>
            <div className="row">
              <button
                type="button"
                className="small"
                disabled={!hasPrev}
                onClick={() =>
                  cursorMode ? setPages(pages.slice(0, -1)) : setOffset(Math.max(0, offset - PAGE))
                }
              >
                {t("inbox.newer")}
              </button>
              <button
                type="button"
                className="small"
                disabled={!hasNext}
                onClick={() => {
                  if (!cursorMode) setOffset(offset + PAGE);
                  else if (data?.nextCursor)
                    setPages([...pages, { cursor: data.nextCursor, shown: page.shown + items.length }]);
                }}
              >
                {t("inbox.older")}
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {composing && (
        <Suspense fallback={null}>
          <Composer
            sendableAliases={outbox.aliases}
            remaining={outbox.capabilities?.remaining ?? 0}
            bindingMissing={outbox.capabilities?.bindingMissing}
            onClose={() => setComposing(false)}
            onScheduled={() => setScheduledNonce((n) => n + 1)}
            onSent={(outcome) => {
              setComposing(false);
              selectView("sent");
              reload();
              outbox.reload();
              if (wide) openMessage(outcome.id);
            }}
          />
        </Suspense>
      )}

      {error && <ErrorBanner message={error} />}
      {bulkError && <ErrorBanner message={bulkError} />}

      {undoTrashIds && undoTrashIds.length > 0 ? (
        <div className="banner ok row spread wrap" style={{ marginBottom: 10, gap: 8 }}>
          <span>{t("trash.movedToast", { n: undoTrashIds.length })}</span>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="small primary"
              onClick={() => {
                const idsToRestore = undoTrashIds;
                setUndoTrashIds(null);
                void api
                  .bulkMessages(idsToRestore, BulkMessageAction.Untrash)
                  .then(() => {
                    setUndoToastNotice(t("trash.restoredToast"));
                    reload();
                    reloadCounters();
                  })
                  .catch((e: unknown) =>
                    setBulkError(e instanceof Error ? e.message : t("bulk.failed")),
                  );
              }}
            >
              {t("trash.undo")}
            </button>
            <button
              type="button"
              className="ghost small"
              onClick={() => setUndoTrashIds(null)}
            >
              ✕
            </button>
          </div>
        </div>
      ) : null}

      {undoToastNotice ? (
        <div className="banner ok row spread" style={{ marginBottom: 10 }}>
          <span>{undoToastNotice}</span>
          <button type="button" className="ghost small" onClick={() => setUndoToastNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}

      <InboxToolbar
        view={view}
        onView={selectView}
        counters={counters}
        q={q}
        onQ={setQ}
        search={search}
        onSearch={setSearch}
        mailboxes={mailboxes}
        domainId={domainId}
        aliasId={aliasId}
        grouped={grouped}
        onGrouped={(next) => {
          setGrouped(next);
          localStorage.setItem("mailvault-threaded", next ? "1" : "0");
        }}
        onRefresh={() => {
          reload();
          reloadLabels();
        }}
        onMarkAllRead={() => {
          void api
            .markAllRead({
              filter: "unread",
              domainId,
              aliasId,
              q: (search || q).trim() || undefined,
            })
            .then(() => {
              reload();
              reloadCounters();
            });
        }}
        mailboxPicker={!wide}
        hideFolderTabs={wide}
        labelsSlot={labelsControl}
      />

      {/* Single sleek Gmail-style underlined Category Tab strip */}
      {view === "all" && !search ? (
        <div className="cat-tabs" role="tablist" aria-label={t("inbox.catAll")}>
          <button
            type="button"
            role="tab"
            aria-selected={category === null}
            className={`cat-tab${category === null ? " active" : ""}`}
            onClick={() => setCategory(null)}
          >
            <span>{t("inbox.all")}</span>
          </button>
          {JEV_CATEGORIES.map((cat) => {
            const cUnread = counters?.categories?.[cat.key]?.unread ?? 0;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={category === cat.key}
                className={`cat-tab${category === cat.key ? " active" : ""}`}
                onClick={() => setCategory(cat.key)}
              >
                <span>{t(cat.label)}</span>
                {cUnread > 0 ? <span className="pill accent" style={{ marginLeft: 6 }}>{cUnread}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {view === "trash" ? (
        <div className="banner row spread wrap" style={{ margin: "10px 14px 0", gap: 8 }}>
          <span className="muted">{t("trash.retentionHint")}</span>
          {(counters?.trash?.total ?? 0) > 0 ? (
            <button
              type="button"
              className="small danger"
              disabled={busy}
              onClick={() => setConfirmEmptyTrash(true)}
            >
              {t("trash.emptyBtn")}
            </button>
          ) : null}
        </div>
      ) : null}

      <ScheduledStrip refreshKey={scheduledNonce} />

      {wide && openId ? (
        <div className="inbox-split has-open" ref={splitRef}>
          <div className="inbox-pane-list">{list}</div>
          <div className="inbox-pane-reader" key={openId}>
            <Suspense fallback={<Loading />}>
              <MessageDetail
                id={openId}
                pane
                onClose={() => openMessage(null)}
                onOpenMessage={openMessage}
                onRead={(id) => void markRead(id, true, true)}
                onDeleted={() => {
                  reload();
                  reloadCounters();
                }}
                onTrashed={(trashedId) => {
                  setUndoTrashIds([trashedId]);
                  setUndoToastNotice(null);
                  reload();
                  reloadCounters();
                }}
              />
            </Suspense>
          </div>
        </div>
      ) : (
        list
      )}

      {belowDesktop && !composing ? (
        <button
          type="button"
          className="mobile-compose-fab"
          onClick={launchCompose}
          disabled={outbox.aliases.length === 0}
          title={outbox.aliases.length === 0 ? t("composer.noAliases") : t("inbox.compose")}
        >
          <IconCompose size={18} />
          <span>{t("inbox.compose")}</span>
        </button>
      ) : null}

      {confirmDelete && selection.count > 0 && (
        <ConfirmDialog
          title={t("bulk.deleteTitle", { n: selection.count })}
          confirmLabel={t("bulk.deleteConfirm", { n: selection.count })}
          description={t("bulk.deleteBody")}
          onConfirm={() => void runBulk(BulkMessageAction.Delete)}
          onClose={() => setConfirmDelete(false)}
        />
      )}

      {confirmEmptyTrash && (
        <ConfirmDialog
          title={t("trash.emptyTitle")}
          confirmLabel={t("trash.emptyConfirm")}
          description={t("trash.emptyBody")}
          onConfirm={() => {
            setBusy(true);
            void withStepUp(() => api.emptyTrash())
              .then(() => {
                setConfirmEmptyTrash(false);
                reload();
                reloadCounters();
              })
              .catch((e: unknown) =>
                setBulkError(e instanceof Error ? e.message : t("common.deleteFail")),
              )
              .finally(() => setBusy(false));
          }}
          onClose={() => setConfirmEmptyTrash(false)}
        />
      )}
    </div>
  );
}

function ScheduledStrip({ refreshKey = 0 }: { refreshKey?: number }) {
  const { data, reload } = useAsync(() => api.scheduledList(), [refreshKey]);
  if (!data || data.items.length === 0) return null;
  return (
    <div className="banner" style={{ marginTop: 10 }}>
      {t("inbox.scheduledStrip", { n: data.items.length })}
      <span className="row wrap" style={{ gap: 8, marginLeft: 8 }}>
        {data.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="ghost small"
            onClick={() => {
              void api.cancelScheduled(item.id).then(reload);
            }}
          >
            {t("inbox.scheduledCancel", { subject: item.subject || item.to || "" })}
          </button>
        ))}
      </span>
    </div>
  );
}
