import { withStepUp } from "../lib/passkeys";
import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { useComposeDock, useSharedOutbox } from "../lib/composeDock";
import { clearDraft, listDrafts, type LocalDraftEntry } from "../lib/drafts";
import { localMailCache } from "../lib/localCache";
import { navigate, useRoute } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import type { Outbox } from "../lib/useOutbox";
import { useSelection } from "../lib/useSelection";
import { VIEWS, VIEW_LABEL, queryFor, type View } from "../lib/mailviews";
import { useMediaQuery } from "../lib/useMediaQuery";
import { MQ_BELOW_DESKTOP, MQ_SPLIT_PANE } from "../lib/breakpoints";
import { NEW_MAIL_EVENT } from "../lib/live";
import { t, lang } from "../lib/i18n";
import { ConfirmDialog, EmptyState, ErrorBanner, Loading, SkeletonList } from "../components/ui";
import { IconBell, IconChevronDown, IconCompose, IconCreditCard, IconInbox, IconSearch, IconSparkles, IconTag, IconTrash, IconUsers } from "../components/Icons";
import { MsgItem } from "../components/MessageRow";
import { BulkBar } from "../components/mail/BulkBar";
import { InboxToolbar } from "../components/mail/InboxToolbar";
import { MailboxSwitcherBar } from "../components/mail/MailboxSwitcherBar";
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

