import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AiGenerationOutcome,
  ByocAliasCount,
  ByocAssignment,
  ByocBulkMessagesInput,
  ByocInternalNote,
  ByocMailboxAlias,
  ByocMailboxAttachment,
  ByocMailboxCounts,
  ByocMailboxDomainStat,
  ByocMailboxMessage,
  ByocPatchMessageInput,
  MessageAiDecision,
  SaasSessionView,
  SmartReplyOption,
} from "@mailvault/shared";
import { api, ApiClientError } from "../lib/api";
import { MQ_BELOW_DESKTOP, MQ_MOBILE, MQ_SPLIT_PANE } from "../lib/breakpoints";
import { copyText } from "../lib/clipboard";
import { useComposeDock } from "../lib/composeDock";
import { domainHueClass } from "../lib/domainIdentity";
import { parseEntitlementError } from "../lib/entitlementError";
import { formatBytes, fullTime } from "../lib/format";
import { lang, t, useLang } from "../lib/i18n";
import {
  buildFolderHref,
  extractDomainFromAddress,
  notifyByocRailRefresh,
  type NormalizedMailboxItem,
} from "../lib/mail-adapter";
import { Link, navigate, useRoute } from "../lib/router";
import { theme } from "../lib/theme";
import { useMediaQuery } from "../lib/useMediaQuery";
import {
  IconAlias,
  IconArchive,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconCloud,
  IconCompose,
  IconFilter,
  IconInbox,
  IconMailCheck,
  IconMoon,
  IconMoreHorizontal,
  IconPaperclip,
  IconRefresh,
  IconReply,
  IconSearch,
  IconSent,
  IconShieldAlert,
  IconShieldCheck,
  IconSparkles,
  IconStar,
  IconSun,
  IconTrash,
  IconUsers,
} from "../components/Icons";
import { MessageHtml } from "../components/MessageHtml";
import { MailboxSwitcherBar } from "../components/mail/MailboxSwitcherBar";
import { ReaderIdentity } from "../components/mail/ReaderIdentity";
import {
  AiButton,
  BottomSheet,
  ConfirmDialog,
  CopyButton,
  EntitlementErrorBanner,
  ErrorBanner,
  Loading,
  Menu,
  Modal,
  SkeletonList,
  type MenuItem,
} from "../components/ui";

export type ByocFolder = "inbox" | "unread" | "starred" | "sent" | "archived" | "spam" | "trash";
export type { ByocMailboxCounts } from "@mailvault/shared";

export interface ByocSyncPayload {
  counts?: ByocMailboxCounts;
  mailboxes?: ByocMailboxDomainStat[];
  aliasCounts?: ByocAliasCount[];
  aliasPage?: Awaited<ReturnType<typeof api.byocListAliases>>;
  meta?: {
    primaryDomain?: string | null;
    nodeUrl?: string | null;
    canSend?: boolean;
  };
}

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
const RASTER_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;
const TEXT_RE = /^(text\/|application\/json|application\/xml|message\/rfc822)/i;
const TEXT_EXT_RE = /\.(txt|md|csv|json|xml|log|eml|ics|vcf)$/i;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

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

