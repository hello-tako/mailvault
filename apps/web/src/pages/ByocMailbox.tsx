import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ByocBulkMessagesInput,
  ByocMailboxAlias,
  ByocMailboxCounts,
  ByocMailboxMessage,
  ByocPatchMessageInput,
  SaasSessionView,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { MQ_BELOW_DESKTOP } from "../lib/breakpoints";
import { copyText } from "../lib/clipboard";
import { formatBytes, fullTime } from "../lib/format";
import { lang, t, useLang } from "../lib/i18n";
import { Link } from "../lib/router";
import { useMediaQuery } from "../lib/useMediaQuery";
import {
  IconAlias,
  IconArchive,
  IconArrowLeft,
  IconCheckCircle,
  IconCloud,
  IconCompose,
  IconInbox,
  IconRefresh,
  IconSearch,
  IconSent,
  IconShieldAlert,
  IconSparkles,
  IconStar,
  IconTrash,
} from "../components/Icons";
import { MessageHtml } from "../components/MessageHtml";
import { ConfirmDialog, CopyButton, ErrorBanner, Modal, SkeletonList } from "../components/ui";

export type ByocFolder = "inbox" | "unread" | "starred" | "sent" | "archived" | "spam" | "trash";
export type { ByocMailboxCounts } from "@mailvault/shared";

interface ByocListMeta {
  primaryDomain: string | null;
  primaryAlias: string | null;
  customDomain: string | null;
  workersDevUrl: string | null;
  nodeUrl: string | null;
  domains: string[];
  canSend: boolean;
}

interface ToastState {
  tone: "ok" | "error" | "warn";
  text: string;
}

interface ComposeState {
  open: boolean;
  mode: "new" | "reply" | "replyAll" | "forward";
  from: string;
  to: string;
  cc: string;
  bcc: string;
  showCcBcc: boolean;
  subject: string;
  body: string;
  inReplyTo: string | null;
  references: string[];
}

type ConfirmState =
  | { kind: "deleteMessage"; id: string; subject: string }
  | { kind: "bulkDelete"; count: number }
  | { kind: "emptyTrash" }
  | { kind: "deleteAlias"; address: string }
  | null;

const PAGE_LIMIT = 30;
const POLL_INTERVAL_MS = 15_000;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const REMOTE_IMAGE_RE = /<img\b|\bsrc\s*=|\burl\s*\(/i;

const ALL_FOLDERS: readonly ByocFolder[] = [
  "inbox",
  "unread",
  "starred",
  "sent",
  "archived",
  "spam",
  "trash",
];

const EMPTY_COUNTS: ByocMailboxCounts = {
  inbox: 0,
  unread: 0,
  starred: 0,
  sent: 0,
  archived: 0,
  spam: 0,
  trash: 0,
};

const EMPTY_META: ByocListMeta = {
  primaryDomain: null,
  primaryAlias: null,
  customDomain: null,
  workersDevUrl: null,
  nodeUrl: null,
  domains: [],
  canSend: false,
};

const INITIAL_COMPOSE: ComposeState = {
  open: false,
  mode: "new",
  from: "",
  to: "",
  cc: "",
  bcc: "",
  showCcBcc: false,
  subject: "",
  body: "",
  inReplyTo: null,
  references: [],
};

function bi(viText: string, enText: string): string {
  return lang() === "vi" ? viText : enText;
}

function avatarColorIndex(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 6;
}

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  } catch {
    return iso.slice(0, 10);
  }
}

function toHttpsUrl(raw: string): string {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function isSpoofedOrFail(verdict: string | null | undefined): boolean {
  const v = (verdict ?? "").toUpperCase();
  return v === "SPOOFED" || v === "FAIL";
}

function hasRemoteImageMarkup(html: string): boolean {
  return REMOTE_IMAGE_RE.test(html);
}

function extractEmail(raw: string | null | undefined): string {
  if (!raw) return "";
  const match = /<([^<>]+)>/.exec(raw);
  return (match?.[1] ?? raw).trim().toLowerCase();
}

function parseRecipients(raw: string): { valid: string[]; invalid: string[] } {
  const parts = raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    const candidate = extractEmail(part);
    if (!EMAIL_RE.test(candidate)) {
      invalid.push(part);
    } else if (!seen.has(candidate)) {
      seen.add(candidate);
      valid.push(candidate);
    }
  }
  return { valid, invalid };
}