function senderAddress(message: MessageSummary): string {
  const from = message.headerFrom?.trim() ?? "";
  const address = from.match(/<([^<>]+)>/)?.[1]?.trim() ?? from;
  return (address.includes("@") ? address : message.envelopeFrom).toLowerCase();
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

export function Inbox({
  aliasId,
  domainId,
  globalCounters,
  mailboxes = [],
  session,
  onSwitchWorkspace,
}: {
  aliasId?: string;
  domainId?: string;
  globalCounters?: MessageCounters | null;
  mailboxes?: NormalizedMailboxItem[];
  session?: SaasSessionView | null;
  onSwitchWorkspace?: (workspaceId: string) => Promise<void>;
}) {
  const { query: route } = useRoute();
  const routeView = parseViewParam(route.get("view"));
  const routeQuery = route.get("q") ?? "";
  const routeCategory = routeView === "all" ? parseCategoryParam(route.get("cat")) : null;
  const routeLabel = route.get("label") || null;

  const [search, setSearch] = useState(routeQuery);
  const [view, setView] = useState<View>(routeView);
  const [category, setCategory] = useState<InboxCategoryTab | null>(routeCategory);
  const [priorityFilter, setPriorityFilter] = useState<"all" | "reply" | "vip">("all");
  const [searchFacet, setSearchFacet] = useState<"all" | "from" | "date" | "attachments">("all");
  const [searchFrom, setSearchFrom] = useState("");
  const [searchAge, setSearchAge] = useState<"any" | "7" | "30" | "365">("30");
  const [draftEntries, setDraftEntries] = useState<LocalDraftEntry[]>([]);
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
  const [scheduledNonce, setScheduledNonce] = useState(0);
  const [grouped, setGrouped] = useState(() => localStorage.getItem("mailvault-threaded") !== "0");
  const [busy, setBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const labelPopoverRef = useRef<HTMLDivElement | null>(null);
  const labelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const labelPopPanelRef = useRef<HTMLDivElement | null>(null);

  const wide = useMediaQuery(MQ_SPLIT_PANE);
  const belowDesktop = useMediaQuery(MQ_BELOW_DESKTOP);
  const isPhone = useMediaQuery("(max-width: 639px)");
  const requestedScreen = route.get("screen");
  const mobileScreen =
    isPhone && ["priority", "drafts", "categories", "search"].includes(requestedScreen ?? "")
      ? (requestedScreen as "priority" | "drafts" | "categories" | "search")
      : null;
  const priorityMode = mobileScreen === "priority";
  const searchMode = mobileScreen === "search";
  const dedicatedMobileScreen = mobileScreen !== null;
  const openId = wide ? route.get("open") : null;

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
  }, [routeQuery]);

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
        sp.delete("screen");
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
        sp.delete("screen");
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

  const skipMessageFetch =
    mobileScreen === "drafts" ||
    mobileScreen === "categories" ||
    (searchMode && !search.trim() && searchFacet === "all");
  const { data, error, loading, reload } = useAsync(
    () =>
      skipMessageFetch
        ? Promise.resolve({ items: [] as MessageSummary[], limit: PAGE, offset: 0, total: 0, nextCursor: null })
        : api.listMessages(query),
    [query, skipMessageFetch],
    { live: !skipMessageFetch },
  );
  const { data: vipContacts } = useAsync(
    () => (priorityMode ? api.listContacts(undefined, true) : Promise.resolve({ items: [] })),
    [priorityMode],
  );
  const vipAddresses = useMemo(
    () => new Set((vipContacts?.items ?? []).map((contact) => contact.address.toLowerCase())),
    [vipContacts],
  );
  const isScoped = Boolean(domainId || aliasId);
  const { data: scopedCounters, reload: reloadScopedCounters } = useAsync(
    () => (isScoped || globalCounters === undefined ? api.messageCounters(domainId, aliasId) : Promise.resolve(null)),
    [isScoped, domainId, aliasId, globalCounters === undefined],
  );
  const counters = isScoped || globalCounters === undefined ? scopedCounters : globalCounters;
  const { data: labelsData, reload: reloadLabels } = useAsync(() => api.listLabels(), []);
  const syncCounters = useCallback(() => {
    if (isScoped || globalCounters === undefined) reloadScopedCounters();
    window.dispatchEvent(new Event("mailvault:counters-changed"));
  }, [globalCounters, isScoped, reloadScopedCounters]);

  const outbox = useSharedOutbox() ?? EMPTY_OUTBOX;

  useEffect(() => {
    if (mobileScreen === "drafts") setDraftEntries(listDrafts());
  }, [mobileScreen]);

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
      setLabelPopStyle({
        position: "fixed",
        top,
        left,
        right: "auto",
        bottom: "auto",
        zIndex: 1200,
        maxHeight,
        overflowY: "auto",
      });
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
  }, [view, search, aliasId, domainId, category, labelId, mobileScreen, priorityFilter]);

  const [flagOverrides, setFlagOverrides] = useState<Record<string, { isRead?: boolean; starred?: boolean }>>({});
  const baseItems = useMemo(() => {
    const raw = data?.items ?? [];
    const merged =
      Object.keys(flagOverrides).length === 0 ? raw : raw.map((m) => (flagOverrides[m.id] ? { ...m, ...flagOverrides[m.id] } : m));
    if (view === "unread") return merged.filter((m) => !m.isRead);
    if (view === "starred") return merged.filter((m) => m.starred);
    return merged;
  }, [data, flagOverrides, view]);
  const items = useMemo(() => {
    if (priorityMode) {
      return baseItems.filter((message) => {
        const isVip = vipAddresses.has(senderAddress(message));
        const needsReply = message.aiNeedsReply === true;
        const urgent = (message.aiUrgency ?? 0) >= 2;
        if (priorityFilter === "reply") return needsReply;
        if (priorityFilter === "vip") return isVip;
        return needsReply || urgent || isVip;
      });
    }
    if (!searchMode || searchFacet === "all") return baseItems;
    if (searchFacet === "from") {
      const term = searchFrom.trim().toLowerCase();
      if (!term) return baseItems;
      return baseItems.filter(
        (message) =>
          senderAddress(message).includes(term) ||
          (message.headerFrom ?? "").toLowerCase().includes(term),
      );
    }
    if (searchFacet === "attachments") return baseItems.filter((message) => message.attachmentCount > 0);
    if (searchAge === "any") return baseItems;
    const threshold = Date.now() - Number(searchAge) * 86_400_000;
    return baseItems.filter((message) => {
      const receivedAt = new Date(message.receivedAt).getTime();
      return Number.isFinite(receivedAt) && receivedAt >= threshold;
    });
  }, [baseItems, priorityFilter, priorityMode, searchAge, searchFacet, searchFrom, searchMode, vipAddresses]);
  const hasLocalSearchFilter =
    searchMode &&
    ((searchFacet === "from" && Boolean(searchFrom.trim())) ||
      (searchFacet === "date" && searchAge !== "any") ||
      searchFacet === "attachments");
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
      if ((key === "e" || key === "u") && openId) {
        e.preventDefault();
        const current = items.find((m) => m.id === openId);
        if (current) void markRead(openId, key === "e" ? true : !current.isRead, key === "e");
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

  const total = priorityMode || hasLocalSearchFilter ? items.length : data?.total ?? 0;
  const hasPrev = !priorityMode && !hasLocalSearchFilter && (cursorMode ? pages.length > 1 : offset > 0);
  const hasNext = !priorityMode && !hasLocalSearchFilter && (cursorMode ? !!data?.nextCursor : data ? offset + PAGE < total : false);

  const scope = aliasId || domainId || search || searchMode || priorityMode || view !== "all" || category !== null || labelId !== null;
  const scoped = !!(aliasId || domainId);
  const activeLabel = (labelsData?.items ?? []).find((l) => l.id === labelId) ?? null;

  const labelsControl = (
    <div className="label-popover-wrap" ref={labelPopoverRef}>
      <button
        ref={labelTriggerRef}
        type="button"
        className={`small label-trigger${activeLabel ? " is-active" : ""}`}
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
          <span className="label-dot" aria-hidden="true" style={{ background: activeLabel.color }} />
        ) : (
          <IconTag size={14} />
        )}
        <span>{activeLabel ? activeLabel.name : t("inbox.labelsBtn")}</span>
        <IconChevronDown size={13} />
      </button>

      {labelsOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={labelPopPanelRef}
              className="label-pop"
              role="dialog"
              aria-label={t("labels.title")}
              style={{
                ...(labelPopStyle ?? {
                  position: "fixed",
                  top: 0,
                  left: 0,
                  right: "auto",
                  bottom: "auto",
                  zIndex: 1200,
                }),
                visibility: labelPopStyle ? "visible" : "hidden",
              }}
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
                  <div key={lbl.id} className="stack" style={{ gap: 6, padding: "4px 2px" }}>
                    <input
                      type="text"
                      className="label-inline-input"
                      value={editLabelName}
                      onChange={(e) => setEditLabelName(e.target.value)}
                      placeholder={t("labels.namePlaceholder")}
                      maxLength={48}
                    />
                    <div className="row" style={{ gap: 4 }}>
                      {LABEL_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          aria-label={c}
                          className={`color-swatch${editLabelColor === c ? " active" : ""}`}
                          style={{ background: c }}
                          onClick={() => setEditLabelColor(c)}
                        />
                      ))}
                    </div>
                    <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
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
                  <div key={lbl.id} className="row" style={{ gap: 2 }}>
                    <button
                      type="button"
                      className={`label-pop-item${labelId === lbl.id ? " active" : ""}`}
                      style={{
                        width: "auto",
                        flex: 1,
                        minWidth: 0,
                        ...(labelId === lbl.id ? labelChipStyle(lbl.color) : {}),
                      }}
                      onClick={() => {
                        selectLabel(labelId === lbl.id ? null : lbl.id);
                        setLabelsOpen(false);
                        setEditingLabelId(null);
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
                    <button
                      type="button"
                      className="ghost small"
                      style={{ padding: "0 6px", minHeight: 30, flexShrink: 0 }}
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
                      className="ghost small"
                      style={{ padding: "0 6px", minHeight: 30, flexShrink: 0 }}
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
                  <div className="stack" style={{ gap: 6 }}>
                    <input
                      type="text"
                      className="label-inline-input"
                      value={newLabelName}
                      onChange={(e) => setNewLabelName(e.target.value)}
                      placeholder={t("labels.namePlaceholder")}
                      maxLength={48}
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

  const list = (
    <>
      {loading && !data && <SkeletonList rows={6} />}

      {searchMode && !search.trim() && searchFacet === "all" ? (
        <p className="mobile-search-idle">{t("mailview.searchIdle")}</p>
      ) : null}

      {data && items.length === 0 && !(searchMode && !search.trim() && searchFacet === "all") && (
        <EmptyState
          art={priorityMode || scope ? "search" : "mailbox"}
          title={priorityMode ? t("mailview.priorityEmpty") : t(scope ? "inbox.noMatch" : "inbox.empty")}
          hint={priorityMode ? t("mailview.priorityScope") : t(scope ? "inbox.filterHint" : "inbox.emptyHint")}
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
              <button type="button" className="primary" onClick={() => navigate("/aliases?new=1")}>
                {t("dash.newAlias")}
              </button>
            )
          }
        />
      )}

      {data && items.length > 0 && (
        <>
          <div>
            {selection.count > 0 || !belowDesktop ? (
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
              {items.map((m, i) => (
                <Fragment key={m.id}>
                  {daySeparator(items[i - 1]?.receivedAt, m.receivedAt)}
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
    <div className="quiet-inbox-surface" style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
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
        <div className="banner ok row spread" style={{ marginBottom: 10 }}>
          <span>{undoToastNotice}</span>
          <button type="button" className="ghost small" onClick={() => setUndoToastNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}

      <section className="mobile-inbox-overview" aria-label={t("nav.mailGroup")}>
        <div className="mobile-inbox-title-row">
          <div>
            <h1>
              {mobileScreen === "priority" ? t("mailview.priority")
                : mobileScreen === "drafts" ? t("mailview.drafts")
                  : mobileScreen === "categories" ? t("mailview.categories")
                    : mobileScreen === "search" ? t("mailview.searchTitle")
                      : view === "all" ? t("nav.mailShort") : t(VIEW_LABEL[view])}
            </h1>
            {priorityMode ? <p>{t("mailview.priorityHint")}</p>
              : mobileScreen === "categories" ? <p>{t("mailview.categoriesHint")}</p>
                : mobileScreen === "drafts" ? <p>{t("mailview.draftCount", { n: draftEntries.length })}</p>
                : searchMode ? <p>{t("mailview.searchHint")}</p>
                  : view === "all" && (counters?.inbox?.unread ?? 0) > 0
                    ? <p>{t("inbox.unreadOnly")} · {counters?.inbox?.unread}</p>
                    : null}
          </div>
          {dedicatedMobileScreen ? (
            <button type="button" className="ghost small mobile-screen-back" onClick={() => navigate("/inbox")}>
              {t("msg.back")}
            </button>
          ) : null}
        </div>
        {!dedicatedMobileScreen ? (
          <div className="mobile-view-tabs" role="group" aria-label={t("inbox.filterView")}>
            {(["all", "unread", "starred"] as const).map((target) => (
              <button
                key={target}
                type="button"
                className={view === target ? "is-active" : ""}
                aria-pressed={view === target}
                onClick={() => selectView(target)}
              >
                {t(VIEW_LABEL[target])}
              </button>
            ))}
          </div>
        ) : null}
      </section>

      {searchMode ? (
        <label className="mobile-search-field">
          <IconSearch size={18} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(event) => {
              const next = event.target.value;
              setSearch(next);
              updateInboxParams((sp) => {
                sp.set("screen", "search");
                if (next.trim()) sp.set("q", next);
                else sp.delete("q");
              });
            }}
            placeholder={t("mailview.searchPlaceholder")}
            aria-label={t("common.search")}
          />
        </label>
      ) : null}

      {searchMode ? (
        <>
          <div className="mobile-search-facets" role="group" aria-label={t("mailview.searchTitle")}>
            {([
              ["all", "mailview.searchAll"],
              ["from", "mailview.searchFrom"],
              ["date", "mailview.searchDate"],
              ["attachments", "mailview.searchHasFiles"],
            ] as const).map(([target, label]) => (
              <button
                key={target}
                type="button"
                className={searchFacet === target ? "is-active" : ""}
                aria-pressed={searchFacet === target}
                onClick={() => {
                  setSearchFacet(target);
                  setOffset(0);
                  setPages([{ cursor: null, shown: 0 }]);
                }}
              >
                {t(label)}
              </button>
            ))}
          </div>
          {searchFacet === "from" ? (
            <label className="mobile-search-filter-control">
              <span>{t("mailview.searchFrom")}</span>
              <input
                type="search"
                value={searchFrom}
                placeholder={t("mailview.searchFromPlaceholder")}
                onChange={(event) => {
                  setSearchFrom(event.target.value);
                  setOffset(0);
                  setPages([{ cursor: null, shown: 0 }]);
                }}
              />
            </label>
          ) : null}
          {searchFacet === "date" ? (
            <label className="mobile-search-filter-control">
              <span>{t("mailview.searchDate")}</span>
              <select value={searchAge} onChange={(event) => setSearchAge(event.target.value as typeof searchAge)}>
                <option value="any">{t("mailview.searchDateAny")}</option>
                <option value="7">{t("mailview.searchDateWeek")}</option>
                <option value="30">{t("mailview.searchDateMonth")}</option>
                <option value="365">{t("mailview.searchDateYear")}</option>
              </select>
            </label>
          ) : null}
          <p className="mobile-search-scope">{t("mailview.searchRecentScope")}</p>
          {!(!search.trim() && searchFacet === "all") && data ? (
            <p className="mobile-search-results">{t("mailview.searchResults", { n: items.length })}</p>
          ) : null}
        </>
      ) : null}

      {priorityMode ? (
        <div className="mobile-priority-filters" role="group" aria-label={t("mailview.priority")}>
          {([
            ["all", "mailview.priorityAll"],
            ["reply", "mailview.priorityReply"],
            ["vip", "mailview.priorityVip"],
          ] as const).map(([target, label]) => (
            <button
              key={target}
              type="button"
              className={priorityFilter === target ? "is-active" : ""}
              aria-pressed={priorityFilter === target}
              onClick={() => setPriorityFilter(target)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      ) : null}

      {mobileScreen === "categories" ? (
        <div className="mobile-category-cards">
          {JEV_CATEGORIES.map((cat) => {
            const CatIcon = cat.Icon;
            const unread = counters?.categories?.[cat.key]?.unread ?? 0;
            return (
              <button key={cat.key} type="button" className="mobile-category-card" onClick={() => selectCategory(cat.key)}>
                <span className="mobile-category-icon"><CatIcon size={18} /></span>
                <span className="mobile-category-copy">
                  <strong>{t(cat.label)}</strong>
                  <small>{t("common.nMessages", { n: counters?.categories?.[cat.key]?.total ?? 0 })}</small>
                </span>
                {unread > 0 ? <span className="mobile-category-count">{unread}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {mobileScreen === "drafts" ? (
        <div className="mobile-draft-list">
          {draftEntries.length === 0 ? <p className="mobile-draft-empty">{t("mailview.noDrafts")}</p> : null}
          {draftEntries.map((entry) => {
            const saved = entry.draft.savedAt ? new Date(entry.draft.savedAt) : null;
            const savedAt = saved && !Number.isNaN(saved.getTime())
              ? saved.toLocaleString(lang() === "vi" ? "vi-VN" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
              : "";
            return (
              <article key={entry.storageKey} className="mobile-draft-card">
                <span className="mobile-draft-glyph" aria-hidden="true">
                  <IconCompose size={18} />
                </span>
                <button
                  type="button"
                  className="mobile-draft-open"
                  onClick={() => {
                    openCompose(entry.slot ? { draftSlot: entry.slot } : {});
                    navigate("/inbox");
                  }}
                >
                  <strong>{entry.draft.subject.trim() || t("mailview.noSubject")}</strong>
                  <span>{entry.draft.to.trim() || t("mailview.noRecipient")}</span>
                  <small>{entry.draft.text.trim().replace(/\s+/g, " ").slice(0, 110)}</small>
                  {savedAt ? <small>{t("mailview.savedAt", { at: savedAt })}</small> : null}
                </button>
                <button
                  type="button"
                  className="ghost small mobile-draft-delete"
                  aria-label={`${t("common.delete")}: ${entry.draft.subject || t("mailview.noSubject")}`}
                  title={t("common.delete")}
                  onClick={() => {
                    clearDraft(entry.storageKey);
                    setDraftEntries(listDrafts());
                  }}
                >
                  <IconTrash size={16} />
                </button>
              </article>
            );
          })}
        </div>
      ) : null}

      {!dedicatedMobileScreen ? <InboxToolbar
        switcher={
          <MailboxSwitcherBar
            mode="owner"
            mailboxes={mailboxes}
            totalUnread={globalCounters?.inbox?.unread ?? counters?.inbox?.unread ?? 0}
            currentDomainKey={domainId}
            currentAliasKey={aliasId}
            currentSearch={route.toString()}
            addDomainHref="/console/domains"
            manageDomainsHref="/console/domains"
            workspaces={session?.workspaces}
            activeWorkspaceId={session?.workspace?.id}
            onSwitchWorkspace={onSwitchWorkspace}
            onNavigate={(href) => navigate(href)}
          />
        }
        view={view}
        total={total}
        unreadCount={counters?.inbox?.unread ?? 0}
        loading={loading}
        threaded={grouped}
        hasActiveFilters={Boolean(search || category !== null || labelId !== null)}
        onToggleUnread={() => selectView(view === "unread" ? "all" : "unread")}
        onToggleThreaded={() => {
          const next = !grouped;
          setGrouped(next);
          localStorage.setItem("mailvault-threaded", next ? "1" : "0");
        }}
        onRefresh={() => {
          reload();
          reloadLabels();
          syncCounters();
        }}
        onClearFilters={() => {
          setSearch("");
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
        mobileLabelsContent={
          (labelsData?.items?.length ?? 0) > 0 ? (
            <div className="stack" style={{ gap: 6 }}>
              <div className="mbx-switch-heading">{t("labels.manage")}</div>
              <div className="row wrap" style={{ gap: 6 }}>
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
                      className={`small${isSel ? "" : " ghost"}`}
                      style={isSel ? labelChipStyle(lbl.color) : undefined}
                      onClick={() => selectLabel(isSel ? null : lbl.id)}
                    >
                      <span className="label-dot" aria-hidden="true" style={{ background: lbl.color }} />
                      <span>{lbl.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null
        }
      /> : null}

      {/* Single sleek Gmail-style underlined Category Tab strip with semantic micro-icons */}
      {!dedicatedMobileScreen && view === "all" && !search ? (
        <div className="cat-tabs" role="tablist" aria-label={t("inbox.catAll")}>
          <button
            type="button"
            role="tab"
            aria-selected={category === null}
            className={`cat-tab${category === null ? " active" : ""}`}
            onClick={() => selectCategory(null)}
          >
            <IconInbox size={14} />
            <span>{t("inbox.all")}</span>
          </button>
          {JEV_CATEGORIES.map((cat) => {
            const cUnread = counters?.categories?.[cat.key]?.unread ?? 0;
            const CatIcon = cat.Icon;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={category === cat.key}
                className={`cat-tab${category === cat.key ? " active" : ""}`}
                onClick={() => selectCategory(cat.key)}
              >
                <CatIcon size={14} />
                <span>{t(cat.label)}</span>
                {cUnread > 0 ? <span className="pill accent" style={{ marginLeft: 6 }}>{cUnread}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {!dedicatedMobileScreen && view === "trash" ? (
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

      {!dedicatedMobileScreen ? <ScheduledStrip refreshKey={scheduledNonce} onError={setBulkError} /> : null}

      {mobileScreen === "categories" || mobileScreen === "drafts" ? null : wide && openId ? (
        <div className="inbox-split has-open quiet-inbox-split" ref={splitRef}>
          <div className="inbox-pane-list">{list}</div>
          <div className="inbox-pane-reader" key={openId}>
            <Suspense fallback={<Loading />}>
              <MessageDetail
                id={openId}
                pane
                onClose={() => openMessage(null)}
                onOpenMessage={openMessage}
                onRead={(id) => void markRead(id, true, true)}
                onMarkedRead={handleMarkedRead}
                onDeleted={() => {
                  reload();
                  syncCounters();
                }}
                onTrashed={(trashedId) => {
                  setUndoTrashIds([trashedId]);
                  setUndoToastNotice(null);
                  reload();
                  syncCounters();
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
          title={outbox.aliases.length === 0 ? t("composer.noAliases") : t("inbox.compose")}
        >
          <IconCompose size={18} />
          <span>{t("inbox.compose")}</span>
        </button>
      ) : null}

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
    <div className="banner" style={{ marginTop: 10 }}>
      {t("inbox.scheduledStrip", { n: data.items.length })}
      <span className="row wrap" style={{ gap: 8, marginLeft: 8 }}>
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