function isAuthenticatedVerdict(verdict: string | null | undefined): boolean {
  const v = (verdict ?? "").toUpperCase();
  return v === "PASS" || v === "TRUSTED";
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

function ByocAttachmentPreviewModal({
  messageId,
  attachment,
  onClose,
}: {
  messageId: string;
  attachment: ByocMailboxAttachment;
  onClose: () => void;
}) {
  const mime = (attachment.contentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const withinLimit = attachment.size <= MAX_PREVIEW_BYTES;
  const isImage = withinLimit && RASTER_RE.test(mime);
  const isPdf = withinLimit && (mime === "application/pdf" || /\.pdf$/i.test(attachment.filename));
  const isText = withinLimit && (TEXT_RE.test(mime) || TEXT_EXT_RE.test(attachment.filename));

  const [loading, setLoading] = useState(isPdf || isText);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isPdf && !isText) return;
    let active = true;
    let createdBlobUrl: string | null = null;
    setLoading(true);
    setError(null);
    const href = api.byocAttachmentInlineHref(messageId, attachment.id);

    void fetch(href)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (isPdf) {
          const buf = await res.arrayBuffer();
          if (!active) return;
          const header = new TextDecoder("ascii").decode(
            new Uint8Array(buf, 0, Math.min(5, buf.byteLength)),
          );
          if (header !== "%PDF-") {
            throw new Error(t("msg.previewUnsupported"));
          }
          createdBlobUrl = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }));
          setPdfUrl(createdBlobUrl);
        } else {
          const txt = await res.text();
          if (active) setTextContent(txt.slice(0, 120_000));
        }
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : t("common.error"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [messageId, attachment.id, isPdf, isText]);

  const inlineUrl = api.byocAttachmentInlineHref(messageId, attachment.id);
  const downloadUrl = api.byocAttachmentHref(messageId, attachment.id);

  return (
    <Modal title={t("msg.previewTitle", { name: attachment.filename })} onClose={onClose}>
      <div className="stack" style={{ gap: 12 }}>
        {loading ? <Loading /> : null}
        {error ? <ErrorBanner message={error} /> : null}

        {isImage ? (
          <div style={{ textAlign: "center", overflow: "auto", maxHeight: "70dvh" }}>
            <img
              src={inlineUrl}
              alt={attachment.filename}
              style={{ maxWidth: "100%", height: "auto", borderRadius: 8 }}
            />
          </div>
        ) : isPdf && pdfUrl ? (
          <object
            className="preview-frame"
            data={pdfUrl}
            type="application/pdf"
            aria-label={attachment.filename}
          >
            <p className="muted">{t("msg.previewUnsupported")}</p>
          </object>
        ) : isText && textContent !== null ? (
          <pre
            className="text-plain"
            style={{ maxHeight: "65dvh", overflow: "auto", margin: 0, whiteSpace: "pre-wrap" }}
          >
            {textContent}
          </pre>
        ) : !loading && !error ? (
          <p className="muted">{t("msg.previewUnsupported")}</p>
        ) : null}

        <div className="row-end">
          <a className="btn small primary" href={downloadUrl} download={attachment.filename}>
            {t("msg.download")}
          </a>
          <button type="button" className="small" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function ByocMailbox({
  session,
  folder,
  domainFilter,
  aliasFilter,
  searchQuery,
  mailboxes = [],
  aliasPage,
  onSyncState,
  onSwitchWorkspace,
}: {
  session: SaasSessionView | null;
  folder: ByocFolder;
  domainFilter?: string;
  aliasFilter?: string;
  searchQuery: string;
  mailboxes?: NormalizedMailboxItem[];
  aliasPage: Awaited<ReturnType<typeof api.byocListAliases>>;
  onSyncState?: (payload: ByocSyncPayload) => void;
  onSwitchWorkspace?: (workspaceId: string) => Promise<void>;
}) {
  useLang();
  const { query } = useRoute();
  const { openCompose, outbox } = useComposeDock();
  const isMobile = useMediaQuery(MQ_MOBILE);
  const belowDesktop = useMediaQuery(MQ_BELOW_DESKTOP);
  const isNarrowSplit = !useMediaQuery(MQ_SPLIT_PANE);

  const byoc = session?.byoc ?? null;
  const d1Ready = Boolean(byoc?.d1DatabaseId);
  const hasManagedToken = Boolean(byoc?.hasStoredToken);
  const isManagedMode = byoc?.storageMode === "MANAGED";
  const openParam = query.get("open") ?? null;
  const searchString = query.toString();

  const [items, setItems] = useState<ByocMailboxMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [counts, setCounts] = useState<ByocMailboxCounts>(EMPTY_COUNTS);
  const [meta, setMeta] = useState<ByocListMeta>(EMPTY_META);
  const { items: aliases, total: aliasTotal, domains: aliasDomains } = aliasPage;
  const [aliasLoading, setAliasLoading] = useState(false);
  const [threaded, setThreaded] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [entitlementErr, setEntitlementErr] = useState<unknown>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [markingAllRead, setMarkingAllRead] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(openParam);
  const lastRow = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!isNarrowSplit) return;
    if (selectedId) window.scrollTo(0, 0);
    else if (lastRow.current?.isConnected) {
      lastRow.current.focus({ preventScroll: true });
      lastRow.current.scrollIntoView({ block: "center" });
      lastRow.current = null;
    }
  }, [isNarrowSplit, selectedId]);
  const [detail, setDetail] = useState<ByocMailboxMessage | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const [lastRemoteImages, setLastRemoteImages] = useState(false);
  const [revealSpoofed, setRevealSpoofed] = useState(false);
  const [showPlainText, setShowPlainText] = useState(false);
  const [darkCanvas, setDarkCanvas] = useState(() => theme() === "graphite");
  const [authExpanded, setAuthExpanded] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<ByocMailboxAttachment | null>(null);

  // Mobile sheets
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  // Dual-Brain AI
  const [aiBusy, setAiBusy] = useState(false);
  const [aiSummary, setAiSummary] = useState<{
    summary: string;
    keyPoints: string[];
    actionItems: string[];
    provider: string;
  } | null>(null);
  const [smartReplyBusy, setSmartReplyBusy] = useState(false);
  const [smartReplies, setSmartReplies] = useState<
    AiGenerationOutcome<{ replies: SmartReplyOption[] }> | null
  >(null);
  const [analyzeBusy, setAnalyzeBusy] = useState(false);
  const [aiDecision, setAiDecision] = useState<MessageAiDecision | null>(null);

  // Shared Inbox Team & Notes
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamLoading, setTeamLoading] = useState(false);
  const [teamBusy, setTeamBusy] = useState(false);
  const [assignment, setAssignment] = useState<ByocAssignment | null>(null);
  const [assigneeInput, setAssigneeInput] = useState("");
  const [ticketStatus, setTicketStatus] = useState<ByocAssignment["status"]>("OPEN");
  const [notes, setNotes] = useState<ByocInternalNote[]>([]);
  const [noteDraft, setNoteDraft] = useState("");

  const [toast, setToast] = useState<ToastState | null>(null);
  const [sendingTest, setSendingTest] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Alias manager modal
  const [aliasModalOpen, setAliasModalOpen] = useState(false);
  const [newAliasLocal, setNewAliasLocal] = useState("");
  const [newAliasDomain, setNewAliasDomain] = useState("");
  const [newAliasLabel, setNewAliasLabel] = useState("");
  const [newAliasFromName, setNewAliasFromName] = useState("");
  const [newAliasSignature, setNewAliasSignature] = useState("");
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasErr, setAliasErr] = useState<unknown>(null);
  const [aliasRowBusy, setAliasRowBusy] = useState<string | null>(null);
  const [editingAlias, setEditingAlias] = useState<string | null>(null);
  const [editingAliasLabel, setEditingAliasLabel] = useState("");
  const [editingAliasFromName, setEditingAliasFromName] = useState("");
  const [editingAliasSignature, setEditingAliasSignature] = useState("");

  const [confirmState, setConfirmState] = useState<ConfirmState>(null);

  const listRequest = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const hasLoadedMoreRef = useRef(false);
  const countsRef = useRef<ByocMailboxCounts>(EMPTY_COUNTS);
  const itemsRef = useRef<ByocMailboxMessage[]>([]);
  const detailRef = useRef<ByocMailboxMessage | null>(null);
  const confirmOpenRef = useRef(false);
  const touchSwipeRef = useRef<{ id: string; x: number; y: number } | null>(null);

  const timersRef = useRef<Set<number>>(new Set());
  const copyTimerRef = useRef<number | null>(null);
  const onSyncStateRef = useRef(onSyncState);
  onSyncStateRef.current = onSyncState;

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

  const setOpenQuery = useCallback(
    (id: string | null) => {
      const sp = new URLSearchParams(searchString);
      if (id) sp.set("open", id);
      else sp.delete("open");
      const next = sp.toString();
      navigate(next ? `/inbox?${next}` : "/inbox", true);
    },
    [searchString],
  );

  const updateCounts = useCallback((next: ByocMailboxCounts) => {
    countsRef.current = next;
    setCounts(next);
    onSyncStateRef.current?.({ counts: next });
  }, []);

  function updateAliases(items: ByocMailboxAlias[], total = aliasTotal) {
    onSyncStateRef.current?.({ aliasPage: { ...aliasPage, items, total } });
  }

  const reportError = useCallback((err: unknown, fallback?: string) => {
    if (parseEntitlementError(err)) {
      setEntitlementErr(err);
      return;
    }
    setToast({
      tone: "error",
      text: err instanceof ApiClientError ? err.message : fallback ?? t("common.error"),
    });
  }, []);

  const availableDomains = useMemo(() => {
    const set = new Set<string>();
    const add = (d: string | null | undefined) => {
      const clean = d?.trim().toLowerCase();
      if (clean) set.add(clean);
    };
    if (domainFilter) add(domainFilter);
    add(meta.primaryDomain);
    add(byoc?.primaryDomain);
    for (const d of meta.domains) add(d);
    for (const d of aliasDomains) add(d);
    for (const m of mailboxes) add(m.name);
    return Array.from(set);
  }, [domainFilter, meta.primaryDomain, meta.domains, aliasDomains, byoc?.primaryDomain, mailboxes]);

  const loadList = useCallback(
    async (opts?: { silent?: boolean; resetPages?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const resetPages = Boolean(opts?.resetPages);
      if (!d1Ready || !hasManagedToken) {
        setLoading(false);
        return;
      }
      if (silent && !resetPages && listRequest.current) return;
      listRequest.current?.abort();
      const controller = new AbortController();
      listRequest.current = controller;
      setLoadingMore(false);
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const msgRes = await api.byocListMessages(
          {
            folder,
            q: searchQuery.trim() || undefined,
            domain: domainFilter,
            alias: aliasFilter,
            threaded,
            limit: PAGE_LIMIT,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;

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

        countsRef.current = msgRes.counts;
        setCounts(msgRes.counts);
        setMeta(msgRes.meta);
        onSyncStateRef.current?.({
          counts: msgRes.counts,
          mailboxes: msgRes.mailboxes,
          aliasCounts: msgRes.aliasCounts,
          meta: {
            primaryDomain: msgRes.meta.primaryDomain,
            nodeUrl: msgRes.meta.nodeUrl,
            canSend: msgRes.meta.canSend,
          },
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!silent) {
          setError(err instanceof ApiClientError ? err.message : t("common.error"));
        }
      } finally {
        if (!controller.signal.aborted) {
          listRequest.current = null;
          setLoading(false);
        }
      }
    },
    [d1Ready, hasManagedToken, folder, searchQuery, domainFilter, aliasFilter, threaded],
  );

  // Reset per-folder selection and reader state when scope changes (unless URL specifies open)
  useEffect(() => {
    setSelectedIds(new Set());
    if (!openParam) {
      detailSeqRef.current += 1;
      detailRef.current = null;
      setSelectedId(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setAiBusy(false);
      setSmartReplyBusy(false);
      setAnalyzeBusy(false);
      setAiSummary(null);
      setSmartReplies(null);
      setAiDecision(null);
      setTeamOpen(false);
      setRevealSpoofed(false);
      setAllowRemoteImages(false);
      setAuthExpanded(false);
      setShowPlainText(false);
    }
  }, [folder, searchQuery, domainFilter, aliasFilter, openParam]);

  const loadListRef = useRef(loadList);
  useEffect(() => {
    loadListRef.current = loadList;
    setNextCursor(null);
    hasLoadedMoreRef.current = false;
    void loadList();
    return () => {
      listRequest.current?.abort();
      listRequest.current = null;
    };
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
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setLoadingMore(true);
    try {
      const res = await api.byocListMessages(
        {
          folder,
          q: searchQuery.trim() || undefined,
          domain: domainFilter,
          alias: aliasFilter,
          threaded,
          limit: PAGE_LIMIT,
          cursor: nextCursor,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setItems((prev) => mergeUniqueById(prev, res.items));
      setNextCursor(res.nextCursor);
      hasLoadedMoreRef.current = true;
      updateCounts(res.counts);
    } catch (err) {
      if (controller.signal.aborted) return;
      reportError(err);
    } finally {
      if (!controller.signal.aborted) {
        listRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [
    nextCursor,
    loadingMore,
    loading,
    d1Ready,
    hasManagedToken,
    folder,
    searchQuery,
    domainFilter,
    aliasFilter,
    threaded,
    updateCounts,
    reportError,
  ]);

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
    setEditingAliasFromName("");
    setEditingAliasSignature("");
    setNewAliasDomain(domainFilter?.toLowerCase() || availableDomains[0] || "");
    setAliasModalOpen(true);
  }, [availableDomains, domainFilter]);

  const launchCompose = useCallback(
    (opts: {
      mode: "new" | "reply" | "replyAll" | "forward";
      message?: ByocMailboxMessage;
      draftText?: string;
    }) => {
      const scopedFrom = aliasFilter?.toLowerCase() || (domainFilter
        ? aliases.find((a) => a.status === "ACTIVE" && a.address.endsWith(`@${domainFilter.toLowerCase()}`))?.address
        : outbox?.aliases[0]?.address);

      const aliasFromNameFor = (addr: string) =>
        aliases.find((a) => a.address.toLowerCase() === addr.toLowerCase())?.fromName ??
        session?.user?.displayName ??
        undefined;

      const onSentCallback = () => {
        setToast({
          tone: "ok",
          text:
            opts.mode === "reply" || opts.mode === "replyAll"
              ? t("msg.replySent")
              : opts.mode === "forward"
                ? t("msg.forwardSent")
                : bi("Đã tiếp nhận thư. Xem trạng thái trong Thư đã gửi.", "Accepted. Check Sent for delivery status."),
        });
        void loadListRef.current({ silent: true, resetPages: true });
        notifyByocRailRefresh();
      };

      if (opts.mode === "new" || !opts.message) {
        openCompose({
          initialFrom: scopedFrom || undefined,
          initialFromName: scopedFrom ? aliasFromNameFor(scopedFrom) : undefined,
          onByocSent: onSentCallback,
        });
        return;
      }

      const msg = opts.message;
      const draftContext = `${opts.mode}:${msg.id}`;
      const isOut = msg.direction === "OUT";
      const preferredFrom = isOut ? extractEmail(msg.sender) : extractEmail(msg.recipient);
      const from = preferredFrom || scopedFrom;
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
        openCompose({
          draftContext,
          initialFrom: from || undefined,
          initialFromName: from ? aliasFromNameFor(from) : undefined,
          initialSubject: subject,
          initialBody: `\n\n${fwdHeader}\n\n${rawBody}`,
          onByocSent: onSentCallback,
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
      const quoted = `${t("composer.quotedFrom", { when, who })}:\n${quoteBody(rawBody)}`;
      const body = opts.draftText ? `${opts.draftText}\n\n${quoted}` : `\n\n${quoted}`;

      openCompose({
        draftContext,
        initialFrom: from || undefined,
        initialFromName: from ? aliasFromNameFor(from) : undefined,
        initialTo: toAddr,
        initialCc: extraCc.join(", ") || undefined,
        initialSubject: subject,
        initialBody: body,
        inReplyTo: msg.messageIdHeader ?? undefined,
        references: refs.length > 0 ? refs : undefined,
        onByocSent: onSentCallback,
      });
    },
    [aliasFilter, domainFilter, outbox, aliases, session?.user?.displayName, openCompose],
  );

  const handleSendTest = useCallback(async () => {
    setSendingTest(true);
    setToast(null);
    setEntitlementErr(null);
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
      reportError(err);
    } finally {
      setSendingTest(false);
    }
  }, [reportError, scheduleTimer]);

  const handleMarkAllRead = useCallback(async () => {
    setMarkingAllRead(true);
    try {
      const res = await api.byocMarkAllRead({
        ...(domainFilter ? { domain: domainFilter } : {}),
        ...(aliasFilter ? { alias: aliasFilter } : {}),
      });
      setToast({
        tone: "ok",
        text: t("byocmail.markedAllRead", { n: res.affected }),
      });
      await loadListRef.current({ silent: true, resetPages: true });
      notifyByocRailRefresh();
    } catch (err) {
      reportError(err);
    } finally {
      setMarkingAllRead(false);
    }
  }, [domainFilter, aliasFilter, reportError]);

  const closeAliasModal = useCallback(() => {
    if (confirmOpenRef.current) return;
    setAliasModalOpen(false);
    setAliasErr(null);
    setEditingAlias(null);
  }, []);

  const closeConfirmDialog = useCallback(() => {
    setConfirmState(null);
  }, []);

  const clearReader = useCallback(
    (syncUrl = true) => {
      detailSeqRef.current += 1;
      detailRef.current = null;
      setSelectedId(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setAiBusy(false);
      setSmartReplyBusy(false);
      setAnalyzeBusy(false);
      setAiSummary(null);
      setSmartReplies(null);
      setAiDecision(null);
      setTeamOpen(false);
      setMobileMoreOpen(false);
      setAuthExpanded(false);
      if (syncUrl) setOpenQuery(null);
    },
    [setOpenQuery],
  );

  const openMessage = useCallback(
    async (id: string, opts?: { remoteImages?: boolean; syncUrl?: boolean }) => {
      const remoteImages = Boolean(opts?.remoteImages);
      const syncUrl = opts?.syncUrl !== false;
      const seq = ++detailSeqRef.current;
      const existing = itemsRef.current.find((m) => m.id === id) ?? null;
      const existingThread = detailRef.current?.thread?.find((th) => th.id === id) ?? null;
      const wasUnread = existing ? !existing.isRead : existingThread ? !existingThread.isRead : false;

      setSelectedId(id);
      if (syncUrl && openParam !== id) setOpenQuery(id);
      setDetailLoading(true);
      setDetailError(null);
      setEntitlementErr(null);
      setAiBusy(false);
      setSmartReplyBusy(false);
      setAnalyzeBusy(false);
      setAiSummary(null);
      setSmartReplies(null);
      setTeamOpen(false);
      setMobileMoreOpen(false);
      setAllowRemoteImages(remoteImages);
      setLastRemoteImages(remoteImages);
      setAuthExpanded(false);
      if (detailRef.current?.id !== id) {
        detailRef.current = null;
        setDetail(null);
        setRevealSpoofed(false);
        setShowPlainText(false);
        setAiDecision(existing?.aiDecision ?? null);
      }
      try {
        const msg = await api.byocGetMessage(id, { remoteImages });
        if (seq !== detailSeqRef.current) return;
        detailRef.current = msg;
        setDetail(msg);
        setAiDecision(msg.aiDecision ?? null);
        if (msg.assignment) {
          setAssignment(msg.assignment);
          setAssigneeInput(msg.assignment.assigneeEmail ?? "");
          setTicketStatus(msg.assignment.status);
        } else {
          setAssignment(null);
          setAssigneeInput("");
          setTicketStatus("OPEN");
        }
        if (msg.notes) setNotes(msg.notes);
        else setNotes([]);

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
          notifyByocRailRefresh();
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
    [folder, openParam, setOpenQuery, updateCounts],
  );

  // Sync URL `?open=<id>` changes (e.g., from CommandPalette or browser back/forward)
  const openMessageRef = useRef(openMessage);
  openMessageRef.current = openMessage;
  useEffect(() => {
    if (!d1Ready || !hasManagedToken) return;
    if (openParam) {
      if (detailRef.current?.id !== openParam && selectedId !== openParam) {
        void openMessageRef.current(openParam, { syncUrl: false });
      } else if (!detailRef.current && selectedId === openParam && !detailLoading && !detailError) {
        void openMessageRef.current(openParam, { syncUrl: false });
      }
    } else if (selectedId !== null) {
      clearReader(false);
    }
  }, [openParam, d1Ready, hasManagedToken, selectedId, detailLoading, detailError, clearReader]);

  const patchSelected = useCallback(
    async (id: string, patch: ByocPatchMessageInput) => {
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
            clearReader(true);
          }
          await loadListRef.current({ silent: true, resetPages: true });
        } else if (detailRef.current?.id === id) {
          setDetail((d) => (d ? { ...d, ...patch } : d));
        }
        notifyByocRailRefresh();
      } catch (err) {
        reportError(err);
      }
    },
    [clearReader, folder, reportError, selectedId, updateCounts],
  );

  // Keyboard shortcuts (j/k/e/c/r/f/s/u/Esc)
  useEffect(() => {
    if (!d1Ready || !hasManagedToken) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (aliasModalOpen || confirmOpenRef.current || previewAttachment || mobileFilterOpen || mobileMoreOpen) {
        return;
      }
      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "c" && isManagedMode) {
        e.preventDefault();
        launchCompose({ mode: "new" });
        return;
      }
      if (key === "escape" && selectedId) {
        e.preventDefault();
        clearReader(true);
        return;
      }
      const list = itemsRef.current;
      if (list.length === 0) return;
      const curIdx = selectedId ? list.findIndex((m) => m.id === selectedId) : -1;

      if (key === "j" || key === "k") {
        e.preventDefault();
        const nextIdx =
          key === "j"
            ? curIdx < 0
              ? 0
              : Math.min(list.length - 1, curIdx + 1)
            : curIdx < 0
              ? 0
              : Math.max(0, curIdx - 1);
        const target = list[nextIdx];
        if (target) void openMessage(target.id);
        return;
      }

      const activeMsg = detailRef.current ?? (curIdx >= 0 ? list[curIdx] : null);
      if (!activeMsg) return;

      if (key === "e" && !activeMsg.trashed) {
        e.preventDefault();
        void patchSelected(activeMsg.id, { archived: !activeMsg.archived });
      } else if (key === "s") {
        e.preventDefault();
        void patchSelected(activeMsg.id, { starred: !activeMsg.starred });
      } else if (key === "u") {
        e.preventDefault();
        void patchSelected(activeMsg.id, { isRead: !activeMsg.isRead });
      } else if (key === "r" && detailRef.current) {
        e.preventDefault();
        launchCompose({ mode: "reply", message: detailRef.current });
      } else if (key === "f" && detailRef.current) {
        e.preventDefault();
        launchCompose({ mode: "forward", message: detailRef.current });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    d1Ready,
    hasManagedToken,
    aliasModalOpen,
    previewAttachment,
    mobileFilterOpen,
    mobileMoreOpen,
    isManagedMode,
    selectedId,
    launchCompose,
    clearReader,
    openMessage,
    patchSelected,
  ]);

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
        clearReader(true);
      }
      setToast({
        tone: "ok",
        text: bi("Đã xóa thư vĩnh viễn.", "Message deleted permanently."),
      });
      await loadListRef.current({ silent: true, resetPages: true });
      notifyByocRailRefresh();
    } catch (err) {
      reportError(err);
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
        clearReader(true);
      }
      updateCounts({ ...countsRef.current, trash: 0 });
      setToast({
        tone: "ok",
        text: bi(
          `Đã dọn sạch thùng rác (${res.deleted} thư).`,
          `Emptied Trash (${res.deleted} message(s)).`,
        ),
      });
      await loadListRef.current({ silent: true, resetPages: true });
      notifyByocRailRefresh();
    } catch (err) {
      reportError(err);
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
          clearReader(true);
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
      await loadListRef.current({ silent: true, resetPages: true });
      notifyByocRailRefresh();
    } catch (err) {
      reportError(err, t("bulk.failed"));
    } finally {
      setBulkBusy(false);
    }
  }

  async function runAiSummary(id: string) {
    const seq = detailSeqRef.current;
    setAiBusy(true);
    setEntitlementErr(null);
    try {
      const res = await api.byocSummarizeMessage(id, lang() === "en" ? "en" : "vi");
      if (seq !== detailSeqRef.current) return;
      setAiSummary({
        summary: res.data.summary,
        keyPoints: res.data.keyPoints,
        actionItems: res.data.actionItems,
        provider: `${res.provider} (${res.model})`,
      });
    } catch (err) {
      if (seq === detailSeqRef.current) reportError(err);
    } finally {
      if (seq === detailSeqRef.current) setAiBusy(false);
    }
  }

  async function runSmartReply(id: string) {
    const seq = detailSeqRef.current;
    setSmartReplyBusy(true);
    setEntitlementErr(null);
    try {
      const res = await api.byocSmartReply(id, { lang: lang() === "en" ? "en" : "vi" });
      if (seq !== detailSeqRef.current) return;
      setSmartReplies(res);
    } catch (err) {
      if (seq === detailSeqRef.current) reportError(err);
    } finally {
      if (seq === detailSeqRef.current) setSmartReplyBusy(false);
    }
  }

  async function runJevAnalyze(id: string) {
    const seq = detailSeqRef.current;
    setAnalyzeBusy(true);
    setEntitlementErr(null);
    try {
      const res = await api.byocAnalyze(id);
      if (seq !== detailSeqRef.current) return;
      setAiDecision(res.decision);
    } catch (err) {
      if (seq === detailSeqRef.current) reportError(err);
    } finally {
      if (seq === detailSeqRef.current) setAnalyzeBusy(false);
    }
  }

  async function toggleTeamPanel(id: string) {
    const nextOpen = !teamOpen;
    setTeamOpen(nextOpen);
    if (!nextOpen) return;
    setTeamLoading(true);
    setEntitlementErr(null);
    try {
      const [assignRes, notesRes] = await Promise.all([
        api.byocGetAssignment(id),
        api.byocListNotes(id),
      ]);
      setAssignment(assignRes.assignment);
      setAssigneeInput(assignRes.assignment?.assigneeEmail ?? "");
      setTicketStatus(assignRes.assignment?.status ?? "OPEN");
      setNotes(notesRes.items);
    } catch (err) {
      reportError(err);
    } finally {
      setTeamLoading(false);
    }
  }

  async function handleSaveAssignment(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    setTeamBusy(true);
    setEntitlementErr(null);
    try {
      const res = await api.byocSetAssignment(detail.id, {
        assigneeEmail: assigneeInput.trim() || null,
        status: ticketStatus,
      });
      setAssignment(res.assignment);
      setToast({ tone: "ok", text: bi("Đã lưu phân công.", "Assignment saved.") });
    } catch (err) {
      reportError(err);
    } finally {
      setTeamBusy(false);
    }
  }

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !noteDraft.trim()) return;
    setTeamBusy(true);
    setEntitlementErr(null);
    try {
      const res = await api.byocAddNote(detail.id, noteDraft.trim());
      setNotes((prev) => [...prev, res.note]);
      setNoteDraft("");
    } catch (err) {
      reportError(err);
    } finally {
      setTeamBusy(false);
    }
  }

  async function handleDeleteNote(noteId: string) {
    if (!detail) return;
    setTeamBusy(true);
    try {
      await api.byocDeleteNote(detail.id, noteId);
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
    } catch (err) {
      reportError(err);
    } finally {
      setTeamBusy(false);
    }
  }

  async function loadMoreAliases() {
    setAliasLoading(true);
    try {
      const page = await api.byocListAliases(aliases.at(-1)?.address);
      updateAliases([...aliases, ...page.items], page.total);
    } catch (error) {
      reportError(error);
    } finally {
      setAliasLoading(false);
    }
  }

  async function handleCreateAlias(e: React.FormEvent) {
    e.preventDefault();
    const local = newAliasLocal.trim().toLowerCase();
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
        ...(newAliasFromName.trim() ? { fromName: newAliasFromName.trim() } : {}),
        ...(newAliasSignature.trim() ? { signatureHtml: newAliasSignature.trim() } : {}),
      });
      setNewAliasLocal("");
      setNewAliasLabel("");
      setNewAliasFromName("");
      setNewAliasSignature("");
      setToast({ tone: "ok", text: t("byocmail.aliasCreated", { address: created.address }) });
      notifyByocRailRefresh();
      const page = await api.byocListAliases().catch(() => null);
      if (page) onSyncStateRef.current?.({ aliasPage: page });
      else setAliasErr(bi("Đã tạo bí danh. Tải lại để cập nhật danh sách.", "Alias created. Reload to update the list."));
    } catch (err) {
      setAliasErr(err instanceof ApiClientError && err.code === "ALIAS_EXISTS"
        ? bi("Bí danh đã tồn tại. Chọn Sửa để thay đổi.", "Alias already exists. Choose Edit to update it.")
        : err);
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
      notifyByocRailRefresh();
      setToast({
        tone: "ok",
        text:
          nextStatus === "PAUSED"
            ? bi(`Đã tạm dừng bí danh ${alias.address}.`, `Paused alias ${alias.address}.`)
            : bi(`Đã kích hoạt lại bí danh ${alias.address}.`, `Resumed alias ${alias.address}.`),
      });
    } catch (err) {
      setAliasErr(err);
    } finally {
      setAliasRowBusy(null);
    }
  }

  async function handleSaveAliasDetails(address: string) {
    const trimmedLabel = editingAliasLabel.trim();
    const trimmedFromName = editingAliasFromName.trim();
    const trimmedSignature = editingAliasSignature.trim();
    setAliasRowBusy(address);
    setAliasErr(null);
    try {
      await api.byocPatchAlias(address, {
        label: trimmedLabel || null,
        fromName: trimmedFromName || null,
        signatureHtml: trimmedSignature || null,
      });
      updateAliases(
        aliases.map((a) =>
          a.address === address
            ? {
                ...a,
                label: trimmedLabel || null,
                fromName: trimmedFromName || null,
                signatureHtml: trimmedSignature || null,
              }
            : a,
        ),
      );
      setEditingAlias(null);
      setEditingAliasLabel("");
      setEditingAliasFromName("");
      setEditingAliasSignature("");
      setToast({ tone: "ok", text: t("byocmail.aliasUpdated", { address }) });
      notifyByocRailRefresh();
    } catch (err) {
      setAliasErr(err);
    } finally {
      setAliasRowBusy(null);
    }
  }

  async function handleDeleteAlias(address: string) {
    setAliasRowBusy(address);
    setAliasErr(null);
    try {
      await api.byocDeleteAlias(address);
      updateAliases(
        aliases.filter((a) => a.address !== address),
        Math.max(0, aliasTotal - 1),
      );
      if (editingAlias === address) {
        setEditingAlias(null);
        setEditingAliasLabel("");
        setEditingAliasFromName("");
        setEditingAliasSignature("");
      }
      setToast({
        tone: "ok",
        text: bi(`Đã xóa bí danh ${address}.`, `Deleted alias ${address}.`),
      });
      notifyByocRailRefresh();
    } catch (err) {
      setAliasErr(err);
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
    meta.primaryAlias ??
    byoc?.primaryAlias ??
    `hello@${meta.primaryDomain ?? byoc?.primaryDomain ?? "yourdomain.com"}`;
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
  const detailAuthenticated = detail ? isAuthenticatedVerdict(detail.authVerdict) : false;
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

  const hasActiveFilter = folder === "unread" || threaded;

  const readerMoreItems: MenuItem[] = detail
    ? [
        {
          id: "reply-all",
          label: t("msg.replyAll"),
          onSelect: () => launchCompose({ mode: "replyAll", message: detail }),
        },
        {
          id: "forward",
          label: t("msg.forward"),
          onSelect: () => launchCompose({ mode: "forward", message: detail }),
        },
        {
          id: "smart-reply",
          label: t("ai.smartReplyBtn"),
          disabled: smartReplyBusy,
          onSelect: () => void runSmartReply(detail.id),
        },
        {
          id: "jev-triage",
          label: t("ai.analyzeBtn"),
          disabled: analyzeBusy,
          onSelect: () => void runJevAnalyze(detail.id),
        },
        {
          id: "team-notes",
          label: t("team.btn"),
          onSelect: () => void toggleTeamPanel(detail.id),
        },
        {
          id: "toggle-read",
          label: detail.isRead ? t("byocmail.markUnread") : t("msg.markRead"),
          onSelect: () => void patchSelected(detail.id, { isRead: !detail.isRead }),
        },
        {
          id: "summary",
          label: aiBusy ? t("byocmail.aiSummarizing") : t("ai.summarizeBtn"),
          disabled: aiBusy,
          onSelect: () => void runAiSummary(detail.id),
        },
        ...(isMobile ? [
          ...(detail.trashed ? [{
            id: "restore",
            label: t("byocmail.restore"),
            onSelect: () => void patchSelected(detail.id, { trashed: false }),
          }] : [
            {
              id: "archive",
              label: detail.archived ? t("byocmail.unarchive") : t("byocmail.archive"),
              onSelect: () => void patchSelected(detail.id, { archived: !detail.archived }),
            },
            {
              id: "trash",
              label: t("byocmail.moveToTrash"),
              onSelect: () => void patchSelected(detail.id, { trashed: true }),
            },
          ]),
        ] : []),
        ...(detail.isSpam
          ? [
              {
                id: "not-spam",
                label: t("msg.notSpam"),
                onSelect: () => void patchSelected(detail.id, { isSpam: false, archived: false }),
              },
            ]
          : !detail.trashed
            ? [
                {
                  id: "report-spam",
                  label: t("msg.reportSpam"),
                  onSelect: () => void patchSelected(detail.id, { isSpam: true }),
                },
              ]
            : []),
        ...(detail.trashed
          ? [
              {
                id: "delete-forever",
                label: t("byocmail.deleteForever"),
                danger: true,
                onSelect: () =>
                  setConfirmState({
                    kind: "deleteMessage",
                    id: detail.id,
                    subject: detail.subject || t("inbox.noSubject"),
                  }),
              },
            ]
          : []),
        ...(detail.rawKey
          ? [
              {
                id: "download-eml",
                label: t("msg.downloadEml"),
                onSelect: () => {
                  window.location.href = api.byocRawMessageHref(detail.id);
                },
              },
            ]
          : []),
      ]
    : [];

  const backToList = (
    <div className="reader-bar-left">
      <button
        type="button"
        className="icon-btn"
        aria-label={t("byocmail.backToList")}
        title={t("byocmail.backToList")}
        onClick={() => clearReader(true)}
      >
        <IconArrowLeft size={18} />
      </button>
    </div>
  );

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
        {/* LEFT PANE: Adaptive 1-Row Switcher + Message List */}
        <section className="byoc-list-pane" aria-label={t("byocmail.messagesLabel")}>
          <div className="byoc-list-toolbar">
            <div className="inbox-bar-left">
              <MailboxSwitcherBar
                mode="byoc"
                mailboxes={mailboxes}
                totalUnread={counts.unread}
                currentDomainKey={domainFilter}
                currentAliasKey={aliasFilter}
                currentSearch={searchString}
                addDomainHref="/onboarding?step=2&addDomain=1"
                manageDomainsHref="/console/byoc"
                workspaces={session?.workspaces}
                activeWorkspaceId={session?.workspace?.id}
                onSwitchWorkspace={onSwitchWorkspace}
                onNavigate={(href) => navigate(href)}
                onCopied={(address) =>
                  setToast({ tone: "ok", text: `${t("common.copied")}: ${address}` })
                }
                onCreateAlias={() => openAliasModal()}
              />
              {trimmedSearch && !belowDesktop ? (
                <span
                  className="pill accent"
                  title={trimmedSearch}
                  style={{ maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {trimmedSearch}
                </span>
              ) : null}
            </div>

            {belowDesktop || selectedId ? (
              <div className="inbox-bar-right">
                <button
                  type="button"
                  className={`inbox-filter-btn${hasActiveFilter ? " is-active" : ""}`}
                  aria-label={t("inbox.filterView")}
                  aria-expanded={mobileFilterOpen}
                  onClick={() => setMobileFilterOpen(true)}
                >
                  <IconFilter size={14} />
                  {!isMobile ? <span>{t("inbox.filterShort")}</span> : null}
                  {hasActiveFilter ? <span className="inbox-filter-dot" aria-hidden="true" /> : null}
                </button>
                {belowDesktop && isManagedMode && hasManagedToken ? (
                  <button
                    type="button"
                    className="primary byoc-compose"
                    aria-label={t("inbox.compose")}
                    onClick={() => launchCompose({ mode: "new" })}
                  >
                    <IconCompose size={18} />
                    {!isMobile ? <span>{t("inbox.compose")}</span> : null}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="inbox-bar-right">
                {folder === "inbox" || folder === "unread" ? (
                  <button
                    type="button"
                    className={folder === "unread" ? "tonal small" : "ghost small"}
                    aria-pressed={folder === "unread"}
                    onClick={() =>
                      navigate(
                        buildFolderHref("byoc", searchString, folder === "unread" ? "inbox" : "unread"),
                      )
                    }
                  >
                    {t("inbox.unreadOnly")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={threaded ? "tonal small" : "ghost small"}
                  aria-pressed={threaded}
                  onClick={() => setThreaded((v) => !v)}
                >
                  {t("inbox.threaded")}
                </button>
                {counts.unread > 0 && (folder === "inbox" || folder === "unread") ? (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={markingAllRead}
                    title={t("inbox.markAllRead")}
                    aria-label={t("inbox.markAllRead")}
                    onClick={() => void handleMarkAllRead()}
                  >
                    <IconMailCheck size={15} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ghost small"
                  title={t("byocmail.aliasesHeading")}
                  aria-label={t("byocmail.aliasesHeading")}
                  onClick={openAliasModal}
                >
                  <IconAlias size={15} />
                </button>
                {isManagedMode && folder === "inbox" ? (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={sendingTest}
                    title={t("byocmail.sendTestBtn")}
                    onClick={() => void handleSendTest()}
                  >
                    <IconSent size={14} />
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
                <span className="inbox-bar-count faint">{folderTotal}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t("common.refresh")}
                  title={t("common.refresh")}
                  onClick={() => void loadList()}
                >
                  <IconRefresh size={16} />
                </button>
              </div>
            )}
          </div>

          {!loading && !error && items.length > 0 && (!belowDesktop || someSelected) ? (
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
                {trimmedSearch && !belowDesktop ? (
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
                const initial = (
                  (isOut ? m.recipient : m.senderName || m.sender)[0] || "M"
                ).toUpperCase();
                const avClass = `byoc-av c${avatarColorIndex(seed)}`;
                const isSel = selectedId === m.id;
                const isChecked = selectedIds.has(m.id);
                const rowSpoofed = isSpoofedOrFail(m.authVerdict);
                const subjText = m.subject || t("inbox.noSubject");
                const rowDomain =
                  !domainFilter
                    ? m.mailboxDomain || extractDomainFromAddress(m.mailboxAddress || m.recipient)
                    : "";

                return (
                  <div
                    key={m.id}
                    className={`byoc-msg-row${!m.isRead ? " is-unread" : ""}${isSel ? " is-selected" : ""}`}
                    onTouchStart={(e) => {
                      const touch = e.touches[0];
                      if (touch) {
                        touchSwipeRef.current = { id: m.id, x: touch.clientX, y: touch.clientY };
                      }
                    }}
                    onTouchEnd={(e) => {
                      const start = touchSwipeRef.current;
                      touchSwipeRef.current = null;
                      const touch = e.changedTouches[0];
                      if (!start || start.id !== m.id || !touch) return;
                      const dx = touch.clientX - start.x;
                      const dy = touch.clientY - start.y;
                      if (Math.abs(dy) > 40) return;
                      if (dx < -72) {
                        if (m.trashed) void patchSelected(m.id, { trashed: false });
                        else void patchSelected(m.id, { archived: !m.archived });
                      } else if (dx > 72) {
                        void patchSelected(m.id, { isRead: !m.isRead });
                      }
                    }}
                  >
                    <label className="byoc-select">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelectRow(m.id)}
                        aria-label={t("inbox.selectRow", { subject: subjText })}
                      />
                      {belowDesktop ? (
                        <span className={avClass} aria-hidden="true">
                          {isChecked ? <IconCheck size={18} /> : initial}
                        </span>
                      ) : null}
                    </label>

                    <div className="byoc-msg-body-col">
                      <button
                        type="button"
                        className="byoc-msg-open"
                        aria-current={isSel ? "true" : undefined}
                        onClick={(event) => {
                          if (isNarrowSplit) lastRow.current = event.currentTarget;
                          void openMessage(m.id);
                        }}
                      >
                        {!belowDesktop ? <span className={avClass} aria-hidden="true">{initial}</span> : null}
                        <span className="byoc-msg-main">
                          <span className="byoc-msg-head-line">
                            <span className="byoc-msg-sender">{displayParty}</span>
                            {m.threadCount && m.threadCount > 1 ? (
                              <span className="msg-thread-count">{m.threadCount}</span>
                            ) : null}
                          </span>
                          <span className="byoc-msg-subj-line">
                            {rowDomain ? (
                              <span className={`msg-domain-chip ${domainHueClass(rowDomain)}`}>
                                {rowDomain}
                              </span>
                            ) : null}
                            <span className="byoc-msg-subj">{subjText}</span>
                          </span>
                          {!rowSpoofed && <span className="byoc-msg-prev">{m.preview}</span>}
                        </span>
                      </button>

                      {m.otpCode || m.hasAttachments || rowSpoofed ? (
                        <div className="byoc-msg-badges">
                          {!rowSpoofed && m.otpCode ? (
                            <button
                              type="button"
                              className={`msg-code${copiedKey === `otp-${m.id}` ? " is-copied" : ""}`}
                              aria-label={t("common.copyX", { what: `OTP ${m.otpCode}` })}
                              onClick={(e) => {
                                e.stopPropagation();
                                void copyValue(`otp-${m.id}`, m.otpCode!);
                              }}
                            >
                              {copiedKey === `otp-${m.id}` ? (
                                <>
                                  <IconCheck size={12} />
                                  <span>{t("common.copied")}</span>
                                </>
                              ) : (
                                `OTP: ${m.otpCode}`
                              )}
                            </button>
                          ) : null}
                          {m.hasAttachments ? (
                            <span className="msg-file" title={t("msg.attachments")}>
                              <IconPaperclip size={12} />
                            </span>
                          ) : null}
                          {rowSpoofed ? (
                            <span className="msg-warn">{t("inbox.spoofed")}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="byoc-msg-meta">
                      <span className="msg-time">{formatShortTime(m.receivedAt)}</span>
                      <button
                        type="button"
                        className={`icon-btn${m.starred ? " is-starred" : ""}`}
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
                <div className="pager" style={{ justifyContent: "center" }}>
                  <button
                    type="button"
                    className="tonal small"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                  >
                    {loadingMore ? t("common.loading") : bi("Tải thêm thư", "Load more")}
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </section>

        {/* RIGHT PANE: Flagship Mobile-First Reading View */}
        <section className="byoc-reader-pane" aria-label={t("byocmail.readerLabel")}>
          {!selectedId ? null : !detail ? (
            <>
              <div className="reader-bar byoc-reader-bar">{backToList}</div>
              {detailLoading ? <SkeletonList rows={4} /> : (
                <div className="byoc-reader-body">
                  <ErrorBanner message={detailError ?? t("common.error")} />
                  <div>
                    <button
                      type="button"
                      className="primary small"
                      onClick={() => void openMessage(selectedId, {
                        remoteImages: lastRemoteImages,
                        syncUrl: false,
                      })}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="reader-bar byoc-reader-bar">
                {backToList}
                <div className="reader-bar-actions">
                  <button
                    type="button"
                    className="small primary"
                    onClick={() => launchCompose({ mode: "reply", message: detail })}
                  >
                    <IconReply size={16} />
                    <span>{t("msg.reply")}</span>
                  </button>

                  {!detail.trashed && !isMobile ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={detail.archived ? t("byocmail.unarchive") : t("byocmail.archive")}
                      title={detail.archived ? t("byocmail.unarchive") : t("byocmail.archive")}
                      onClick={() =>
                        void patchSelected(detail.id, { archived: !detail.archived })
                      }
                    >
                      <IconArchive size={17} />
                    </button>
                  ) : null}

                  {detail.trashed && !isMobile ? (
                    <button
                      type="button"
                      className="small"
                      onClick={() => void patchSelected(detail.id, { trashed: false })}
                    >
                      {t("byocmail.restore")}
                    </button>
                  ) : !isMobile ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("byocmail.moveToTrash")}
                      title={t("byocmail.moveToTrash")}
                      onClick={() => void patchSelected(detail.id, { trashed: true })}
                    >
                      <IconTrash size={17} />
                    </button>
                  ) : null}

                  <button
                    type="button"
                    className={`icon-btn${detail.starred ? " is-starred" : ""}`}
                    aria-label={detail.starred ? t("msg.unstar") : t("msg.star")}
                    title={detail.starred ? t("msg.unstar") : t("msg.star")}
                    aria-pressed={detail.starred}
                    onClick={() => void patchSelected(detail.id, { starred: !detail.starred })}
                  >
                    <IconStar size={17} fill={detail.starred ? "currentColor" : "none"} />
                  </button>

                  {!isMobile ? (
                    <>
                      <AiButton
                        className="small"
                        disabled={aiBusy}
                        onClick={() => void runAiSummary(detail.id)}
                      >
                        <IconSparkles size={14} />
                        <span>{aiBusy ? t("byocmail.aiSummarizing") : t("ai.summarizeBtn")}</span>
                      </AiButton>
                      <Menu
                        ariaLabel={t("reader.compactMore")}
                        triggerClassName="icon-btn"
                        label={<IconMoreHorizontal size={18} />}
                        items={readerMoreItems}
                      />
                    </>
                  ) : (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t("reader.compactMore")}
                      aria-expanded={mobileMoreOpen}
                      onClick={() => setMobileMoreOpen(true)}
                    >
                      <IconMoreHorizontal size={18} />
                    </button>
                  )}
                </div>
              </div>

              <div className="byoc-reader-body">
                {entitlementErr ? <EntitlementErrorBanner error={entitlementErr} /> : null}

                {/* Compact sender identity. Recipient and delivery metadata stay behind one disclosure. */}
                <div className="reader-header">
                  <h1 className="reader-subject">{detail.subject || t("inbox.noSubject")}</h1>
                  <ReaderIdentity
                    sender={detail.senderName || detail.sender}
                    address={detail.sender}
                    timeLabel={fullTime(detail.receivedAt)}
                    timeIso={detail.receivedAt}
                    detailsLabel={bi("Xem chi tiết thư", "Message details")}
                    open={!isMobile}
                    verifiedNode={detailAuthenticated ? (
                      <button
                        type="button"
                        className="auth-inline-pill"
                        aria-expanded={authExpanded}
                        title={t("reader.verifiedTitle")}
                        onClick={() => setAuthExpanded((v) => !v)}
                      >
                        <IconShieldCheck size={13} />
                        <span>{t("reader.verifiedShort")}</span>
                      </button>
                    ) : null}
                    details={
                      <div className="reader-identity-details-grid">
                        <span>{bi("Tới", "To")} <span className="addr">{detail.recipient}</span></span>
                        {detail.deliveries?.length ? (
                          <span>
                            {bi("Trạng thái giao thư", "Delivery status")}{" "}
                            {detail.deliveries.map((d) => (
                              <span key={d.address} className="reader-identity-delivery">
                                {d.address} · {({
                                  accepted: bi("Đã tiếp nhận, chờ xác nhận", "Accepted, awaiting confirmation"),
                                  delivered: bi("Đã giao", "Delivered"),
                                  deferred: bi("Tạm hoãn", "Deferred"),
                                  bounced: bi("Bị trả lại", "Bounced"),
                                  complained: bi("Bị khiếu nại", "Complaint"),
                                  failed: bi("Thất bại", "Failed"),
                                  rejected: bi("Bị từ chối", "Rejected"),
                                } as Record<string, string>)[d.status] ?? d.status}
                              </span>
                            ))}
                          </span>
                        ) : null}
                      </div>
                    }
                  />
                  {authExpanded && detailAuthenticated ? (
                    <div className="auth-inline-detail">
                      <span>SPF: {detail.authResults?.spf ?? "—"}</span>
                      <span>DKIM: {detail.authResults?.dkim ?? "—"}</span>
                      <span>DMARC: {detail.authResults?.dmarc ?? "—"}</span>
                    </div>
                  ) : null}
                </div>

                {/* Spam / Trash folder status banner */}
                {detail.isSpam ? (
                  <div className="banner warn" role="status">
                    <span>{t("msg.spamBanner")}</span>
                    <button
                      type="button"
                      className="small"
                      onClick={() =>
                        void patchSelected(detail.id, { isSpam: false, archived: false })
                      }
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
                    {!detailSpoofed && detail.otpCode ? (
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

                    {/* Sandboxed HTML or Clean Text Body with Slim Bar */}
                    <div className="mail-body">
                      {detail.htmlBody && !showPlainText ? (
                        <MessageHtml
                          html={detail.htmlBody}
                          allowRemoteImages={allowRemoteImages}
                          darkCanvas={darkCanvas}
                        />
                      ) : (
                        <pre className="text-body" style={{ margin: 0, whiteSpace: "pre-wrap" }}>
                          {detail.textBody || detail.preview || t("msg.noBody")}
                        </pre>
                      )}
                      {detail.htmlBody ? (
                        <div className="row spread wrap body-bar">
                          <div className="row wrap body-tools">
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => setShowPlainText((v) => !v)}
                            >
                              {showPlainText ? t("msg.showHtml") : t("msg.showPlain")}
                            </button>
                            {!showPlainText ? (
                              <button
                                type="button"
                                className="ghost small"
                                aria-pressed={darkCanvas}
                                onClick={() => setDarkCanvas((v) => !v)}
                              >
                                {darkCanvas ? <IconSun size={14} /> : <IconMoon size={14} />}
                                <span>
                                  {darkCanvas ? t("reader.paperMode") : t("reader.darkMode")}
                                </span>
                              </button>
                            ) : null}
                            {showLoadImagesBtn && !showPlainText ? (
                              <button
                                type="button"
                                className="ghost small"
                                onClick={() =>
                                  void openMessage(detail.id, {
                                    remoteImages: true,
                                    syncUrl: false,
                                  })
                                }
                              >
                                {t("byocmail.loadImages")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>

                    {/* Attachments with Inline Preview + Download */}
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
                              <button
                                type="button"
                                className="small"
                                onClick={() => setPreviewAttachment(att)}
                              >
                                {t("msg.preview")}
                              </button>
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

                {/* System-1 Jev Triage Decision Strip */}
                {aiDecision ? (
                  <div className="byoc-ai-box">
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, color: "var(--ai)", fontSize: 13 }}>
                        <IconSparkles size={14} />
                        <span>{t("ai.jevStripTitle")}</span>
                      </b>
                      <span className="pill ai">{aiDecision.category}</span>
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span
                        className={`pill ${aiDecision.phishingProb >= 0.6 ? "danger" : aiDecision.phishingProb >= 0.3 ? "warn" : "ok"}`}
                      >
                        {t("ai.phishingRisk", {
                          pct: Math.round(aiDecision.phishingProb * 100),
                        })}
                      </span>
                      <span className="pill neutral">
                        {t("ai.urgency", { level: aiDecision.urgencyScore })}
                      </span>
                      <span className="pill info">
                        {aiDecision.needsReply
                          ? t("ai.needsReplyYes", {
                              pct: Math.round((aiDecision.needsReplyProb ?? 0.8) * 100),
                            })
                          : t("ai.needsReplyNo")}
                      </span>
                    </div>
                  </div>
                ) : null}

                {/* Dual-Brain AI Summary Panel */}
                {aiSummary ? (
                  <div className="byoc-ai-box">
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, color: "var(--ai)", fontSize: 13.5 }}>
                        <IconSparkles size={15} />
                        <span>{t("ai.summaryTitle")}</span>
                      </b>
                      <span className="faint" style={{ fontSize: 11.5 }}>
                        {aiSummary.provider}
                      </span>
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

                {/* AI Smart Reply Drafts */}
                {smartReplies && smartReplies.data.replies.length > 0 ? (
                  <div className="byoc-ai-box">
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, color: "var(--ai)", fontSize: 13.5 }}>
                        <IconSparkles size={15} />
                        <span>{t("ai.smartRepliesTitle")}</span>
                      </b>
                      <span className="faint" style={{ fontSize: 11.5 }}>
                        {smartReplies.provider}
                      </span>
                    </div>
                    <div className="stack" style={{ gap: 8 }}>
                      {smartReplies.data.replies.map((opt, idx) => (
                        <div key={`${idx}-${opt.label}`} className="byoc-smart-card">
                          <div className="row spread wrap" style={{ gap: 6 }}>
                            <span className="pill accent">{opt.label || opt.tone}</span>
                            <button
                              type="button"
                              className="small primary"
                              onClick={() =>
                                launchCompose({
                                  mode: "reply",
                                  message: detail,
                                  draftText: opt.body,
                                })
                              }
                            >
                              {t("ai.useDraft")}
                            </button>
                          </div>
                          <p className="muted" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5 }}>
                            {opt.body}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Shared Inbox Assignment & Internal Notes Panel */}
                {teamOpen ? (
                  <section className="byoc-team-box" aria-label={t("team.title")}>
                    <div className="row spread wrap" style={{ gap: 8 }}>
                      <b className="row" style={{ gap: 6, fontSize: 13.5 }}>
                        <IconUsers size={15} />
                        <span>{t("team.title")}</span>
                      </b>
                      {assignment ? (
                        <span className="pill info">{assignment.status}</span>
                      ) : null}
                    </div>
                    {teamLoading ? (
                      <Loading />
                    ) : (
                      <>
                        <form
                          className="row wrap"
                          style={{ gap: 8 }}
                          onSubmit={(e) => void handleSaveAssignment(e)}
                        >
                          <input
                            type="email"
                            placeholder={t("team.assignee")}
                            aria-label={t("team.assignee")}
                            value={assigneeInput}
                            disabled={teamBusy}
                            onChange={(e) => setAssigneeInput(e.target.value)}
                            style={{ flex: "1 1 180px" }}
                          />
                          <select
                            aria-label={t("console.colStatus")}
                            value={ticketStatus}
                            disabled={teamBusy}
                            onChange={(e) =>
                              setTicketStatus(e.target.value as ByocAssignment["status"])
                            }
                            style={{ width: "auto", minWidth: 124 }}
                          >
                            <option value="OPEN">OPEN</option>
                            <option value="PENDING">PENDING</option>
                            <option value="RESOLVED">RESOLVED</option>
                          </select>
                          <button type="submit" className="small primary" disabled={teamBusy}>
                            {t("team.saveAssign")}
                          </button>
                        </form>

                        {notes.length === 0 ? (
                          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                            {t("team.noNotes")}
                          </p>
                        ) : (
                          <div className="stack" style={{ gap: 6 }}>
                            {notes.map((n) => (
                              <div key={n.id} className="byoc-note-item">
                                <div className="row spread wrap" style={{ gap: 6 }}>
                                  <b style={{ fontSize: 12.5 }}>
                                    {n.authorName || n.authorEmail}
                                  </b>
                                  <div className="row" style={{ gap: 6 }}>
                                    <span className="faint" style={{ fontSize: 11.5 }}>
                                      {fullTime(n.createdAt)}
                                    </span>
                                    <button
                                      type="button"
                                      className="ghost small"
                                      disabled={teamBusy}
                                      onClick={() => void handleDeleteNote(n.id)}
                                    >
                                      {t("common.delete")}
                                    </button>
                                  </div>
                                </div>
                                <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5 }}>
                                  {n.body}
                                </p>
                              </div>
                            ))}
                          </div>
                        )}

                        <form
                          className="row wrap"
                          style={{ gap: 8 }}
                          onSubmit={(e) => void handleAddNote(e)}
                        >
                          <input
                            type="text"
                            placeholder={t("team.notePlaceholder")}
                            aria-label={t("team.notePlaceholder")}
                            value={noteDraft}
                            disabled={teamBusy}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            style={{ flex: "1 1 200px" }}
                          />
                          <button
                            type="submit"
                            className="small"
                            disabled={teamBusy || !noteDraft.trim()}
                          >
                            {t("team.addNote")}
                          </button>
                        </form>
                      </>
                    )}
                  </section>
                ) : null}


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

      {/* Mobile List Filter & View BottomSheet */}
      <BottomSheet
        open={mobileFilterOpen}
        title={t("inbox.filterView")}
        onClose={() => setMobileFilterOpen(false)}
      >
        <div className="sheet-filter-stack">
          <button
            type="button"
            className="sheet-filter-row"
            onClick={() => {
              setMobileFilterOpen(false);
              void loadList();
            }}
          >
            <IconRefresh size={16} />
            <span>{t("common.refresh")}</span>
          </button>
          {belowDesktop && items.length > 0 && !someSelected ? (
            <button
              type="button"
              className="sheet-filter-row"
              onClick={() => {
                setMobileFilterOpen(false);
                toggleSelectAll();
              }}
            >
              <IconCheck size={16} />
              <span>{t("inbox.selectAllPage")}</span>
            </button>
          ) : null}
          <div className="sheet-filter-toggles">
            {folder === "inbox" || folder === "unread" ? (
              <button
                type="button"
                className={folder === "unread" ? "tonal" : ""}
                aria-pressed={folder === "unread"}
                onClick={() => {
                  setMobileFilterOpen(false);
                  navigate(
                    buildFolderHref("byoc", searchString, folder === "unread" ? "inbox" : "unread"),
                  );
                }}
              >
                {t("inbox.unreadOnly")}
              </button>
            ) : null}
            <button
              type="button"
              className={threaded ? "tonal" : ""}
              aria-pressed={threaded}
              onClick={() => setThreaded((v) => !v)}
            >
              {t("inbox.threads")}
            </button>
          </div>
          {counts.unread > 0 && (folder === "inbox" || folder === "unread") ? (
            <button
              type="button"
              className="sheet-filter-row"
              disabled={markingAllRead}
              onClick={() => {
                setMobileFilterOpen(false);
                void handleMarkAllRead();
              }}
            >
              <IconMailCheck size={16} />
              <span>{t("inbox.markAllRead")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="sheet-filter-row"
            onClick={() => {
              setMobileFilterOpen(false);
              openAliasModal();
            }}
          >
            <IconAlias size={16} />
            <span>{t("byocmail.aliasesHeading")}</span>
          </button>
          {isManagedMode ? (
            <button
              type="button"
              className="sheet-filter-row"
              disabled={sendingTest}
              onClick={() => {
                setMobileFilterOpen(false);
                void handleSendTest();
              }}
            >
              <IconSent size={16} />
              <span>{sendingTest ? t("byocmail.sendingTest") : t("byocmail.sendTestBtn")}</span>
            </button>
          ) : null}
          {folder === "trash" && (counts.trash > 0 || items.length > 0) ? (
            <button
              type="button"
              className="sheet-filter-row danger"
              disabled={bulkBusy}
              onClick={() => {
                setMobileFilterOpen(false);
                setConfirmState({ kind: "emptyTrash" });
              }}
            >
              <IconTrash size={16} />
              <span>{t("trash.emptyBtn")}</span>
            </button>
          ) : null}
        </div>
      </BottomSheet>

      {/* Mobile Reader More Actions BottomSheet */}
      <BottomSheet
        open={mobileMoreOpen && Boolean(detail)}
        title={t("reader.compactMore")}
        onClose={() => setMobileMoreOpen(false)}
      >
        <div className="reader-more-menu" role="menu">
          {readerMoreItems.map((item, idx) => (
            <button
              key={item.id ?? `${item.label}-${idx}`}
              type="button"
              role="menuitem"
              className={`reader-more-item${item.danger ? " danger" : ""}`}
              disabled={item.disabled}
              onClick={() => {
                setMobileMoreOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </BottomSheet>

      {/* Inline Attachment Preview Modal */}
      {previewAttachment && detail ? (
        <ByocAttachmentPreviewModal
          messageId={detail.id}
          attachment={previewAttachment}
          onClose={() => setPreviewAttachment(null)}
        />
      ) : null}

      {/* Create & Manage Domain Aliases Modal (with fromName & HTML signature) */}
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
            <input
              type="text"
              aria-label={t("byocmail.aliasFromName")}
              placeholder={t("byocmail.aliasFromNamePlaceholder")}
              value={newAliasFromName}
              onChange={(e) => setNewAliasFromName(e.target.value)}
            />
            <textarea
              rows={2}
              aria-label={t("alias.signature")}
              placeholder={t("alias.signaturePlaceholder")}
              value={newAliasSignature}
              onChange={(e) => setNewAliasSignature(e.target.value)}
            />
            {aliasErr ? (
              typeof aliasErr === "string" ? (
                <ErrorBanner message={aliasErr} />
              ) : (
                <EntitlementErrorBanner error={aliasErr} />
              )
            ) : null}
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
              <span className="pill">{aliasTotal || aliases.length}</span>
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
                        <div className="stack" style={{ gap: 8 }}>
                          <input
                            type="text"
                            aria-label={t("alias.label")}
                            placeholder={t("byocmail.aliasLabelPlaceholder")}
                            value={editingAliasLabel}
                            disabled={rowBusy}
                            onChange={(e) => setEditingAliasLabel(e.target.value)}
                          />
                          <input
                            type="text"
                            aria-label={t("byocmail.aliasFromName")}
                            placeholder={t("byocmail.aliasFromNamePlaceholder")}
                            value={editingAliasFromName}
                            disabled={rowBusy}
                            onChange={(e) => setEditingAliasFromName(e.target.value)}
                          />
                          <textarea
                            rows={2}
                            aria-label={t("alias.signature")}
                            placeholder={t("alias.signaturePlaceholder")}
                            value={editingAliasSignature}
                            disabled={rowBusy}
                            onChange={(e) => setEditingAliasSignature(e.target.value)}
                          />
                          <div className="row-end" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={rowBusy}
                              onClick={() => {
                                setEditingAlias(null);
                                setEditingAliasLabel("");
                                setEditingAliasFromName("");
                                setEditingAliasSignature("");
                              }}
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="primary small"
                              disabled={rowBusy}
                              onClick={() => void handleSaveAliasDetails(al.address)}
                            >
                              {t("byocmail.aliasSaveBtn")}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="row spread wrap" style={{ gap: 6 }}>
                          <div className="row wrap" style={{ gap: 6 }}>
                            <span className="faint" style={{ fontSize: 12.5 }}>
                              {al.label || t("aliases.noLabel")}
                            </span>
                            {al.fromName ? (
                              <span className="pill neutral">{al.fromName}</span>
                            ) : null}
                          </div>
                          <div className="row wrap" style={{ gap: 4 }}>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={rowBusy}
                              onClick={() => {
                                setEditingAlias(al.address);
                                setEditingAliasLabel(al.label ?? "");
                                setEditingAliasFromName(al.fromName ?? "");
                                setEditingAliasSignature(al.signatureHtml ?? "");
                              }}
                            >
                              {t("byocmail.aliasEditBtn")}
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

            {aliases.length < aliasTotal && <button type="button" className="ghost" disabled={aliasLoading}
              onClick={() => void loadMoreAliases()}>
              {bi("Xem thêm bí danh", "Load more aliases")} ({aliases.length}/{aliasTotal})
            </button>}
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