function quoteBody(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function mergeUniqueById(
  prev: ByocMailboxMessage[],
  next: ByocMailboxMessage[],
): ByocMailboxMessage[] {
  const seen = new Set(prev.map((m) => m.id));
  const out = [...prev];
  for (const item of next) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function matchesFolder(m: ByocMailboxMessage, f: ByocFolder): boolean {
  const trashed = Boolean(m.trashed);
  const spam = Boolean(m.isSpam);
  const archived = Boolean(m.archived);
  const isOut = m.direction === "OUT";
  switch (f) {
    case "inbox":
      return !trashed && !spam && !archived && !isOut;
    case "unread":
      return !m.isRead && !trashed && !spam && !isOut;
    case "starred":
      return Boolean(m.starred) && !trashed && !spam;
    case "sent":
      return isOut && !trashed;
    case "archived":
      return archived && !trashed && !spam && !isOut;
    case "spam":
      return spam && !trashed;
    case "trash":
      return trashed;
  }
}

function applyCountDelta(
  prev: ByocMailboxCounts,
  before: ByocMailboxMessage | null,
  after: ByocMailboxMessage | null,
): ByocMailboxCounts {
  const next: ByocMailboxCounts = { ...prev };
  for (const f of ALL_FOLDERS) {
    const wasIn = before ? (matchesFolder(before, f) ? 1 : 0) : 0;
    const isIn = after ? (matchesFolder(after, f) ? 1 : 0) : 0;
    next[f] = Math.max(0, next[f] + (isIn - wasIn));
  }
  return next;
}

function folderLabel(folder: ByocFolder): string {
  switch (folder) {
    case "inbox":
      return t("byocmail.navInbox");
    case "unread":
      return t("byocmail.navUnread");
    case "starred":
      return t("byocmail.navStarred");
    case "sent":
      return t("inbox.sentTab");
    case "archived":
      return t("byocmail.navArchived");
    case "spam":
      return t("inbox.spamTab");
    case "trash":
      return t("byocmail.navTrash");
  }
}

function emptyFolderCopy(folder: ByocFolder, primaryAddr: string): { title: string; desc: string } {
  switch (folder) {
    case "inbox":
      return {
        title: t("byocmail.emptyTitle"),
        desc: t("byocmail.emptyDesc", { address: primaryAddr }),
      };
    case "unread":
      return {
        title: bi("Không có thư chưa đọc", "No unread messages"),
        desc: bi("Bạn đã đọc hết thư trong hộp thư này.", "You are all caught up."),
      };
    case "starred":
      return {
        title: bi("Chưa có thư gắn sao", "No starred messages"),
        desc: bi(
          "Gắn sao các thư quan trọng để tìm lại nhanh hơn.",
          "Star important messages to find them quickly.",
        ),
      };
    case "sent":
      return {
        title: bi("Chưa có thư đã gửi", "No sent messages yet"),
        desc: bi(
          "Thư bạn gửi từ hộp thư BYOC sẽ xuất hiện tại đây.",
          "Messages you send from your BYOC mailbox will appear here.",
        ),
      };
    case "archived":
      return {
        title: bi("Chưa có thư lưu trữ", "No archived messages"),
        desc: bi(
          "Lưu trữ thư để giữ Hộp thư đến luôn gọn gàng.",
          "Archive messages to keep your Inbox tidy.",
        ),
      };
    case "spam":
      return {
        title: bi("Không có thư rác", "No spam messages"),
        desc: bi(
          "Thư bị đánh dấu rác sẽ hiển thị tại đây.",
          "Messages marked as spam will appear here.",
        ),
      };
    case "trash":
      return {
        title: bi("Thùng rác trống", "Trash is empty"),
        desc: t("trash.retentionHint"),
      };
  }
}

export function ByocMailbox({
  session,
  folder,
  searchQuery,
  onCountsChange,
  onAliasesChange,
  onMetaChange,
  triggerAddAliasSignal = 0,
  triggerComposeSignal = 0,
  triggerTestEmailSignal = 0,
}: {
  session: SaasSessionView | null;
  folder: ByocFolder;
  searchQuery: string;
  onCountsChange?: (counts: ByocMailboxCounts) => void;
  onAliasesChange?: (aliases: ByocMailboxAlias[]) => void;
  onMetaChange?: (meta: {
    primaryAlias: string | null;
    primaryDomain: string | null;
    nodeUrl: string | null;
  }) => void;
  triggerAddAliasSignal?: number;
  triggerComposeSignal?: number;
  triggerTestEmailSignal?: number;
}) {
  useLang();
  const belowDesktop = useMediaQuery(MQ_BELOW_DESKTOP);
  const byoc = session?.byoc ?? null;
  const d1Ready = Boolean(byoc?.d1DatabaseId);
  const hasManagedToken = Boolean(byoc?.hasStoredToken);
  const isManagedMode = byoc?.storageMode === "MANAGED";

  const [items, setItems] = useState<ByocMailboxMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [counts, setCounts] = useState<ByocMailboxCounts>(EMPTY_COUNTS);
  const [meta, setMeta] = useState<ByocListMeta>(EMPTY_META);
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [aliases, setAliases] = useState<ByocMailboxAlias[]>([]);
  const [aliasDomains, setAliasDomains] = useState<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ByocMailboxMessage | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const [lastRemoteImages, setLastRemoteImages] = useState(false);
  const [revealSpoofed, setRevealSpoofed] = useState(false);

  const [aiBusy, setAiBusy] = useState(false);
  const [aiSummary, setAiSummary] = useState<{
    summary: string;
    keyPoints: string[];
    actionItems: string[];
    provider: string;
  } | null>(null);

  const [toast, setToast] = useState<ToastState | null>(null);
  const [sendingTest, setSendingTest] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [compose, setCompose] = useState<ComposeState>(INITIAL_COMPOSE);
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeErr, setComposeErr] = useState<string | null>(null);

  const [aliasModalOpen, setAliasModalOpen] = useState(false);
  const [newAliasLocal, setNewAliasLocal] = useState("");
  const [newAliasDomain, setNewAliasDomain] = useState("");
  const [newAliasLabel, setNewAliasLabel] = useState("");
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasErr, setAliasErr] = useState<string | null>(null);
  const [aliasRowBusy, setAliasRowBusy] = useState<string | null>(null);
  const [editingAlias, setEditingAlias] = useState<string | null>(null);
  const [editingAliasLabel, setEditingAliasLabel] = useState("");

  const [confirmState, setConfirmState] = useState<ConfirmState>(null);

  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const hasLoadedMoreRef = useRef(false);
  const countsRef = useRef<ByocMailboxCounts>(EMPTY_COUNTS);
  const itemsRef = useRef<ByocMailboxMessage[]>([]);
  const detailRef = useRef<ByocMailboxMessage | null>(null);
  const confirmOpenRef = useRef(false);

  const timersRef = useRef<Set<number>>(new Set());
  const copyTimerRef = useRef<number | null>(null);

  const lastAddAliasSignalRef = useRef(0);
  const lastComposeSignalRef = useRef(0);
  const lastTestSignalRef = useRef(0);

  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    detailRef.current = detail;
  }, [detail]);

  useEffect(() => {
    confirmOpenRef.current = confirmState !== null;
  }, [confirmState]);

  const updateCounts = useCallback(
    (next: ByocMailboxCounts) => {
      countsRef.current = next;
      setCounts(next);
      onCountsChange?.(next);
    },
    [onCountsChange],
  );

  const updateAliases = useCallback(
    (next: ByocMailboxAlias[]) => {
      setAliases(next);
      onAliasesChange?.(next);
    },
    [onAliasesChange],
  );

  const availableDomains = useMemo(() => {
    const set = new Set<string>();
    const add = (d: string | null | undefined) => {
      const clean = d?.trim().toLowerCase();
      if (clean) set.add(clean);
    };
    add(meta.primaryDomain);
    add(byoc?.primaryDomain);
    for (const d of meta.domains) add(d);
    for (const d of aliasDomains) add(d);
    return Array.from(set);
  }, [meta.primaryDomain, meta.domains, aliasDomains, byoc?.primaryDomain]);

  const fromOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const pausedSet = new Set(
      aliases.filter((a) => a.status === "PAUSED").map((a) => a.address.toLowerCase()),
    );
    const add = (addr: string | null | undefined) => {
      const clean = addr?.trim().toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };
    for (const a of aliases) {
      if (a.status !== "PAUSED") add(a.address);
    }
    const primary = (meta.primaryAlias ?? byoc?.primaryAlias)?.trim().toLowerCase();
    if (primary && (!pausedSet.has(primary) || out.length === 0)) {
      add(primary);
    }
    return out;
  }, [aliases, meta.primaryAlias, byoc?.primaryAlias]);

  const loadList = useCallback(
    async (opts?: { silent?: boolean; resetPages?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const resetPages = Boolean(opts?.resetPages);
      if (!d1Ready || !hasManagedToken) {
        setLoading(false);
        return;
      }
      const seq = ++listSeqRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const [msgRes, aliasRes] = await Promise.all([
          api.byocListMessages({
            folder,
            q: searchQuery.trim() || undefined,
            limit: PAGE_LIMIT,
          }),
          api.byocListAliases().catch(() => null),
        ]);
        if (seq !== listSeqRef.current) return;

        let resultingIds: Set<string>;
        if (silent && !resetPages && hasLoadedMoreRef.current && msgRes.items.length === PAGE_LIMIT) {
          const page1Ids = new Set(msgRes.items.map((m) => m.id));
          const merged = [...msgRes.items, ...itemsRef.current.filter((m) => !page1Ids.has(m.id))];
          setItems(merged);
          resultingIds = new Set(merged.map((m) => m.id));
        } else {
          setItems(msgRes.items);
          setNextCursor(msgRes.nextCursor);
          hasLoadedMoreRef.current = false;
          resultingIds = new Set(msgRes.items.map((m) => m.id));
        }

        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (resultingIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });

        updateCounts(msgRes.counts);
        setMeta(msgRes.meta);
        setMetaLoaded(true);
        onMetaChange?.({
          primaryAlias: msgRes.meta.primaryAlias,
          primaryDomain: msgRes.meta.primaryDomain,
          nodeUrl: msgRes.meta.nodeUrl,
        });
        if (aliasRes) {
          updateAliases(aliasRes.items);
          setAliasDomains(aliasRes.domains);
        }
      } catch (err) {
        if (seq !== listSeqRef.current) return;
        if (!silent) {
          setError(err instanceof ApiClientError ? err.message : t("common.error"));
        }
      } finally {
        if (seq === listSeqRef.current && !silent) {
          setLoading(false);
        }
      }
    },
    [d1Ready, hasManagedToken, folder, searchQuery, updateCounts, updateAliases, onMetaChange],
  );

  // Reset per-folder selection and reader state when folder or search changes
  useEffect(() => {
    detailSeqRef.current += 1;
    detailRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setAiSummary(null);
    setRevealSpoofed(false);
    setAllowRemoteImages(false);
    setSelectedIds(new Set());
    setNextCursor(null);
    hasLoadedMoreRef.current = false;
  }, [folder, searchQuery]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const loadListRef = useRef(loadList);
  useEffect(() => {
    loadListRef.current = loadList;
  }, [loadList]);

  // Smart 15s background polling paused while tab is hidden, with immediate refresh on return
  useEffect(() => {
    if (!d1Ready || !hasManagedToken) return;
    let wasHidden = typeof document !== "undefined" ? document.hidden : false;
    const intervalId = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) {
        wasHidden = true;
        return;
      }
      void loadListRef.current({ silent: true });
    }, POLL_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.hidden) {
        wasHidden = true;
      } else if (wasHidden) {
        wasHidden = false;
        void loadListRef.current({ silent: true });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [d1Ready, hasManagedToken]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore || loading || !d1Ready || !hasManagedToken) return;
    const seq = listSeqRef.current;
    setLoadingMore(true);
    try {
      const res = await api.byocListMessages({
        folder,
        q: searchQuery.trim() || undefined,
        limit: PAGE_LIMIT,
        cursor: nextCursor,
      });
      if (seq !== listSeqRef.current) return;
      setItems((prev) => mergeUniqueById(prev, res.items));
      setNextCursor(res.nextCursor);
      hasLoadedMoreRef.current = true;
      updateCounts(res.counts);
    } catch (err) {
      if (seq !== listSeqRef.current) return;
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      if (seq === listSeqRef.current) setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, loading, d1Ready, hasManagedToken, folder, searchQuery, updateCounts]);

  const copyValue = useCallback(
    async (key: string, val: string) => {
      const ok = await copyText(val);
      if (!ok) {
        setToast({
          tone: "error",
          text: bi("Không thể sao chép vào khay nhớ tạm.", "Could not copy to clipboard."),
        });
        return;
      }
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        timersRef.current.delete(copyTimerRef.current);
      }
      copyTimerRef.current = scheduleTimer(() => {
        copyTimerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    },
    [scheduleTimer],
  );

  const openAliasModal = useCallback(() => {
    setAliasErr(null);
    setEditingAlias(null);
    setEditingAliasLabel("");
    setNewAliasDomain(availableDomains[0] ?? "");
    setAliasModalOpen(true);
  }, [availableDomains]);

  const openCompose = useCallback(
    (opts: { mode: ComposeState["mode"]; message?: ByocMailboxMessage }) => {
      const defaultFrom = fromOptions[0] ?? "";
      setComposeErr(null);
      if (opts.mode === "new" || !opts.message) {
        setCompose({
          ...INITIAL_COMPOSE,
          open: true,
          mode: "new",
          from: defaultFrom,
        });
        return;
      }
      const msg = opts.message;
      const isOut = msg.direction === "OUT";
      const preferredFrom = isOut ? extractEmail(msg.sender) : extractEmail(msg.recipient);
      const from = preferredFrom && fromOptions.includes(preferredFrom) ? preferredFrom : defaultFrom;
      const when = fullTime(msg.receivedAt);
      const who = msg.senderName || msg.sender;
      const rawBody = msg.textBody || msg.preview || "";

      if (opts.mode === "forward") {
        const subject = /^fwd:/i.test(msg.subject) ? msg.subject : `Fwd: ${msg.subject}`;
        const fwdHeader = [
          "---------- Forwarded message ----------",
          `From: ${msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender}`,
          `Date: ${when}`,
          `Subject: ${msg.subject}`,
          `To: ${msg.recipient}`,
        ].join("\n");
        setCompose({
          open: true,
          mode: "forward",
          from,
          to: "",
          cc: "",
          bcc: "",
          showCcBcc: false,
          subject,
          body: `\n\n${fwdHeader}\n\n${rawBody}`,
          inReplyTo: null,
          references: [],
        });
        return;
      }

      const toAddr = isOut ? extractEmail(msg.recipient) : extractEmail(msg.sender);
      const extraCc: string[] = [];
      if (opts.mode === "replyAll") {
        const allRecips = parseRecipients(msg.recipient).valid;
        for (const r of allRecips) {
          if (r !== from && r !== toAddr && !extraCc.includes(r)) extraCc.push(r);
        }
      }
      const subject = /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`;
      const refs: string[] = [];
      if (msg.inReplyTo) refs.push(msg.inReplyTo);
      if (msg.messageIdHeader && !refs.includes(msg.messageIdHeader)) refs.push(msg.messageIdHeader);

      setCompose({
        open: true,
        mode: opts.mode,
        from,
        to: toAddr,
        cc: extraCc.join(", "),
        bcc: "",
        showCcBcc: extraCc.length > 0,
        subject,
        body: `\n\n${t("composer.quotedFrom", { when, who })}:\n${quoteBody(rawBody)}`,
        inReplyTo: msg.messageIdHeader ?? null,
        references: refs,
      });
    },
    [fromOptions],
  );

  const handleSendTest = useCallback(async () => {
    setSendingTest(true);
    setToast(null);
    try {
      const res = await api.byocSendTestEmail();
      if (res.sent === false) {
        setToast({
          tone: "warn",
          text: bi(
            `Không thể gửi thư thử nghiệm tới ${res.to}. Vui lòng kiểm tra cấu hình gửi thư.`,
            `Could not send test email to ${res.to}. Please check your sending configuration.`,
          ),
        });
        return;
      }
      setToast({ tone: "ok", text: t("byocmail.testSentToast", { email: res.to }) });
      scheduleTimer(() => {
        void loadListRef.current({ silent: true });
      }, 3500);
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setSendingTest(false);
    }
  }, [scheduleTimer]);

  // Keep imperative action refs current before evaluating parent signal ticks
  const openAliasModalRef = useRef(openAliasModal);
  const openComposeRef = useRef(openCompose);
  const sendTestRef = useRef(handleSendTest);
  useEffect(() => {
    openAliasModalRef.current = openAliasModal;
    openComposeRef.current = openCompose;
    sendTestRef.current = handleSendTest;
  });

  useEffect(() => {
    if (triggerAddAliasSignal > lastAddAliasSignalRef.current) {
      lastAddAliasSignalRef.current = triggerAddAliasSignal;
      openAliasModalRef.current();
    }
  }, [triggerAddAliasSignal]);

  useEffect(() => {
    if (triggerComposeSignal > lastComposeSignalRef.current) {
      lastComposeSignalRef.current = triggerComposeSignal;
      openComposeRef.current({ mode: "new" });
    }
  }, [triggerComposeSignal]);

  useEffect(() => {
    if (triggerTestEmailSignal > lastTestSignalRef.current) {
      lastTestSignalRef.current = triggerTestEmailSignal;
      void sendTestRef.current();
    }
  }, [triggerTestEmailSignal]);

  useEffect(() => {
    const fallbackFrom = fromOptions[0];
    if (compose.open && !compose.from && fallbackFrom) {
      setCompose((prev) => (prev.open && !prev.from ? { ...prev, from: fallbackFrom } : prev));
    }
  }, [compose.open, compose.from, fromOptions]);

  const closeComposeModal = useCallback(() => {
    setCompose((prev) => ({ ...prev, open: false }));
    setComposeErr(null);
  }, []);

  const closeAliasModal = useCallback(() => {
    if (confirmOpenRef.current) return;
    setAliasModalOpen(false);
    setAliasErr(null);
    setEditingAlias(null);
  }, []);

  const closeConfirmDialog = useCallback(() => {
    setConfirmState(null);
  }, []);

  const openMessage = useCallback(
    async (id: string, remoteImages = false) => {
      const seq = ++detailSeqRef.current;
      const existing = itemsRef.current.find((m) => m.id === id) ?? null;
      const existingThread = detailRef.current?.thread?.find((th) => th.id === id) ?? null;
      const wasUnread = existing ? !existing.isRead : existingThread ? !existingThread.isRead : false;

      setSelectedId(id);
      setDetailLoading(true);
      setDetailError(null);
      setAiSummary(null);
      setAllowRemoteImages(remoteImages);
      setLastRemoteImages(remoteImages);
      if (detailRef.current?.id !== id) {
        detailRef.current = null;
        setDetail(null);
        setRevealSpoofed(false);
      }
      try {
        const msg = await api.byocGetMessage(id, { remoteImages });
        if (seq !== detailSeqRef.current) return;
        detailRef.current = msg;
        setDetail(msg);

        if (wasUnread || (!existing && !existingThread && !msg.isRead)) {
          const before: ByocMailboxMessage = existing ?? { ...msg, isRead: false };
          const after: ByocMailboxMessage = { ...before, isRead: true };
          updateCounts(applyCountDelta(countsRef.current, before, after));
          const keepInFolder = matchesFolder(after, folder);
          setItems((prev) => {
            const mapped = prev.map((m) => (m.id === id ? { ...m, isRead: true } : m));
            return keepInFolder ? mapped : mapped.filter((m) => m.id !== id);
          });
          if (!keepInFolder) {
            setSelectedIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }
        } else {
          setItems((prev) => prev.map((m) => (m.id === id ? { ...m, isRead: true } : m)));
        }
      } catch (err) {
        if (seq !== detailSeqRef.current) return;
        detailRef.current = null;
        setDetail(null);
        setDetailError(err instanceof ApiClientError ? err.message : t("common.error"));
      } finally {
        if (seq === detailSeqRef.current) setDetailLoading(false);
      }
    },
    [folder, updateCounts],
  );

  async function patchSelected(id: string, patch: ByocPatchMessageInput) {
    try {
      await api.byocPatchMessage(id, patch);
      const current =
        itemsRef.current.find((m) => m.id === id) ??
        (detailRef.current?.id === id ? detailRef.current : null);
      if (current) {
        const updated: ByocMailboxMessage = { ...current, ...patch };
        updateCounts(applyCountDelta(countsRef.current, current, updated));
        const keepInFolder = matchesFolder(updated, folder);
        setItems((prev) => {
          const mapped = prev.map((m) => (m.id === id ? { ...m, ...patch } : m));
          return keepInFolder ? mapped : mapped.filter((m) => m.id !== id);
        });
        if (!keepInFolder) {
          setSelectedIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
      }

      const movesFolder =
        patch.archived !== undefined || patch.trashed !== undefined || patch.isSpam !== undefined;
      if (movesFolder) {
        if (selectedId === id) {
          detailSeqRef.current += 1;
          detailRef.current = null;
          setSelectedId(null);
          setDetail(null);
          setDetailError(null);
        }
        await loadList({ silent: true, resetPages: true });
      } else if (detailRef.current?.id === id) {
        setDetail((d) => (d ? { ...d, ...patch } : d));
      }
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    }
  }

  async function deleteForever(id: string) {
    try {
      await api.byocDeleteMessage(id);
      const existing =
        itemsRef.current.find((m) => m.id === id) ??
        (detailRef.current?.id === id ? detailRef.current : null);
      if (existing) {
        updateCounts(applyCountDelta(countsRef.current, existing, null));
      }
      setItems((prev) => prev.filter((m) => m.id !== id));
      setSelectedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      if (selectedId === id) {
        detailSeqRef.current += 1;
        detailRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setDetailError(null);
      }
      setToast({
        tone: "ok",
        text: bi("Đã xóa thư vĩnh viễn.", "Message deleted permanently."),
      });
      await loadList({ silent: true, resetPages: true });
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    }
  }

  async function handleEmptyTrash() {
    setBulkBusy(true);
    try {
      const res = await api.byocEmptyTrash();
      setSelectedIds(new Set());
      if (folder === "trash") {
        setItems([]);
        setNextCursor(null);
        hasLoadedMoreRef.current = false;
        detailSeqRef.current += 1;
        detailRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setDetailError(null);
      }
      updateCounts({ ...countsRef.current, trash: 0 });
      setToast({
        tone: "ok",
        text: bi(
          `Đã dọn sạch thùng rác (${res.deleted} thư).`,
          `Emptied Trash (${res.deleted} message(s)).`,
        ),
      });
      await loadList({ silent: true, resetPages: true });
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setBulkBusy(false);
    }
  }

  async function runBulkAction(action: ByocBulkMessagesInput["action"]) {
    const ids = items.filter((m) => selectedIds.has(m.id)).map((m) => m.id);
    if (ids.length === 0) return;
    setBulkBusy(true);
    try {
      const res = await api.byocBulkMessages({ ids, action });
      setSelectedIds(new Set());
      const removesSelection =
        action === "trash" ||
        action === "untrash" ||
        action === "archive" ||
        action === "unarchive" ||
        action === "spam" ||
        action === "not_spam" ||
        action === "delete";
      if (selectedId && ids.includes(selectedId)) {
        if (removesSelection) {
          detailSeqRef.current += 1;
          detailRef.current = null;
          setSelectedId(null);
          setDetail(null);
          setDetailError(null);
        } else if (action === "read" || action === "unread") {
          setDetail((d) => (d ? { ...d, isRead: action === "read" } : d));
        } else if (action === "star" || action === "unstar") {
          setDetail((d) => (d ? { ...d, starred: action === "star" } : d));
        }
      }
      setToast({
        tone: "ok",
        text:
          action === "delete"
            ? bi(`Đã xóa vĩnh viễn ${res.affected} thư.`, `Deleted ${res.affected} message(s).`)
            : bi(`Đã cập nhật ${res.affected} thư.`, `Updated ${res.affected} message(s).`),
      });
      await loadList({ silent: true, resetPages: true });
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("bulk.failed"),
      });
    } finally {
      setBulkBusy(false);
    }
  }

  async function runAiSummary(id: string) {
    setAiBusy(true);
    try {
      const res = await api.byocSummarizeMessage(id, lang() === "en" ? "en" : "vi");
      setAiSummary({
        summary: res.data.summary,
        keyPoints: res.data.keyPoints,
        actionItems: res.data.actionItems,
        provider: `${res.provider} (${res.model})`,
      });
    } catch (err) {
      setToast({
        tone: "error",
        text: err instanceof ApiClientError ? err.message : t("common.error"),
      });
    } finally {
      setAiBusy(false);
    }
  }

  async function handleSendCompose(e: React.FormEvent) {
    e.preventDefault();
    if (!meta.canSend) {
      setComposeErr(
        bi(
          "Chưa thể gửi thư. Hãy triển khai Worker node độc lập kèm khóa truy cập trước.",
          "Sending is not available yet. Deploy your standalone Worker node with an access key first.",
        ),
      );
      return;
    }
    const toParsed = parseRecipients(compose.to);
    const ccParsed = compose.cc.trim() ? parseRecipients(compose.cc) : { valid: [], invalid: [] };
    const bccParsed = compose.bcc.trim() ? parseRecipients(compose.bcc) : { valid: [], invalid: [] };

    if (toParsed.valid.length === 0 && toParsed.invalid.length === 0) {
      setComposeErr(t("send.err.noRecipients"));
      return;
    }
    if (toParsed.invalid.length > 0 || ccParsed.invalid.length > 0 || bccParsed.invalid.length > 0) {
      setComposeErr(t("send.err.badAddress"));
      return;
    }
    if (toParsed.valid.length + ccParsed.valid.length + bccParsed.valid.length > 50) {
      setComposeErr(t("send.err.tooMany"));
      return;
    }
    if (!compose.from || !EMAIL_RE.test(compose.from)) {
      setComposeErr(t("send.err.badAddress"));
      return;
    }

    setComposeBusy(true);
    setComposeErr(null);
    try {
      const res = await api.byocSendEmail({
        from: compose.from,
        ...(session?.user?.displayName ? { fromName: session.user.displayName } : {}),
        to: toParsed.valid,
        ...(ccParsed.valid.length > 0 ? { cc: ccParsed.valid } : {}),
        ...(bccParsed.valid.length > 0 ? { bcc: bccParsed.valid } : {}),
        subject: compose.subject.trim(),
        text: compose.body,
        ...(compose.inReplyTo ? { inReplyTo: compose.inReplyTo } : {}),
        ...(compose.references.length > 0 ? { references: compose.references } : {}),
      });
      if (!res.sent) {
        setComposeErr(
          bi(
            "Thư chưa được gửi đi. Vui lòng kiểm tra cấu hình gửi thư và thử lại.",
            "Message was not sent. Check your sending configuration and try again.",
          ),
        );
        return;
      }
      const mode = compose.mode;
      setCompose(INITIAL_COMPOSE);
      setToast({
        tone: "ok",
        text:
          mode === "reply" || mode === "replyAll"
            ? t("msg.replySent")
            : mode === "forward"
              ? t("msg.forwardSent")
              : bi("Đã gửi thư thành công.", "Message sent."),
      });
      await loadList({ silent: true, resetPages: true });
    } catch (err) {
      setComposeErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setComposeBusy(false);
    }
  }

  async function refreshAliasesOnly() {
    try {
      const aliasRes = await api.byocListAliases();
      updateAliases(aliasRes.items);
      setAliasDomains(aliasRes.domains);
    } catch {
      /* keep current aliases */
    }
  }

  async function handleCreateAlias(e: React.FormEvent) {
    e.preventDefault();
    const local = newAliasLocal.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
    if (!LOCAL_PART_RE.test(local)) {
      setAliasErr(
        bi(
          "Tên bí danh phải bắt đầu bằng chữ cái hoặc số và chỉ gồm a-z, 0-9, dấu chấm, gạch dưới hoặc gạch ngang.",
          "Alias must start with a letter or number and use only a-z, 0-9, dots, underscores, or hyphens.",
        ),
      );
      return;
    }
    const targetDomain =
      newAliasDomain && availableDomains.includes(newAliasDomain)
        ? newAliasDomain
        : availableDomains[0];

    setAliasBusy(true);
    setAliasErr(null);
    try {
      const created = await api.byocCreateAlias({
        localPart: local,
        ...(targetDomain ? { domain: targetDomain } : {}),
        ...(newAliasLabel.trim() ? { label: newAliasLabel.trim() } : {}),
      });
      setNewAliasLocal("");
      setNewAliasLabel("");
      setToast({ tone: "ok", text: t("byocmail.aliasCreated", { address: created.address }) });
      await refreshAliasesOnly();
    } catch (err) {
      setAliasErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAliasBusy(false);
    }
  }

  async function handleToggleAliasStatus(alias: ByocMailboxAlias) {
    const nextStatus = alias.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
    setAliasRowBusy(alias.address);
    setAliasErr(null);
    try {
      await api.byocPatchAlias(alias.address, { status: nextStatus });
      updateAliases(
        aliases.map((a) => (a.address === alias.address ? { ...a, status: nextStatus } : a)),
      );
      setToast({
        tone: "ok",
        text:
          nextStatus === "PAUSED"
            ? bi(`Đã tạm dừng bí danh ${alias.address}.`, `Paused alias ${alias.address}.`)
            : bi(`Đã kích hoạt lại bí danh ${alias.address}.`, `Resumed alias ${alias.address}.`),
      });
    } catch (err) {
      setAliasErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAliasRowBusy(null);
    }
  }

  async function handleSaveAliasLabel(address: string) {
    const trimmed = editingAliasLabel.trim();
    setAliasRowBusy(address);
    setAliasErr(null);
    try {
      await api.byocPatchAlias(address, { label: trimmed || null });
      updateAliases(
        aliases.map((a) => (a.address === address ? { ...a, label: trimmed || null } : a)),
      );
      setEditingAlias(null);
      setEditingAliasLabel("");
    } catch (err) {
      setAliasErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAliasRowBusy(null);
    }
  }

  async function handleDeleteAlias(address: string) {
    setAliasRowBusy(address);
    setAliasErr(null);
    try {
      await api.byocDeleteAlias(address);
      updateAliases(aliases.filter((a) => a.address !== address));
      if (editingAlias === address) {
        setEditingAlias(null);
        setEditingAliasLabel("");
      }
      setToast({
        tone: "ok",
        text: bi(`Đã xóa bí danh ${address}.`, `Deleted alias ${address}.`),
      });
    } catch (err) {
      setAliasErr(err instanceof ApiClientError ? err.message : t("common.error"));
    } finally {
      setAliasRowBusy(null);
    }
  }

  function toggleSelectRow(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAll() {
    setSelectedIds((prev) => {
      const all = items.length > 0 && items.every((m) => prev.has(m.id));
      if (all) return new Set();
      return new Set(items.map((m) => m.id));
    });
  }

  // Case 1: Customer has not provisioned Cloudflare BYOC yet -> warm prominent CTA to 60s Wizard
  if (!d1Ready) {
    return (
      <div className="byoc-empty-state" style={{ maxWidth: 520 }}>
        <div
          style={{
            width: 58,
            height: 58,
            borderRadius: 18,
            background: "var(--accent-tint)",
            color: "var(--accent)",
            display: "grid",
            placeItems: "center",
          }}
        >
          <IconCloud size={28} />
        </div>
        <h1 style={{ fontSize: 22, margin: 0 }}>{t("byocmail.notReadyTitle")}</h1>
        <p className="muted" style={{ margin: 0, lineHeight: 1.6 }}>
          {t("byocmail.notReadyDesc")}
        </p>
        <div className="row wrap" style={{ gap: 10, justifyContent: "center", marginTop: 6 }}>
          <Link to="/onboarding" className="btn primary wizard-cta">
            <IconSparkles size={16} />
            <span>{t("byocmail.startSetupBtn")} →</span>
          </Link>
          <Link to="/console/byoc" className="btn">
            {t("console.title")}
          </Link>
        </div>
      </div>
    );
  }

  // Case 2: Customer chose Zero-Retention Ephemeral mode -> direct standalone node launcher
  if (!hasManagedToken) {
    const standaloneTarget = byoc?.customDomain || byoc?.workersDevUrl || null;
    const standaloneHref = standaloneTarget ? toHttpsUrl(standaloneTarget) : null;
    return (
      <div className="byoc-empty-state" style={{ maxWidth: 520 }}>
        <div
          style={{
            width: 58,
            height: 58,
            borderRadius: 18,
            background: "var(--ok-tint)",
            color: "var(--ok)",
            display: "grid",
            placeItems: "center",
          }}
        >
          <IconCheckCircle size={28} />
        </div>
        <h1 style={{ fontSize: 22, margin: 0 }}>{t("byocmail.ephemeralTitle")}</h1>
        <p className="muted" style={{ margin: 0, lineHeight: 1.6 }}>
          {t("byocmail.ephemeralDesc")}
        </p>
        <div className="row wrap" style={{ gap: 10, justifyContent: "center", marginTop: 6 }}>
          {standaloneHref && standaloneTarget ? (
            <a
              href={standaloneHref}
              target="_blank"
              rel="noreferrer"
              className="btn primary wizard-cta"
            >
              {t("onboard.openStandaloneNode")} ({standaloneTarget}) ↗
            </a>
          ) : null}
          <Link to="/onboarding" className="btn">
            {t("console.launch60s")}
          </Link>
        </div>
      </div>
    );
  }

  const primaryAddr =
    meta.primaryAlias ?? byoc?.primaryAlias ?? `hello@${meta.primaryDomain ?? byoc?.primaryDomain ?? "yourdomain.com"}`;
  const trimmedSearch = searchQuery.trim();
  const folderTotal = counts[folder];

  const selectedItems = items.filter((m) => selectedIds.has(m.id));
  const selectedCount = selectedItems.length;
  const someSelected = selectedCount > 0;
  const allSelected = items.length > 0 && selectedCount === items.length;
  const allSelectedStarred = someSelected && selectedItems.every((m) => m.starred);

  const bulkActions: Array<{
    action: ByocBulkMessagesInput["action"];
    label: string;
    danger?: boolean;
  }> =
    folder === "trash"
      ? [
          { action: "untrash", label: t("bulk.restore") },
          { action: "read", label: t("bulk.read") },
          { action: "delete", label: t("byocmail.deleteForever"), danger: true },
        ]
      : folder === "spam"
        ? [
            { action: "not_spam", label: t("bulk.notSpam") },
            { action: "trash", label: t("bulk.trash") },
            { action: "delete", label: t("byocmail.deleteForever"), danger: true },
          ]
        : [
            { action: "read", label: t("bulk.read") },
            { action: "unread", label: t("bulk.unread") },
            folder === "starred" || allSelectedStarred
              ? { action: "unstar", label: t("msg.unstar") }
              : { action: "star", label: t("bulk.star") },
            folder === "archived"
              ? { action: "unarchive", label: t("bulk.unarchive") }
              : { action: "archive", label: t("bulk.archive") },
            { action: "spam", label: t("bulk.spam") },
            { action: "trash", label: t("bulk.trash") },
            { action: "delete", label: t("byocmail.deleteForever"), danger: true },
          ];

  const emptyCopy = emptyFolderCopy(folder, primaryAddr);
  const detailSpoofed = detail ? isSpoofedOrFail(detail.authVerdict) : false;
  const hidingSpoofed = detailSpoofed && !revealSpoofed;
  const showLoadImagesBtn = Boolean(
    detail?.htmlBody && !allowRemoteImages && hasRemoteImageMarkup(detail.htmlBody),
  );
  const effectiveAliasDomain =
    newAliasDomain && availableDomains.includes(newAliasDomain)
      ? newAliasDomain
      : (availableDomains[0] ?? byoc?.primaryDomain ?? "domain.com");

  const toastClassName =
    toast?.tone === "error"
      ? "banner error"
      : toast?.tone === "warn"
        ? "banner warn"
        : "banner ok";

  const composeTitle =
    compose.mode === "reply"
      ? t("composer.replyTitle")
      : compose.mode === "replyAll"
        ? t("msg.replyAll")
        : compose.mode === "forward"
          ? t("composer.forwardTitle")
          : t("composer.title");

  return (
    <>
      {toast ? (
        <div
          className={toastClassName}
          role={toast.tone === "error" ? "alert" : "status"}
          style={{ borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 }}
        >
          <span>{toast.text}</span>
          <button
            type="button"
            className="ghost small"
            aria-label={t("common.close")}
            onClick={() => setToast(null)}
          >
            ✕
          </button>
        </div>
      ) : null}

      <div className={`byoc-split${selectedId ? " has-selection" : ""}`}>
        {/* LEFT PANE: Gmail-Style Message List */}
        <section className="byoc-list-pane" aria-label={t("byocmail.messagesLabel")}>
          <div className="byoc-list-toolbar" style={{ flexWrap: "wrap" }}>
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <b style={{ fontSize: 15 }}>{folderLabel(folder)}</b>
              <span className="pill">{folderTotal}</span>
              {trimmedSearch ? (
                <span
                  className="pill accent"
                  title={trimmedSearch}
                  style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {trimmedSearch}
                </span>
              ) : null}
            </div>
            <div className="row wrap" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("common.refresh")}
                title={t("common.refresh")}
                onClick={() => void loadList()}
              >
                <IconRefresh size={17} />
              </button>
              <button
                type="button"
                className="tonal small"
                onClick={() => openCompose({ mode: "new" })}
              >
                <IconCompose size={14} />
                <span>{t("inbox.compose")}</span>
              </button>
              {isManagedMode ? (
                <button
                  type="button"
                  className="ghost small"
                  disabled={sendingTest}
                  onClick={() => void handleSendTest()}
                >
                  <IconSent size={14} />
                  <span>{sendingTest ? "..." : t("byocmail.sendTestBtn")}</span>
                </button>
              ) : null}
              {folder === "trash" && (counts.trash > 0 || items.length > 0) ? (
                <button
                  type="button"
                  className="danger small"
                  disabled={bulkBusy}
                  onClick={() => setConfirmState({ kind: "emptyTrash" })}
                >
                  <IconTrash size={14} />
                  <span>{t("trash.emptyBtn")}</span>
                </button>
              ) : null}
            </div>
          </div>

          {!loading && !error && items.length > 0 ? (
            <div
              className={`bulkbar${!someSelected ? " is-idle" : ""}`}
              role="toolbar"
              aria-label={t("bulk.actions")}
            >
              <span className="bulk-all">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleSelectAll}
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected && !allSelected;
                  }}
                  aria-label={t("inbox.selectAllPage")}
                />
              </span>
              <span className="bulk-count">
                {someSelected
                  ? t("bulk.nSelected", { n: selectedCount })
                  : t("inbox.selectAllHint")}
              </span>
              {someSelected ? (
                <div className="bulk-actions">
                  {bulkActions.map(({ action, label, danger }) => (
                    <button
                      key={action}
                      type="button"
                      className={`small${danger ? " danger" : ""}`}
                      disabled={bulkBusy}
                      onClick={() => {
                        if (action === "delete") {
                          setConfirmState({ kind: "bulkDelete", count: selectedCount });
                        } else {
                          void runBulkAction(action);
                        }
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div className="stack" style={{ padding: 16 }}>
              <ErrorBanner message={error} />
              <div>
                <button type="button" className="small" onClick={() => void loadList()}>
                  {t("common.retry")}
                </button>
              </div>
            </div>
          ) : loading ? (
            <SkeletonList rows={6} />
          ) : items.length === 0 ? (
            <div className="byoc-empty-state">
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 16,
                  background: "var(--accent-tint)",
                  color: "var(--accent)",
                  display: "grid",
                  placeItems: "center",
                }}
              >
                {trimmedSearch ? (
                  <IconSearch size={24} />
                ) : folder === "sent" ? (
                  <IconSent size={24} />
                ) : folder === "starred" ? (
                  <IconStar size={24} />
                ) : folder === "archived" ? (
                  <IconArchive size={24} />
                ) : folder === "spam" ? (
                  <IconShieldAlert size={24} />
                ) : folder === "trash" ? (
                  <IconTrash size={24} />
                ) : (
                  <IconInbox size={24} />
                )}
              </div>
              <h2 style={{ fontSize: 18, margin: 0 }}>
                {trimmedSearch ? t("inbox.noMatch") : emptyCopy.title}
              </h2>
              <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
                {trimmedSearch ? t("inbox.filterHint") : emptyCopy.desc}
              </p>
              {folder === "inbox" && !trimmedSearch ? (
                <div className="row wrap" style={{ gap: 8, justifyContent: "center" }}>
                  {isManagedMode ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={sendingTest}
                      onClick={() => void handleSendTest()}
                    >
                      <IconSent size={15} />
                      <span>
                        {sendingTest ? t("byocmail.sendingTest") : t("byocmail.sendTestBtn")}
                      </span>
                    </button>
                  ) : null}
                  <CopyButton text={primaryAddr} label={primaryAddr} />
                </div>
              ) : null}
            </div>
          ) : (
            <div>
              {items.map((m) => {
                const isOut = m.direction === "OUT" || folder === "sent";
                const displayParty = isOut
                  ? `${t("msg.toPrefix")}: ${m.recipient}`
                  : m.senderName || m.sender;
                const seed = isOut ? m.recipient : m.sender;
                const initial = ((isOut ? m.recipient : m.senderName || m.sender)[0] || "M").toUpperCase();
                const avClass = `byoc-av c${avatarColorIndex(seed)}`;
                const isSel = selectedId === m.id;
                const isChecked = selectedIds.has(m.id);
                const rowSpoofed = isSpoofedOrFail(m.authVerdict);
                const subjText = m.subject || t("inbox.noSubject");

                return (
                  <div
                    key={m.id}
                    className={`byoc-msg-row${!m.isRead ? " is-unread" : ""}${isSel ? " is-selected" : ""}`}
                    style={{
                      gridTemplateColumns: "22px minmax(0, 1fr) auto",
                      cursor: "default",
                      gap: 10,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggleSelectRow(m.id)}
                      aria-label={t("inbox.selectRow", { subject: subjText })}
                      style={{ marginTop: 9 }}
                    />

                    <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                      <button
                        type="button"
                        aria-current={isSel ? "true" : undefined}
                        onClick={() => void openMessage(m.id)}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "38px minmax(0, 1fr)",
                          alignItems: "flex-start",
                          gap: 10,
                          width: "100%",
                          minWidth: 0,
                          minHeight: 0,
                          padding: 0,
                          margin: 0,
                          border: 0,
                          borderRadius: 6,
                          background: "transparent",
                          boxShadow: "none",
                          textAlign: "left",
                          whiteSpace: "normal",
                          font: "inherit",
                          color: "inherit",
                          transform: "none",
                        }}
                      >
                        <span className={avClass} aria-hidden="true">
                          {initial}
                        </span>
                        <span className="byoc-msg-main">
                          <span className="byoc-msg-sender">{displayParty}</span>
                          <span className="byoc-msg-subj">{subjText}</span>
                          <span className="byoc-msg-prev">{m.preview}</span>
                        </span>
                      </button>

                      {m.otpCode || m.hasAttachments || rowSpoofed ? (
                        <div className="row wrap" style={{ gap: 6, paddingLeft: 48 }}>
                          {m.otpCode ? (
                            <button
                              type="button"
                              className="pill ready"
                              style={{
                                minHeight: 24,
                                padding: "2px 9px",
                                fontSize: 11.5,
                                fontFamily: "var(--mono)",
                                fontWeight: 700,
                                boxShadow: "none",
                              }}
                              aria-label={t("common.copyX", { what: `OTP ${m.otpCode}` })}
                              onClick={(e) => {
                                e.stopPropagation();
                                void copyValue(`otp-${m.id}`, m.otpCode!);
                              }}
                            >
                              {copiedKey === `otp-${m.id}` ? t("common.copied") : `OTP: ${m.otpCode}`}
                            </button>
                          ) : null}
                          {m.hasAttachments ? (
                            <span
                              className="pill neutral"
                              style={{ fontSize: 11, padding: "2px 8px" }}
                            >
                              {t("msg.attachments")}
                            </span>
                          ) : null}
                          {rowSpoofed ? (
                            <span
                              className="pill danger"
                              style={{ fontSize: 11, padding: "2px 8px" }}
                            >
                              {t("inbox.spoofed")}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="stack" style={{ alignItems: "flex-end", gap: 6 }}>
                      <span className="faint" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>
                        {formatShortTime(m.receivedAt)}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{
                          color: m.starred ? "var(--warn)" : "var(--faint)",
                          margin: "-6px -8px -6px 0",
                        }}
                        aria-label={m.starred ? t("msg.unstar") : t("byocmail.starAction")}
                        aria-pressed={m.starred}
                        onClick={(e) => {
                          e.stopPropagation();
                          void patchSelected(m.id, { starred: !m.starred });
                        }}
                      >
                        <IconStar size={15} fill={m.starred ? "currentColor" : "none"} />
                      </button>
                    </div>
                  </div>
                );
              })}

              {nextCursor ? (
                <div style={{ padding: 16, display: "flex", justifyContent: "center" }}>
                  <button
                    type="button"
                    className="tonal small"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore
                      ? t("common.loading")
                      : bi("Tải thêm thư", "Load more")}
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </section>

        {/* RIGHT PANE: Clean Spacious Gmail-Grade Reading View */}
        <section className="byoc-reader-pane" aria-label={t("byocmail.readerLabel")}>
          {!selectedId ? (
            <div className="byoc-empty-state">
              <div
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: 16,
                  background: "var(--sunken)",
                  color: "var(--muted)",
                  display: "grid",
                  placeItems: "center",
                }}
              >
                <IconInbox size={25} />
              </div>
              <h2 style={{ fontSize: 17, margin: 0 }}>{t("byocmail.selectPromptTitle")}</h2>
              <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
                {t("byocmail.selectPromptDesc")}
              </p>
            </div>
          ) : detailError ? (
            <>
              {belowDesktop ? (
                <div className="byoc-reader-bar">
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      detailSeqRef.current += 1;
                      detailRef.current = null;
                      setSelectedId(null);
                      setDetail(null);
                      setDetailError(null);
                    }}
                  >
                    <IconArrowLeft size={16} />
                    <span>{t("byocmail.backToList")}</span>
                  </button>
                </div>
              ) : null}
              <div className="byoc-reader-body">
                <ErrorBanner message={detailError} />
                <div>
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => void openMessage(selectedId, lastRemoteImages)}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              </div>
            </>
          ) : detailLoading && !detail ? (
            <SkeletonList rows={4} />
          ) : !detail ? (
            <div className="byoc-reader-body">
              <ErrorBanner message={t("common.error")} />
              <div>
                <button
                  type="button"
                  className="primary small"
                  onClick={() => void openMessage(selectedId, lastRemoteImages)}
                >
                  {t("common.retry")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="byoc-reader-bar">
                <div className="row" style={{ gap: 6 }}>
                  {belowDesktop ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => {
                        detailSeqRef.current += 1;
                        detailRef.current = null;
                        setSelectedId(null);
                        setDetail(null);
                        setDetailError(null);
                      }}
                    >
                      <IconArrowLeft size={16} />
                      <span>{t("byocmail.backToList")}</span>
                    </button>
                  ) : null}
                </div>

                <div className="row wrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="small"
                    onClick={() => openCompose({ mode: "reply", message: detail })}
                  >
                    {t("msg.reply")}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => openCompose({ mode: "replyAll", message: detail })}
                  >
                    {t("msg.replyAll")}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => openCompose({ mode: "forward", message: detail })}
                  >
                    {t("msg.forward")}
                  </button>
                  <button
                    type="button"
                    className="tonal small"
                    disabled={aiBusy}
                    onClick={() => void runAiSummary(detail.id)}
                  >
                    <IconSparkles size={15} />
                    <span>{aiBusy ? t("byocmail.aiSummarizing") : t("byocmail.aiSummarize")}</span>
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={detail.starred ? t("msg.unstar") : t("msg.star")}
                    aria-pressed={detail.starred}
                    onClick={() => void patchSelected(detail.id, { starred: !detail.starred })}
                  >
                    <IconStar
                      size={15}
                      style={{ color: detail.starred ? "var(--warn)" : undefined }}
                      fill={detail.starred ? "currentColor" : "none"}
                    />
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => void patchSelected(detail.id, { isRead: !detail.isRead })}
                  >
                    {detail.isRead ? t("byocmail.markUnread") : t("msg.markRead")}
                  </button>
                  {!detail.trashed ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => void patchSelected(detail.id, { archived: !detail.archived })}
                    >
                      <IconArchive size={15} />
                      <span>{detail.archived ? t("byocmail.unarchive") : t("byocmail.archive")}</span>
                    </button>
                  ) : null}
                  {detail.isSpam ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => void patchSelected(detail.id, { isSpam: false, archived: false })}
                    >
                      <IconShieldAlert size={15} />
                      <span>{t("msg.notSpam")}</span>
                    </button>
                  ) : !detail.trashed ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => void patchSelected(detail.id, { isSpam: true })}
                    >
                      <IconShieldAlert size={15} />
                      <span>{t("bulk.spam")}</span>
                    </button>
                  ) : null}
                  {detail.trashed ? (
                    <>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => void patchSelected(detail.id, { trashed: false })}
                      >
                        {t("byocmail.restore")}
                      </button>
                      <button
                        type="button"
                        className="danger small"
                        onClick={() =>
                          setConfirmState({
                            kind: "deleteMessage",
                            id: detail.id,
                            subject: detail.subject || t("inbox.noSubject"),
                          })
                        }
                      >
                        <IconTrash size={15} />
                        <span>{t("byocmail.deleteForever")}</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => void patchSelected(detail.id, { trashed: true })}
                    >
                      <IconTrash size={15} />
                      <span>{t("byocmail.moveToTrash")}</span>
                    </button>
                  )}
                  {detail.rawKey ? (
                    <a
                      className="btn small ghost"
                      href={api.byocRawMessageHref(detail.id)}
                      download
                    >
                      {t("msg.downloadEml")}
                    </a>
                  ) : null}
                </div>
              </div>

              <div className="byoc-reader-body">
                <div className="stack" style={{ gap: 10 }}>
                  <h1 style={{ fontSize: 21, lineHeight: 1.3, margin: 0 }}>
                    {detail.subject || t("inbox.noSubject")}
                  </h1>
                  <div className="row spread wrap" style={{ gap: 10 }}>
                    <div className="row" style={{ gap: 10, minWidth: 0 }}>
                      <span className={`byoc-av c${avatarColorIndex(detail.sender)}`} aria-hidden="true">
                        {((detail.senderName || detail.sender)[0] || "M").toUpperCase()}
                      </span>
                      <div className="stack" style={{ gap: 1, minWidth: 0 }}>
                        <b style={{ fontSize: 14, overflowWrap: "anywhere" }}>
                          {detail.senderName
                            ? `${detail.senderName} <${detail.sender}>`
                            : detail.sender}
                        </b>
                        <span className="muted" style={{ fontSize: 12.5, overflowWrap: "anywhere" }}>
                          → {detail.recipient}
                        </span>
                      </div>
                    </div>
                    <span className="faint" style={{ fontSize: 12.5 }}>
                      {fullTime(detail.receivedAt)}
                    </span>
                  </div>
                </div>

                {/* Spam / Trash folder status banner */}
                {detail.isSpam ? (
                  <div className="banner warn" role="status">
                    <span>{t("msg.spamBanner")}</span>
                    <button
                      type="button"
                      className="small"
                      onClick={() => void patchSelected(detail.id, { isSpam: false, archived: false })}
                    >
                      {t("msg.notSpam")}
                    </button>
                  </div>
                ) : detail.trashed ? (
                  <div className="banner warn" role="status">
                    <span>{t("msg.trashBanner")}</span>
                    <button
                      type="button"
                      className="small"
                      onClick={() => void patchSelected(detail.id, { trashed: false })}
                    >
                      {t("byocmail.restore")}
                    </button>
                  </div>
                ) : null}

                {/* SPF/DKIM/DMARC Authentication Warning Banner */}
                {detailSpoofed ? (
                  <div className="ribbon spoofed" role="alert">
                    <span className="dot" aria-hidden="true" />
                    <span className="head">{t("msg.authSpoofed")}</span>
                    <span className="ribbon-note">
                      {bi(
                        `Kiểm tra SPF/DKIM/DMARC thất bại (${detail.authVerdict}). Hãy xác minh người gửi trước khi nhấn liên kết hoặc mở tệp đính kèm.`,
                        `SPF/DKIM/DMARC check failed (${detail.authVerdict}). Verify the sender before clicking links or opening attachments.`,
                      )}
                    </span>
                  </div>
                ) : null}

                {/* Dual-Brain AI Summary Panel */}
                {aiSummary ? (
                  <div className="byoc-ai-box">
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, color: "var(--accent)", fontSize: 13.5 }}>
                        <IconSparkles size={15} />
                        <span>{t("byocmail.aiSummarize")}</span>
                      </b>
                      <span className="faint" style={{ fontSize: 11.5 }}>{aiSummary.provider}</span>
                    </div>
                    <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>{aiSummary.summary}</p>
                    {aiSummary.keyPoints.length > 0 ? (
                      <div className="stack" style={{ gap: 4 }}>
                        <b style={{ fontSize: 12.5 }}>{t("ai.keyPoints")}</b>
                        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5, lineHeight: 1.5 }}>
                          {aiSummary.keyPoints.map((pt, i) => (
                            <li key={`${i}-${pt.slice(0, 24)}`}>{pt}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {aiSummary.actionItems.length > 0 ? (
                      <div className="stack" style={{ gap: 4 }}>
                        <b style={{ fontSize: 12.5 }}>{t("ai.actionItems")}</b>
                        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5, lineHeight: 1.5 }}>
                          {aiSummary.actionItems.map((item, i) => (
                            <li key={`${i}-${item.slice(0, 24)}`}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {hidingSpoofed ? (
                  <div className="banner error" role="alert">
                    <div className="stack" style={{ gap: 4, flex: "1 1 240px" }}>
                      <strong>{t("msg.secretsHidden")}</strong>
                      <span style={{ fontSize: 13 }}>
                        {bi(
                          "Nội dung HTML, ảnh từ xa và tệp đính kèm được ẩn tạm thời vì thư không đạt xác thực SPF/DKIM/DMARC.",
                          "HTML content, remote images, and attachments are hidden because this message failed SPF/DKIM/DMARC authentication.",
                        )}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="danger small"
                      onClick={() => setRevealSpoofed(true)}
                    >
                      {bi("Vẫn hiển thị", "Show anyway")}
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Automatic OTP Verification Banner */}
                    {detail.otpCode ? (
                      <div className="byoc-otp-strip">
                        <div className="stack" style={{ gap: 2 }}>
                          <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ok)" }}>
                            {t("byocmail.otpBanner")}
                          </span>
                          <span className="byoc-otp-code">{detail.otpCode}</span>
                        </div>
                        <button
                          type="button"
                          className="primary small"
                          onClick={() => void copyValue("otp", detail.otpCode!)}
                        >
                          {copiedKey === "otp" ? t("common.copied") : t("byocmail.copyOtp")}
                        </button>
                      </div>
                    ) : null}

                    {/* Sandboxed HTML or Clean Text Body */}
                    {detail.htmlBody ? (
                      <div className="stack" style={{ gap: 10 }}>
                        {showLoadImagesBtn ? (
                          <div>
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => void openMessage(detail.id, true)}
                            >
                              {t("byocmail.loadImages")}
                            </button>
                          </div>
                        ) : null}
                        <MessageHtml
                          html={detail.htmlBody}
                          allowRemoteImages={allowRemoteImages}
                        />
                      </div>
                    ) : (
                      <pre
                        style={{
                          margin: 0,
                          padding: 18,
                          borderRadius: 14,
                          background: "var(--sunken)",
                          border: "1px solid var(--border-soft)",
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                          fontFamily: "var(--sans)",
                          fontSize: 14.5,
                          lineHeight: 1.65,
                        }}
                      >
                        {detail.textBody || detail.preview || t("msg.noBody")}
                      </pre>
                    )}

                    {/* Attachments */}
                    {detail.attachments && detail.attachments.length > 0 ? (
                      <section className="stack" style={{ gap: 8 }}>
                        <h2 style={{ fontSize: 15, margin: 0 }}>{t("msg.attachments")}</h2>
                        <div className="stack" style={{ gap: 8 }}>
                          {detail.attachments.map((att) => (
                            <div key={att.id} className="attach">
                              <span className="file-name">{att.filename}</span>
                              <span className="faint file-size">
                                {att.contentType} - {formatBytes(att.size)}
                              </span>
                              <a
                                className="btn small"
                                href={api.byocAttachmentHref(detail.id, att.id)}
                                download={att.filename}
                              >
                                {t("msg.download")}
                              </a>
                            </div>
                          ))}
                        </div>
                      </section>
                    ) : null}
                  </>
                )}

                {/* Thread History */}
                {detail.thread && detail.thread.length > 1 ? (
                  <section className="thread">
                    <div className="thread-title">
                      {t("msg.threadTitle")} ({detail.thread.length})
                    </div>
                    <ol className="thread-list">
                      {detail.thread.map((th) => {
                        const isCurrent = th.id === detail.id;
                        const isOut = th.direction === "OUT";
                        const who = isOut ? t("msg.youSent") : th.senderName || th.sender;
                        return (
                          <li key={th.id} className={isCurrent ? "is-current" : undefined}>
                            <button
                              type="button"
                              className="thread-link"
                              aria-current={isCurrent ? "true" : undefined}
                              onClick={() => {
                                if (!isCurrent) void openMessage(th.id);
                              }}
                            >
                              <span
                                className={`thread-dir${isOut ? " out" : ""}`}
                                aria-hidden="true"
                              >
                                {isOut ? "↗" : "↘"}
                              </span>
                              <span className="thread-who">{who}</span>
                              <span className="thread-preview">
                                {th.preview || th.subject || t("inbox.noSubject")}
                              </span>
                              <span className="thread-time faint">{fullTime(th.receivedAt)}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                ) : null}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Compose / Reply / Forward Modal */}
      {compose.open ? (
        <Modal title={composeTitle} onClose={closeComposeModal}>
          <form onSubmit={(e) => void handleSendCompose(e)} className="stack" style={{ gap: 12 }}>
            {metaLoaded && !meta.canSend ? (
              <ErrorBanner
                message={bi(
                  "Chưa thể gửi thư từ hộp thư này. Hãy triển khai Worker node độc lập kèm khóa truy cập (access key) trước.",
                  "Sending is not enabled yet. Deploy your standalone Worker node with an access key first.",
                )}
              />
            ) : null}
            {composeErr ? <ErrorBanner message={composeErr} /> : null}

            <div className="field">
              <label htmlFor="byoc-compose-from">{t("composer.from")}</label>
              <select
                id="byoc-compose-from"
                value={compose.from}
                disabled={composeBusy || fromOptions.length === 0}
                onChange={(e) => setCompose((prev) => ({ ...prev, from: e.target.value }))}
              >
                {fromOptions.length === 0 ? (
                  <option value="">{primaryAddr}</option>
                ) : (
                  fromOptions.map((addr) => (
                    <option key={addr} value={addr}>
                      {addr}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="field">
              <div className="row spread">
                <label
                  htmlFor="byoc-compose-to"
                  style={{ fontSize: 13.5, fontWeight: 650, color: "var(--text)" }}
                >
                  {t("composer.to")}
                </label>
                <button
                  type="button"
                  className="ghost small"
                  style={{ minHeight: 28, padding: "0 10px", fontSize: 12 }}
                  onClick={() => setCompose((prev) => ({ ...prev, showCcBcc: !prev.showCcBcc }))}
                >
                  {t("composer.ccBcc")}
                </button>
              </div>
              <input
                id="byoc-compose-to"
                type="text"
                placeholder="alice@example.com, bob@example.com"
                value={compose.to}
                disabled={composeBusy}
                onChange={(e) => setCompose((prev) => ({ ...prev, to: e.target.value }))}
                required
              />
            </div>

            {compose.showCcBcc ? (
              <>
                <div className="field">
                  <label htmlFor="byoc-compose-cc">{t("composer.cc")}</label>
                  <input
                    id="byoc-compose-cc"
                    type="text"
                    placeholder="cc@example.com"
                    value={compose.cc}
                    disabled={composeBusy}
                    onChange={(e) => setCompose((prev) => ({ ...prev, cc: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label htmlFor="byoc-compose-bcc">{t("composer.bcc")}</label>
                  <input
                    id="byoc-compose-bcc"
                    type="text"
                    placeholder="bcc@example.com"
                    value={compose.bcc}
                    disabled={composeBusy}
                    onChange={(e) => setCompose((prev) => ({ ...prev, bcc: e.target.value }))}
                  />
                </div>
              </>
            ) : null}

            <div className="field">
              <label htmlFor="byoc-compose-subject">{t("composer.subject")}</label>
              <input
                id="byoc-compose-subject"
                type="text"
                value={compose.subject}
                disabled={composeBusy}
                onChange={(e) => setCompose((prev) => ({ ...prev, subject: e.target.value }))}
              />
            </div>

            <div className="field">
              <label htmlFor="byoc-compose-body">{t("composer.body")}</label>
              <textarea
                id="byoc-compose-body"
                rows={8}
                placeholder={t("composer.bodyHint")}
                value={compose.body}
                disabled={composeBusy}
                onChange={(e) => setCompose((prev) => ({ ...prev, body: e.target.value }))}
              />
            </div>

            <div className="row-end" style={{ marginTop: 4 }}>
              <button type="button" className="ghost" onClick={closeComposeModal}>
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="primary"
                disabled={composeBusy || !meta.canSend || !compose.from || !compose.to.trim()}
              >
                <IconSent size={15} />
                <span>{composeBusy ? t("composer.sending") : t("composer.send")}</span>
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* Create & Manage Domain Aliases Modal */}
      {aliasModalOpen ? (
        <Modal title={t("byocmail.aliasesHeading")} onClose={closeAliasModal}>
          <form onSubmit={(e) => void handleCreateAlias(e)} className="stack" style={{ gap: 12 }}>
            <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
              {t("byocmail.aliasHint")}
            </p>
            <div className="prefix-input-group">
              <input
                type="text"
                placeholder={t("byocmail.aliasPlaceholder")}
                value={newAliasLocal}
                onChange={(e) => setNewAliasLocal(e.target.value)}
                required
              />
              {availableDomains.length > 1 ? (
                <select
                  className="prefix-input-suffix"
                  aria-label={t("aliases.domain")}
                  value={effectiveAliasDomain}
                  onChange={(e) => setNewAliasDomain(e.target.value)}
                  style={{
                    width: "auto",
                    minWidth: 140,
                    minHeight: 48,
                    padding: "0 12px",
                    border: 0,
                    borderLeft: "1px solid var(--border-soft)",
                    borderRadius: 0,
                  }}
                >
                  {availableDomains.map((d) => (
                    <option key={d} value={d}>
                      @{d}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="prefix-input-suffix">@{effectiveAliasDomain}</span>
              )}
            </div>
            <input
              type="text"
              placeholder={t("byocmail.aliasLabelPlaceholder")}
              value={newAliasLabel}
              onChange={(e) => setNewAliasLabel(e.target.value)}
            />
            {aliasErr ? <ErrorBanner message={aliasErr} /> : null}
            <div className="row-end">
              <button
                type="submit"
                className="primary small"
                disabled={aliasBusy || !newAliasLocal.trim()}
              >
                <IconAlias size={15} />
                <span>{aliasBusy ? t("common.working") : t("byocmail.aliasCreateSubmit")}</span>
              </button>
            </div>
          </form>

          <hr style={{ borderTop: "1px solid var(--border-soft)", margin: "18px 0 14px" }} />

          <div className="stack" style={{ gap: 10 }}>
            <div className="row spread">
              <b style={{ fontSize: 14 }}>{t("byocmail.aliasesHeading")}</b>
              <span className="pill">{aliases.length}</span>
            </div>

            {aliases.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                {t("aliases.emptyTitle")}
              </p>
            ) : (
              <div className="stack" style={{ gap: 8 }}>
                {aliases.map((al) => {
                  const paused = al.status === "PAUSED";
                  const rowBusy = aliasRowBusy === al.address;
                  const isEditing = editingAlias === al.address;
                  return (
                    <div
                      key={al.address}
                      className="stack"
                      style={{
                        gap: 8,
                        padding: "10px 12px",
                        borderRadius: "var(--radius)",
                        border: "1px solid var(--border-soft)",
                        background: "var(--sunken)",
                      }}
                    >
                      <div className="row spread wrap" style={{ gap: 6 }}>
                        <div className="row" style={{ gap: 8, minWidth: 0 }}>
                          <span
                            className="mono"
                            style={{
                              fontSize: 13,
                              fontWeight: 650,
                              overflowWrap: "anywhere",
                              opacity: paused ? 0.6 : 1,
                            }}
                          >
                            {al.address}
                          </span>
                          {paused ? (
                            <span
                              className="pill neutral"
                              style={{ fontSize: 10.5, padding: "1px 7px" }}
                            >
                              {t("rule.paused")}
                            </span>
                          ) : null}
                        </div>
                        <CopyButton text={al.address} small />
                      </div>

                      {isEditing ? (
                        <div className="row wrap" style={{ gap: 6 }}>
                          <input
                            type="text"
                            aria-label={t("alias.label")}
                            placeholder={t("byocmail.aliasLabelPlaceholder")}
                            value={editingAliasLabel}
                            disabled={rowBusy}
                            onChange={(e) => setEditingAliasLabel(e.target.value)}
                            style={{ flex: "1 1 160px", minHeight: 36 }}
                          />
                          <button
                            type="button"
                            className="primary small"
                            disabled={rowBusy}
                            onClick={() => void handleSaveAliasLabel(al.address)}
                          >
                            {t("common.save")}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={rowBusy}
                            onClick={() => {
                              setEditingAlias(null);
                              setEditingAliasLabel("");
                            }}
                          >
                            {t("common.cancel")}
                          </button>
                        </div>
                      ) : (
                        <div className="row spread wrap" style={{ gap: 6 }}>
                          <span className="faint" style={{ fontSize: 12.5 }}>
                            {al.label || t("aliases.noLabel")}
                          </span>
                          <div className="row wrap" style={{ gap: 4 }}>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={rowBusy}
                              onClick={() => {
                                setEditingAlias(al.address);
                                setEditingAliasLabel(al.label ?? "");
                              }}
                            >
                              {bi("Đổi nhãn", "Rename")}
                            </button>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={rowBusy}
                              onClick={() => void handleToggleAliasStatus(al)}
                            >
                              {paused ? t("rule.resume") : t("rule.pause")}
                            </button>
                            <button
                              type="button"
                              className="danger small"
                              disabled={rowBusy}
                              onClick={() =>
                                setConfirmState({ kind: "deleteAlias", address: al.address })
                              }
                            >
                              {t("common.delete")}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="row-end" style={{ marginTop: 4 }}>
              <button type="button" className="ghost" onClick={closeAliasModal}>
                {t("common.close")}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}

      {/* Unified Destructive Confirmation Dialog */}
      {confirmState ? (
        <ConfirmDialog
          title={
            confirmState.kind === "deleteMessage"
              ? t("msg.deleteTitle")
              : confirmState.kind === "bulkDelete"
                ? t("bulk.deleteTitle", { n: confirmState.count })
                : confirmState.kind === "emptyTrash"
                  ? t("trash.emptyTitle")
                  : t("aliases.deleteTitle")
          }
          description={
            confirmState.kind === "deleteMessage"
              ? `${confirmState.subject} - ${t("msg.deleteBody")}`
              : confirmState.kind === "bulkDelete"
                ? t("bulk.deleteBody")
                : confirmState.kind === "emptyTrash"
                  ? t("trash.emptyBody")
                  : t("aliases.deleteBody", { address: confirmState.address })
          }
          confirmLabel={
            confirmState.kind === "deleteMessage"
              ? t("msg.deleteConfirm")
              : confirmState.kind === "bulkDelete"
                ? t("bulk.deleteConfirm", { n: confirmState.count })
                : confirmState.kind === "emptyTrash"
                  ? t("trash.emptyConfirm")
                  : t("aliases.deleteConfirm")
          }
          onClose={closeConfirmDialog}
          onConfirm={() => {
            const target = confirmState;
            setConfirmState(null);
            if (target.kind === "deleteMessage") {
              void deleteForever(target.id);
            } else if (target.kind === "bulkDelete") {
              void runBulkAction("delete");
            } else if (target.kind === "emptyTrash") {
              void handleEmptyTrash();
            } else {
              void handleDeleteAlias(target.address);
            }
          }}
        />
      ) : null}
    </>
  );
}
