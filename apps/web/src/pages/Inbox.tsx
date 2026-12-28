import { withStepUp } from "../lib/passkeys";
import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { useComposeDock, useSharedOutbox } from "../lib/composeDock";
import { localMailCache } from "../lib/localCache";
import { INBOX_TABS, countInboxTabs, matchesInboxTab, parseInboxTab, type InboxTab } from "../lib/splitInbox";
import { navigate, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import type { Outbox } from "../lib/useOutbox";
import { useSelection } from "../lib/useSelection";
import { VIEWS, VIEW_LABEL, queryFor, type View } from "../lib/mailviews";
import { useMediaQuery } from "../lib/useMediaQuery";
import { MQ_SPLIT_PANE } from "../lib/breakpoints";
import { NEW_MAIL_EVENT } from "../lib/live";
import { t } from "../lib/i18n";
import { ConfirmDialog, EmptyState, ErrorBanner, Loading, SkeletonList, cssVars } from "../components/ui";
import { IconBell, IconCheck, IconChevronDown, IconCompose, IconCreditCard, IconSparkles, IconTag, IconTrash, IconUsers } from "../components/Icons";
import type { IconInbox } from "../components/Icons";
import { MsgItem } from "../components/MessageRow";
import { BulkBar } from "../components/mail/BulkBar";
import { InboxToolbar } from "../components/mail/InboxToolbar";
import { BriefingCard } from "../components/BriefingCard";
import { MailboxSwitcherBar } from "../components/mail/MailboxSwitcherBar";
import { ScreenerView } from "../components/mail/ScreenerView";
import type { NormalizedMailboxItem } from "../lib/mail-adapter";
import { BulkMessageAction } from "@mailvault/shared/constants";
import type { InboxCategoryTab, MessageCounters, MessageSummary, SaasSessionView } from "@mailvault/shared";

const JEV_CATEGORIES: Array<{
  key: InboxCategoryTab;
  label: string;
  Icon: typeof IconInbox;
}> = [
  { key: "primary", label: "inbox.catPrimary", Icon: IconSparkles },
  { key: "updates", label: "inbox.catUpdates", Icon: IconBell },
  { key: "finance", label: "inbox.catFinance", Icon: IconCreditCard },
  { key: "promotions", label: "inbox.catPromotions", Icon: IconTag },
  { key: "social", label: "inbox.catSocialShort", Icon: IconUsers },
];

const LABEL_COLORS = ["#4f46e5", "#047857", "#b45309", "#dc2626", "#0369a1", "#be185d", "#7c3aed"];

/** A label's colour reaches CSS as `--label`; `.is-tinted` mixes it into the chip. */
function labelChipStyle(color: string) {
  return cssVars({ "--label": color });
}

const MessageDetail = lazy(() => import("./MessageDetail").then((m) => ({ default: m.MessageDetail })));
const Composer = lazy(() => import("../components/Composer").then((m) => ({ default: m.Composer })));

const PAGE = 50;
const EMPTY_OUTBOX: Outbox = { capabilities: null, aliases: [], reload: () => undefined };

function parseViewParam(raw: string | null): View {
  if (raw && (VIEWS as string[]).includes(raw)) return raw as View;
  return "all";
}

function parseCategoryParam(raw: string | null): InboxCategoryTab | null {
  if (raw && JEV_CATEGORIES.some((c) => c.key === raw)) return raw as InboxCategoryTab;
  return null;
}

function readDensity(): "cozy" | "compact" {
  try {
    return localStorage.getItem("mailvault-density") === "compact" ? "compact" : "cozy";
  } catch {
    return "cozy";
  }
}

export function Inbox({
  aliasId,
  domainId,
  globalCounters,
  mailboxes = [],
  session,
  forcedOpenId,
  onSwitchWorkspace,
}: {
  aliasId?: string;
  domainId?: string;
  globalCounters?: MessageCounters | null;
  mailboxes?: NormalizedMailboxItem[];
  session?: SaasSessionView | null;
  /** `/messages/:id` on a wide screen: the reader opens in the pane beside the list. */
  forcedOpenId?: string;
  onSwitchWorkspace?: (workspaceId: string) => Promise<void>;
}) {
  const { query: route } = useRoute();
  const tab = parseInboxTab(route.get("tab"));
  const routeView = parseViewParam(route.get("view"));
  const routeQuery = route.get("q") ?? "";
  const routeCategory = routeView === "all" ? parseCategoryParam(route.get("cat")) : null;
  const routeLabel = route.get("label") || null;

  const [search, setSearch] = useState(routeQuery);
  const [view, setView] = useState<View>(routeView);
  const [category, setCategory] = useState<InboxCategoryTab | null>(routeCategory);
  const [cachedSnapshot, setCachedSnapshot] = useState<MessageSummary[] | null>(null);
  const [labelId, setLabelId] = useState<string | null>(routeLabel);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [addingLabel, setAddingLabel] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [newLabelColor, setNewLabelColor] = useState(LABEL_COLORS[0]!);
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null);
  const [editLabelName, setEditLabelName] = useState("");
  const [editLabelColor, setEditLabelColor] = useState(LABEL_COLORS[0]!);
  const [labelBusy, setLabelBusy] = useState(false);
  const [deletingLabel, setDeletingLabel] = useState<{ id: string; name: string } | null>(null);
  const [labelPopStyle, setLabelPopStyle] = useState<CSSProperties | null>(null);
  const [density, setDensity] = useState<"cozy" | "compact">(readDensity);
  const [undoTrashIds, setUndoTrashIds] = useState<string[] | null>(null);
  const [undoToastNotice, setUndoToastNotice] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const { openCompose } = useComposeDock();
  const [pages, setPages] = useState<{ cursor: string | null; shown: number }[]>([{ cursor: null, shown: 0 }]);
  const [offset, setOffset] = useState(0);
  const [composing, setComposing] = useState(false);
  const [searchDraft, setSearchDraft] = useState(routeQuery);
  // The list a reader was closed on with Escape: it stays list-wide until the list changes.
  const [closedListKey, setClosedListKey] = useState<string | null>(null);
  const [scheduledNonce, setScheduledNonce] = useState(0);
  const [grouped, setGrouped] = useState(() => localStorage.getItem("mailvault-threaded") !== "0");
  const [busy, setBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const labelPopoverRef = useRef<HTMLDivElement | null>(null);
  const labelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const labelPopPanelRef = useRef<HTMLDivElement | null>(null);

  const wide = useMediaQuery(MQ_SPLIT_PANE);
  const routeOpenId = wide ? (forcedOpenId ?? route.get("open")) : null;

  // Keep local folder view, category, label & top-bar search synchronized with URL parameters.
  useEffect(() => {
    setView(routeView);
    setCategory(routeCategory);
  }, [routeView, routeCategory]);

  useEffect(() => {
    setLabelId(routeLabel);
  }, [routeLabel]);

  useEffect(() => {
    setSearch(routeQuery);
    setSearchDraft(routeQuery);
  }, [routeQuery]);

  // Local-First <50ms hydration from IndexedDB + incremental background delta sync.
  useEffect(() => {
    let cancelled = false;
    void localMailCache
      .getCachedMessages()
      .then((cached) => {
        if (!cancelled && cached.length > 0) setCachedSnapshot(cached);
      })
      .catch(() => undefined);

    void localMailCache
      .getLastSeq()
      .then((seq) => api.deltaSync(seq, 100))
      .then((delta) => localMailCache.applyDelta(delta))
      .then(() => localMailCache.getCachedMessages())
      .then((freshCached) => {
        if (!cancelled && freshCached.length > 0) setCachedSnapshot(freshCached);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, []);

  // Reflect density changes toggled in Settings or another tab immediately.
  useEffect(() => {
    const sync = () => setDensity(readDensity());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === "mailvault-density") sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("mailvault:density-changed", sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("mailvault:density-changed", sync);
    };
  }, []);

  const updateInboxParams = useCallback(
    (mutate: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams(route.toString());
      mutate(sp);
      const qs = sp.toString();
      navigate(`/inbox${qs ? `?${qs}` : ""}`);
    },
    [route],
  );

  const selectView = useCallback(
    (next: View) => {
      setView(next);
      if (next !== "all") setCategory(null);
      updateInboxParams((sp) => {
        sp.delete("open");
        if (next === "all") {
          sp.delete("view");
        } else {
          sp.set("view", next);
          sp.delete("cat");
        }
      });
    },
    [updateInboxParams],
  );

  const selectCategory = useCallback(
    (next: InboxCategoryTab | null) => {
      setCategory(next);
      updateInboxParams((sp) => {
        sp.delete("open");
        if (next) sp.set("cat", next);
        else sp.delete("cat");
      });
    },
    [updateInboxParams],
  );

  const selectLabel = useCallback(
    (next: string | null) => {
      setLabelId(next);
      updateInboxParams((sp) => {
        sp.delete("open");
        if (next) sp.set("label", next);
        else sp.delete("label");
      });
    },
    [updateInboxParams],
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
  const isScoped = Boolean(domainId || aliasId);
  const hasGlobalCounters = globalCounters !== undefined;
  const { data: scopedCounters, reload: reloadScopedCounters } = useAsync(
    () => (isScoped || !hasGlobalCounters ? api.messageCounters(domainId, aliasId) : Promise.resolve(null)),
    [isScoped, domainId, aliasId, !hasGlobalCounters],
  );
  const counters = isScoped || !hasGlobalCounters ? scopedCounters : globalCounters;
  const { data: labelsData, reload: reloadLabels } = useAsync(() => api.listLabels(), []);
  // The Screener is mailbox-wide (not per address): one list, refreshed on new mail.
  const {
    data: screenerData,
    error: screenerError,
    loading: screenerLoading,
    reload: reloadScreener,
  } = useAsync(() => api.screener(), [], { live: true });
  const syncCounters = useCallback(() => {
    if (isScoped || !hasGlobalCounters) reloadScopedCounters();
    window.dispatchEvent(new Event("mailvault:counters-changed"));
  }, [hasGlobalCounters, isScoped, reloadScopedCounters]);

  const outbox = useSharedOutbox() ?? EMPTY_OUTBOX;

  // Position the portaled Labels popover inside the viewport and close on outside click or Escape.
  useLayoutEffect(() => {
    if (!labelsOpen) {
      setLabelPopStyle(null);
      return;
    }
    const place = () => {
      const trigger = labelTriggerRef.current;
      const pop = labelPopPanelRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 8;
      const popWidth = Math.min(pop?.offsetWidth || 260, vw - pad * 2);
      const desiredHeight = Math.min(pop?.scrollHeight || pop?.offsetHeight || 280, vh - pad * 2);
      const spaceBelow = vh - rect.bottom - pad - 6;
      const spaceAbove = rect.top - pad - 6;
      const openUp = spaceBelow < desiredHeight && spaceAbove > spaceBelow;
      const maxHeight = Math.max(140, Math.min(460, openUp ? spaceAbove : spaceBelow, vh - pad * 2));
      const renderedHeight = Math.min(desiredHeight, maxHeight);
      const left = Math.max(pad, Math.min(rect.right - popWidth, vw - popWidth - pad));
      const top = openUp
        ? Math.max(pad, rect.top - renderedHeight - 6)
        : Math.max(pad, Math.min(rect.bottom + 6, vh - renderedHeight - pad));
      setLabelPopStyle(
        cssVars({ "--pop-top": `${top}px`, "--pop-left": `${left}px`, "--pop-max-h": `${maxHeight}px` }),
      );
    };
    place();
    const close = () => {
      setLabelsOpen(false);
      setAddingLabel(false);
      setEditingLabelId(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        !labelPopoverRef.current?.contains(target) &&
        !labelPopPanelRef.current?.contains(target)
      ) {
        close();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        labelTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [labelsOpen, addingLabel, editingLabelId, labelsData?.items.length]);

  useEffect(() => {
    setOffset(0);
    setPages([{ cursor: null, shown: 0 }]);
  }, [view, search, aliasId, domainId, category, labelId]);

  const [flagOverrides, setFlagOverrides] = useState<Record<string, { isRead?: boolean; starred?: boolean }>>({});
  const canUseLocalFallback =
    !data &&
    cachedSnapshot !== null &&
    view === "all" &&
    !search &&
    !aliasId &&
    !domainId &&
    category === null &&
    labelId === null;

  const baseItems = useMemo(() => {
    const raw = data?.items ?? (canUseLocalFallback ? cachedSnapshot ?? [] : []);
    const merged =
      Object.keys(flagOverrides).length === 0
        ? raw
        : raw.map((m) => (flagOverrides[m.id] ? { ...m, ...flagOverrides[m.id] } : m));
    if (view === "unread") return merged.filter((m) => !m.isRead);
    if (view === "starred") return merged.filter((m) => m.starred);
    return merged;
  }, [data, canUseLocalFallback, cachedSnapshot, flagOverrides, view]);

  const tabCounts = useMemo(() => countInboxTabs(baseItems), [baseItems]);
  // Tabs split the inbox itself; a search, a category or a label filter shows everything it found.
  // `?tab=all` is the unsplit inbox: every message, for links and checks that count them all.
  const tabsApply = route.get("tab") !== "all" && view === "all" && !search && category === null && labelId === null;
  const screenerMode = tabsApply && tab === "screener";
  // First-time senders plus the Alias Firewall's lanes (each alias a stranger wrote to).
  const screenerSenders = (screenerData?.totalSenders ?? 0) + (screenerData?.leaks?.length ?? 0);
  // The tab is there while the Screener is on, or while anyone is still waiting in it.
  const showScreenerTab = Boolean(screenerData && (screenerData.enabled || screenerSenders > 0)) || tab === "screener";
  const items = useMemo(
    () => (tabsApply ? baseItems.filter((m) => matchesInboxTab(m, tab)) : baseItems),
    [baseItems, tabsApply, tab],
  );
  // On a wide screen the reader beside the list is never an empty placeholder: with nothing
  // chosen it shows the first row — without marking it read (see `markReadOnOpen`) — until
  // Escape closes it for this list.
  const listKey = useMemo(() => {
    const sp = new URLSearchParams(route.toString());
    sp.delete("open");
    return sp.toString();
  }, [route]);
  const autoOpenId =
    wide && !screenerMode && !routeOpenId && closedListKey !== listKey && items.length > 0 ? items[0]!.id : null;
  const openId = wide ? (routeOpenId ?? autoOpenId) : null;
  const openIsAuto = Boolean(openId) && openId === autoOpenId;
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
      if (id === null) setClosedListKey(listKey);
      navigate(buildOpenPath(id));
    },
    [buildOpenPath, listKey],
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
    void localMailCache.cacheMessages(data.items).catch(() => undefined);
    const ids = new Set(data.items.map((m) => m.id));
    const wasArmed = armed.current;
    const previous = known.current;
    armed.current = false;
    known.current = ids;
    syncCounters();
    if (!wasArmed || !previous) return;
    const arrived = [...ids].filter((id) => !previous.has(id));
    if (arrived.length === 0) return;
    setFresh(new Set(arrived));
    const timer = setTimeout(() => setFresh(new Set()), 1700);
    return () => clearTimeout(timer);
  }, [data, syncCounters]);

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

  const applyBulkLabel = useCallback(
    async (targetLabelId: string) => {
      if (selection.count === 0 || busy) return;
      setBusy(true);
      setBulkError(null);
      try {
        await api.bulkModifyLabel([...selection.ids], targetLabelId, "add");
        selection.clear();
        reload();
        reloadLabels();
        syncCounters();
      } catch (e) {
        setBulkError(e instanceof Error ? e.message : t("bulk.failed"));
      } finally {
        setBusy(false);
      }
    },
    [selection, busy, reload, reloadLabels, syncCounters],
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
      setBulkError(null);
      let prevOverride: { isRead?: boolean; starred?: boolean } | undefined;
      setFlagOverrides((prev) => {
        prevOverride = prev[id];
        return { ...prev, [id]: { ...prev[id], isRead } };
      });
      try {
        await api.setMessageRead(id, isRead);
        syncCounters();
        const idx = items.findIndex((m) => m.id === id);
        if (advance && isRead && items.length > 1) step(idx, 1);
      } catch (e) {
        setFlagOverrides((prev) => {
          const next = { ...prev };
          if (prevOverride) next[id] = prevOverride;
          else delete next[id];
          return next;
        });
        setBulkError(e instanceof Error ? e.message : t("common.updateFail"));
      }
    },
    [items, syncCounters, step],
  );

  const handleMarkedRead = useCallback(
    (msgId: string) => {
      setFlagOverrides((prev) => ({ ...prev, [msgId]: { ...prev[msgId], isRead: true } }));
      syncCounters();
    },
    [syncCounters],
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
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (document.querySelector(".palette, .modal")) return;
      const el = document.activeElement;
      const inCompose = el instanceof HTMLElement && Boolean(el.closest(".compose-win"));
      if (e.key === "Escape" && selection.count > 0 && !inCompose) {
        e.preventDefault();
        selection.clear();
        return;
      }
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable) ||
        inCompose
      )
        return;
      if (e.key === "Escape" && openId) {
        e.preventDefault();
        openMessage(null);
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "c") {
        e.preventDefault();
        launchCompose();
        return;
      }
      if (items.length === 0) return;
      const idx = items.findIndex((m) => m.id === openId);
      if (key === "j" || key === "k") {
        e.preventDefault();
        step(idx, key === "j" ? 1 : -1);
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
      if (key === "u" && openId) {
        e.preventDefault();
        const current = items.find((m) => m.id === openId);
        if (current) void markRead(openId, !current.isRead, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, openId, step, openMessage, markRead, selection, toggleStar, launchCompose]);

  useEffect(() => {
    if (!openId) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(openId)
        : openId.replace(/["\\]/g, "\\$&");
    document.querySelector(`[data-msg-id="${escaped}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openId]);

  const total = data?.total ?? 0;
  const hasPrev = cursorMode ? pages.length > 1 : offset > 0;
  const hasNext = cursorMode ? !!data?.nextCursor : data ? offset + PAGE < total : false;

  const stepNewer = () => {
    if (cursorMode) setPages(pages.slice(0, -1));
    else setOffset(Math.max(0, offset - PAGE));
  };
  const stepOlder = () => {
    if (!cursorMode) setOffset(offset + PAGE);
    else if (data?.nextCursor) setPages([...pages, { cursor: data.nextCursor, shown: page.shown + (data?.items.length ?? items.length) }]);
  };

  const scope = aliasId || domainId || search || view !== "all" || category !== null || labelId !== null;
  const scoped = !!(aliasId || domainId);
  const activeLabel = (labelsData?.items ?? []).find((l) => l.id === labelId) ?? null;

  const labelsControl = (
    <div className="label-popover-wrap" ref={labelPopoverRef}>
      <button
        ref={labelTriggerRef}
        type="button"
        className={`small label-trigger${activeLabel ? " is-active is-tinted" : ""}`}
        aria-expanded={labelsOpen}
        aria-haspopup="dialog"
        style={activeLabel ? labelChipStyle(activeLabel.color) : undefined}
        onClick={() => {
          setLabelsOpen((o) => {
            if (o) {
              setAddingLabel(false);
              setEditingLabelId(null);
            }
            return !o;
          });
        }}
      >
        {activeLabel ? (
          <span className="label-dot" aria-hidden="true" style={cssVars({ "--label": activeLabel.color })} />
        ) : (
          <IconTag size={14} />
        )}
        <span className="label-trigger-text">{activeLabel ? activeLabel.name : t("inbox.labelsBtn")}</span>
        {activeLabel ? <IconChevronDown size={13} /> : null}
      </button>

      {labelsOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={labelPopPanelRef}
              className={`label-pop${labelPopStyle ? "" : " is-measuring"}`}
              role="dialog"
              aria-label={t("labels.title")}
              style={labelPopStyle ?? undefined}
            >
              <button
                type="button"
                className={`label-pop-item${labelId === null ? " active" : ""}`}
                onClick={() => {
                  selectLabel(null);
                  setLabelsOpen(false);
                  setEditingLabelId(null);
                }}
              >
                <span>{t("labels.all")}</span>
              </button>

              {(labelsData?.items ?? []).map((lbl) =>
                editingLabelId === lbl.id ? (
                  <div key={lbl.id} className="stack g-6 pt-4 pb-4 pl-2 pr-2">
                    <input
                      type="text"
                      className="label-inline-input"
                      value={editLabelName}
                      onChange={(e) => setEditLabelName(e.target.value)}
                      placeholder={t("labels.namePlaceholder")}
                      maxLength={48}
                    />
                    <div className="row g-4">
                      {LABEL_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          aria-label={c}
                          className={`color-swatch${editLabelColor === c ? " active" : ""}`}
                          style={cssVars({ "--label": c })}
                          onClick={() => setEditLabelColor(c)}
                        />
                      ))}
                    </div>
                    <div className="row g-6 justify-end">
                      <button
                        type="button"
                        className="ghost small"
                        disabled={labelBusy}
                        onClick={() => setEditingLabelId(null)}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="small primary"
                        disabled={labelBusy || !editLabelName.trim()}
                        onClick={() => {
                          const name = editLabelName.trim();
                          if (!name || labelBusy) return;
                          setLabelBusy(true);
                          setBulkError(null);
                          void api
                            .updateLabel(lbl.id, { name, color: editLabelColor })
                            .then(() => {
                              setEditingLabelId(null);
                              reloadLabels();
                              reload();
                            })
                            .catch((err: unknown) =>
                              setBulkError(err instanceof Error ? err.message : t("common.saveFail")),
                            )
                            .finally(() => setLabelBusy(false));
                        }}
                      >
                        {t("common.save")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div key={lbl.id} className="row g-2">
                    <button
                      type="button"
                      className={`label-pop-item${labelId === lbl.id ? " active is-tinted" : ""}`}
                      style={labelChipStyle(lbl.color)}
                      onClick={() => {
                        selectLabel(labelId === lbl.id ? null : lbl.id);
                        setLabelsOpen(false);
                        setEditingLabelId(null);
                      }}
                    >
                      <span className="label-dot" aria-hidden="true" style={cssVars({ "--label": lbl.color })} />
                      <span className="label-pop-name">{lbl.name}</span>
                      {(lbl.messageCount ?? 0) > 0 ? (
                        <span className="faint t-2xs ml-auto">
                          {lbl.messageCount}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="ghost small pt-0 pb-0 pl-6 pr-6 minh-30 shrink-0"
                      aria-label={`${t("labels.manage")}: ${lbl.name}`}
                      title={lbl.name}
                      disabled={labelBusy}
                      onClick={() => {
                        setAddingLabel(false);
                        setEditingLabelId(lbl.id);
                        setEditLabelName(lbl.name);
                        setEditLabelColor(lbl.color);
                      }}
                    >
                      <IconCompose size={13} />
                    </button>
                    <button
                      type="button"
                      className="ghost small pt-0 pb-0 pl-6 pr-6 minh-30 shrink-0"
                      aria-label={`${t("common.delete")}: ${lbl.name}`}
                      title={t("common.delete")}
                      disabled={labelBusy}
                      onClick={() => {
                        setLabelsOpen(false);
                        setAddingLabel(false);
                        setEditingLabelId(null);
                        setDeletingLabel({ id: lbl.id, name: lbl.name });
                      }}
                    >
                      <IconTrash size={13} />
                    </button>
                  </div>
                ),
              )}

              <div className="label-pop-foot">
                {addingLabel ? (
                  <div className="stack g-6">
                    <input
                      type="text"
                      className="label-inline-input"
                      value={newLabelName}
                      onChange={(e) => setNewLabelName(e.target.value)}
                      placeholder={t("labels.namePlaceholder")}
                      maxLength={48}
                    />
                    <div className="row spread g-6">
                      <div className="row g-4">
                        {LABEL_COLORS.map((c) => (
                          <button
                            key={c}
                            type="button"
                            aria-label={c}
                            className={`color-swatch${newLabelColor === c ? " active" : ""}`}
                            style={cssVars({ "--label": c })}
                            onClick={() => setNewLabelColor(c)}
                          />
                        ))}
                      </div>
                      <button
                        type="button"
                        className="small primary"
                        disabled={labelBusy || !newLabelName.trim()}
                        onClick={() => {
                          const name = newLabelName.trim();
                          if (!name || labelBusy) return;
                          setLabelBusy(true);
                          setBulkError(null);
                          void api
                            .createLabel({ name, color: newLabelColor })
                            .then(() => {
                              setNewLabelName("");
                              setAddingLabel(false);
                              reloadLabels();
                            })
                            .catch((err: unknown) =>
                              setBulkError(err instanceof Error ? err.message : t("common.saveFail")),
                            )
                            .finally(() => setLabelBusy(false));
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
                    onClick={() => {
                      setEditingLabelId(null);
                      setAddingLabel(true);
                    }}
                  >
                    {t("labels.new")}
                  </button>
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );

  const otherCount = tabCounts.other.total;

  const selectTab = (next: InboxTab) => {
    updateInboxParams((sp) => {
      sp.delete("open");
      if (next === "important") sp.delete("tab");
      else sp.set("tab", next);
    });
  };

  const screenerChanged = () => {
    reloadScreener();
    reload();
    syncCounters();
  };

  const list = screenerMode ? (
    <ScreenerView
      data={screenerData}
      loading={screenerLoading}
      error={screenerError}
      wide={wide}
      openId={openId}
      onOpen={(id) => openMessage(id)}
      onChanged={screenerChanged}
      onRetry={reloadScreener}
    />
  ) : (
    <>
      {loading && !data && !canUseLocalFallback && <SkeletonList rows={6} />}

      {(data || canUseLocalFallback) && items.length === 0 && (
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
                  setSearch("");
                  setCategory(null);
                  setLabelId(null);
                  navigate("/inbox");
                }}
              >
                {t("inbox.clearFilters")}
              </button>
            ) : (
              <button type="button" className="primary" onClick={() => navigate("/settings/addresses?new=1")}>
                {t("dash.newAlias")}
              </button>
            )
          }
        />
      )}

      {(data || canUseLocalFallback) && items.length > 0 && (
        <>
          <div>
            {selection.count > 0 ? (
              <BulkBar
                count={selection.count}
                allSelected={selection.allSelected}
                someSelected={selection.count > 0}
                busy={busy}
                view={view}
                labels={labelsData?.items}
                onApplyLabel={(targetLabelId) => void applyBulkLabel(targetLabelId)}
                onToggleAll={selection.toggleAll}
                onAction={(action) => void runBulk(action)}
                onDelete={() => setConfirmDelete(true)}
              />
            ) : null}
            <ul className={`msg-list${density === "compact" ? " compact" : ""}`}>
              {items.map((m) => (
                <Fragment key={m.id}>
                  <MsgItem
                    key={m.id}
                    m={m}
                    swipe={!wide}
                    onSwipeArchive={() => {
                      setBulkError(null);
                      void api
                        .bulkMessages([m.id], BulkMessageAction.Archive)
                        .then(() => {
                          reload();
                          syncCounters();
                        })
                        .catch((e: unknown) => {
                          setBulkError(e instanceof Error ? e.message : t("bulk.failed"));
                        });
                    }}
                    onSwipeRead={() => {
                      setBulkError(null);
                      const nextRead = !m.isRead;
                      let prevOverride: { isRead?: boolean; starred?: boolean } | undefined;
                      setFlagOverrides((prev) => {
                        prevOverride = prev[m.id];
                        return { ...prev, [m.id]: { ...prev[m.id], isRead: nextRead } };
                      });
                      void api
                        .bulkMessages([m.id], nextRead ? BulkMessageAction.Read : BulkMessageAction.Unread)
                        .then(() => {
                          reload();
                          syncCounters();
                        })
                        .catch((e: unknown) => {
                          setFlagOverrides((prev) => {
                            const next = { ...prev };
                            if (prevOverride) next[m.id] = prevOverride;
                            else delete next[m.id];
                            return next;
                          });
                          setBulkError(e instanceof Error ? e.message : t("bulk.failed"));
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
            {tabsApply && tab === "important" && !hasNext && !hasPrev ? (
              <div className="list-end">
                <IconCheck size={14} />
                <span>{t("inbox.doneImportant")}</span>
                <span className="list-head-spacer" />
                {otherCount > 0 ? (
                  <button type="button" className="list-end-link" onClick={() => selectTab("other")}>
                    {t("inbox.moreInOther", { n: otherCount })}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {/*
            The tabs split the page the server sent (newest PAGE messages), so the server's total
            (every message in the inbox) says nothing about a tab. A tab shows its own count and
            only the steps that lead somewhere: no "1–50 / 2070" under five important messages.
          */}
          {tabsApply ? (
            hasPrev || hasNext ? (
              <div className="pager pager--tab" data-testid="pager">
                <span className="faint t-sm">{t("inbox.tabCount", { n: items.length })}</span>
                <div className="row">
                  {hasPrev ? (
                    <button type="button" className="small ghost" onClick={stepNewer}>
                      {t("inbox.newerPage")}
                    </button>
                  ) : null}
                  {hasNext ? (
                    <button type="button" className="small ghost" onClick={stepOlder}>
                      {t("inbox.olderPage")}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null
          ) : hasPrev || hasNext ? (
            <div className="pager" data-testid="pager">
              <span className="faint t-sm">
                {t("inbox.showing", {
                  from: cursorMode ? page.shown + 1 : offset + 1,
                  to: cursorMode ? page.shown + items.length : Math.min(offset + PAGE, total),
                  total,
                })}
              </span>
              <div className="row">
                <button type="button" className="small" disabled={!hasPrev} onClick={stepNewer}>
                  {t("inbox.newer")}
                </button>
                <button type="button" className="small" disabled={!hasNext} onClick={stepOlder}>
                  {t("inbox.older")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </>
  );

  const isArchiveFamily = view === "archived" || view === "spam" || view === "trash";
  const listTitle = t(view === "all" ? "nav.inbox" : isArchiveFamily ? "shell.archive" : VIEW_LABEL[view]);

  const submitSearch = (value: string) => {
    const next = new URLSearchParams();
    for (const key of ["view", "tab", "domain", "alias", "cat", "label"]) {
      const val = route.get(key);
      if (val) next.set(key, val);
    }
    if (value.trim()) next.set("q", value.trim());
    const qs = next.toString();
    navigate(qs ? `/inbox?${qs}` : "/inbox");
  };

  const activeCategory = category ? JEV_CATEGORIES.find((c) => c.key === category) : null;
  const filterChips = (
    <>
      {activeCategory ? (
        <button
          type="button"
          className="list-chip"
          aria-label={`${t("inbox.clearFilter")}: ${t(activeCategory.label)}`}
          onClick={() => selectCategory(null)}
        >
          {t("inbox.filterChip", { name: t(activeCategory.label) })} <span aria-hidden="true">✕</span>
        </button>
      ) : null}
    </>
  );

  const tabRow = isArchiveFamily ? (
    <div className="list-tabs" role="tablist" aria-label={t("shell.archiveGroup")}>
      {(["archived", "spam", "trash"] as const).map((v) => (
        <button
          key={v}
          type="button"
          role="tab"
          aria-selected={view === v}
          className={`list-tab${view === v ? " is-active" : ""}`}
          onClick={() => selectView(v)}
        >
          <span>{t(v === "archived" ? "shell.archive" : VIEW_LABEL[v])}</span>
          {v === "trash" && (counters?.trash?.total ?? 0) > 0 ? (
            <span className="list-tab-count">{counters?.trash?.total}</span>
          ) : v === "spam" && (counters?.spam?.total ?? 0) > 0 ? (
            <span className="list-tab-count">{counters?.spam?.total}</span>
          ) : null}
        </button>
      ))}
    </div>
  ) : view === "all" && !search ? (
    <div className="list-tabs" role="tablist" aria-label={t("tabs.label")}>
      {INBOX_TABS.filter((key) => key !== "screener" || showScreenerTab).map((key) => {
        const active = tabsApply && tab === key;
        const n = key === "screener" ? screenerSenders : tabCounts[key].unread;
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            className={`list-tab${active ? " is-active" : ""}`}
            onClick={() => {
              if (category !== null) selectCategory(null);
              if (labelId !== null) selectLabel(null);
              selectTab(key);
            }}
          >
            <span>{t(`tabs.${key}`)}</span>
            {n > 0 ? <span className="list-tab-count">{n}</span> : null}
          </button>
        );
      })}
    </div>
  ) : null;

  const streamHeader = (
    <>
      <InboxToolbar
        title={listTitle}
        search={searchDraft}
        onSearchChange={setSearchDraft}
        onSearchSubmit={() => submitSearch(searchDraft)}
        onSearchClear={() => {
          setSearchDraft("");
          submitSearch("");
        }}
        switcher={
          <MailboxSwitcherBar
            mode="owner"
            mailboxes={mailboxes}
            totalUnread={globalCounters?.inbox?.unread ?? counters?.inbox?.unread ?? 0}
            currentDomainKey={domainId}
            currentAliasKey={aliasId}
            currentSearch={route.toString()}
            addDomainHref="/settings/domains"
            manageDomainsHref="/settings/domains"
            workspaces={session?.workspaces}
            activeWorkspaceId={session?.workspace?.id}
            onSwitchWorkspace={onSwitchWorkspace}
            onNavigate={(href) => navigate(href)}
          />
        }
        view={view}
        total={total}
        unreadCount={counters?.inbox?.unread ?? 0}
        threaded={grouped}
        hasActiveFilters={Boolean(search || category !== null || labelId !== null)}
        onToggleUnread={() => selectView(view === "unread" ? "all" : "unread")}
        onToggleThreaded={() => {
          const next = !grouped;
          setGrouped(next);
          localStorage.setItem("mailvault-threaded", next ? "1" : "0");
        }}
        onClearFilters={() => {
          setSearch("");
          setSearchDraft("");
          setCategory(null);
          setLabelId(null);
          const sp = new URLSearchParams();
          if (domainId) sp.set("domain", domainId);
          if (aliasId) sp.set("alias", aliasId);
          const qs = sp.toString();
          navigate(qs ? `/inbox?${qs}` : "/inbox");
        }}
        onMarkAllRead={() => {
          setBulkError(null);
          void api
            .markAllRead({
              filter: "unread",
              domainId,
              aliasId,
              q: search.trim() || undefined,
            })
            .then(() => {
              reload();
              syncCounters();
            })
            .catch((e: unknown) => {
              setBulkError(e instanceof Error ? e.message : t("common.updateFail"));
            });
        }}
        labelsMenu={labelsControl}
        chips={filterChips}
        tabs={tabRow}
        mobileLabelsContent={
          (labelsData?.items?.length ?? 0) > 0 ? (
            <div className="stack g-6">
              <div className="mbx-switch-heading">{t("labels.manage")}</div>
              <div className="row wrap g-6">
                <button
                  type="button"
                  className={`small${labelId === null ? " primary" : " ghost"}`}
                  onClick={() => selectLabel(null)}
                >
                  {t("labels.all")}
                </button>
                {(labelsData?.items ?? []).map((lbl) => {
                  const isSel = labelId === lbl.id;
                  return (
                    <button
                      key={lbl.id}
                      type="button"
                      className={`small${isSel ? " is-tinted" : " ghost"}`}
                      style={labelChipStyle(lbl.color)}
                      onClick={() => selectLabel(isSel ? null : lbl.id)}
                    >
                      <span className="label-dot" aria-hidden="true" style={cssVars({ "--label": lbl.color })} />
                      <span>{lbl.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null
        }
      />

      {view === "trash" ? (
        <div className="banner row spread wrap mt-8 mb-0 ml-10 mr-10 g-8">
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

      {view === "all" && !search ? <BriefingCard variant="strip" forceOpen={route.get("briefing") === "1"} /> : null}
      <ScheduledStrip refreshKey={scheduledNonce} onError={setBulkError} />
    </>
  );

  const openIndex = openId ? items.findIndex((m) => m.id === openId) : -1;
  const advanceFrom = (id: string) => {
    const idx = items.findIndex((m) => m.id === id);
    const next = idx >= 0 ? (items[idx + 1] ?? items[idx - 1]) : undefined;
    if (next) navigate(buildOpenPath(next.id));
    else navigate(buildOpenPath(null));
  };

  return (
    <div className="inbox-workspace">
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
              syncCounters();
              if (wide) openMessage(outcome.id);
            }}
          />
        </Suspense>
      )}

      {error && <ErrorBanner message={error} />}
      {bulkError && <ErrorBanner message={bulkError} />}

      {undoTrashIds && undoTrashIds.length > 0 ? (
        <div className="banner ok row spread wrap mt-8 mb-0 ml-12 mr-12 g-8">
          <span>{t("trash.movedToast", { n: undoTrashIds.length })}</span>
          <div className="row g-6">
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
                    syncCounters();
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
        <div className="banner ok row spread mt-8 mb-0 ml-12 mr-12">
          <span>{undoToastNotice}</span>
          <button type="button" className="ghost small" onClick={() => setUndoToastNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}

      {wide ? (
        <div className={`inbox-split${openId ? " has-open" : ""}`} ref={splitRef}>
          <div className="inbox-pane-list">
            {streamHeader}
            <div className="inbox-scroll">{list}</div>
          </div>
          {openId ? (
            <div className="inbox-pane-reader" key={openId}>
              <Suspense fallback={<Loading />}>
                <MessageDetail
                  id={openId}
                  pane
                  markReadOnOpen={!openIsAuto}
                  position={openIndex >= 0 ? { index: openIndex + 1, total: Math.max(total, items.length) } : null}
                  onPrev={openIndex > 0 ? () => openMessage(items[openIndex - 1]!.id) : undefined}
                  onNext={
                    openIndex >= 0 && openIndex < items.length - 1
                      ? () => openMessage(items[openIndex + 1]!.id)
                      : undefined
                  }
                  onClose={() => openMessage(null)}
                  onDone={advanceFrom}
                  onOpenMessage={openMessage}
                  onRead={(id) => void markRead(id, true, true)}
                  onMarkedRead={handleMarkedRead}
                  onDeleted={() => {
                    reload();
                    syncCounters();
                    if (screenerMode) reloadScreener();
                  }}
                  onTrashed={(trashedId) => {
                    setUndoTrashIds([trashedId]);
                    setUndoToastNotice(null);
                    reload();
                    syncCounters();
                    if (screenerMode) reloadScreener();
                  }}
                />
              </Suspense>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          {streamHeader}
          {list}
        </>
      )}

      {deletingLabel ? (
        <ConfirmDialog
          title={`${t("common.delete")}: ${deletingLabel.name}`}
          confirmLabel={t("common.delete")}
          description={deletingLabel.name}
          onConfirm={() => {
            if (labelBusy) return;
            const target = deletingLabel;
            setLabelBusy(true);
            setBulkError(null);
            void api
              .deleteLabel(target.id)
              .then(() => {
                setDeletingLabel(null);
                if (labelId === target.id) selectLabel(null);
                reloadLabels();
                reload();
              })
              .catch((e: unknown) => {
                setDeletingLabel(null);
                setBulkError(e instanceof Error ? e.message : t("common.deleteFail"));
              })
              .finally(() => setLabelBusy(false));
          }}
          onClose={() => setDeletingLabel(null)}
        />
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
                syncCounters();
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

function ScheduledStrip({
  refreshKey = 0,
  onError,
}: {
  refreshKey?: number;
  onError?: (msg: string | null) => void;
}) {
  const { data, reload } = useAsync(() => api.scheduledList(), [refreshKey]);

  useEffect(() => {
    const onChanged = () => reload();
    window.addEventListener("mailvault:scheduled-changed", onChanged);
    return () => window.removeEventListener("mailvault:scheduled-changed", onChanged);
  }, [reload]);

  if (!data || data.items.length === 0) return null;
  return (
    <div className="banner mt-10">
      {t("inbox.scheduledStrip", { n: data.items.length })}
      <span className="row wrap g-8 ml-8">
        {data.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="ghost small"
            onClick={() => {
              onError?.(null);
              void api
                .cancelScheduled(item.id)
                .then(reload)
                .catch((e: unknown) => {
                  onError?.(e instanceof Error ? e.message : t("common.updateFail"));
                });
            }}
          >
            {t("inbox.scheduledCancel", { subject: item.subject || item.to || "" })}
          </button>
        ))}
      </span>
    </div>
  );
}
