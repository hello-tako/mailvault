import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withStepUp } from "../lib/passkeys";
import { api, ApiClientError, attachmentHref, bimiLogoHref, rawMessageHref } from "../lib/api";
import { MQ_MOBILE } from "../lib/breakpoints";
import { Link, navigate } from "../lib/router";
import { theme } from "../lib/theme";
import { useAsync } from "../lib/useAsync";
import { useMediaQuery } from "../lib/useMediaQuery";
import { useSharedOutbox } from "../lib/composeDock";
import type { Outbox } from "../lib/useOutbox";
import { fullTime, senderName } from "../lib/format";
import { htmlHasContent } from "../lib/bodies";
import { insightsOpen } from "../lib/insights";
import { E2eDecryptError, decryptArmoredMessage, extractArmoredKeyId, hasArmoredPgpMessage } from "../lib/pgp";
import { t, lang } from "../lib/i18n";
import { MessageHtml } from "../components/MessageHtml";
import { TextBody } from "../components/TextBody";
import { AiButton, BottomSheet, ConfirmDialog, EntitlementErrorBanner, ErrorBanner, Loading, Menu, Monogram, cssVars, type MenuItem } from "../components/ui";
import { IconArchive, IconArrowLeft, IconChevronDown, IconChevronUp, IconClock, IconMoon, IconMoreHorizontal, IconCheck, IconReply, IconSparkles, IconStar, IconSun, IconTag, IconTrash } from "../components/Icons";
import { AuthBanner, AuthDetail, CodeCard, LinkCard, sortCodes, sortLinks } from "../components/mail/MailInsights";
import { Fold } from "../components/mail/Fold";
import { AiCard, FileIcon, attachmentSizeLabel } from "../components/mail/ReaderParts";
import { AttachmentPreviewModal } from "../components/mail/AttachmentPreviewModal";
import { DeliveryReport } from "../components/mail/DeliveryReport";
import { UnsubscribeCard, parseUnsubscribe } from "../components/mail/UnsubscribeCard";
import { AuthVerdict, BulkMessageAction, MessageDirection, SendStatus } from "@mailvault/shared/constants";
import type { AiGenerationOutcome, Attachment, CalendarRsvpStatus, Label, MessageAiDecision, MessageAssignment, MessageDetail as MessageDetailDto, MessageInternalNote, MessagePresenceViewer, SharedTicketPriority, SharedTicketStatus, SmartReplyOption } from "@mailvault/shared";
import { SAFE_INLINE_IMAGE_RE, extractAddresses, readZoom, saveZoom, toLocalDatetimeMin } from "./message/helpers";
import { ThreadEntry } from "./message/ThreadEntry";

// The editor is needed only when a reply starts; the reader should not carry it.
const Composer = lazy(() => import("../components/Composer").then((m) => ({ default: m.Composer })));

const EMPTY_OUTBOX: Outbox = { capabilities: null, aliases: [], reload: () => undefined };
const TRANSLATE_LANGS: ReadonlyArray<{ code: "en" | "vi" | "ja"; label: string }> = [
  { code: "en", label: "English" },
  { code: "vi", label: "Tiếng Việt" },
  { code: "ja", label: "日本語" },
];

type NoticeState = { tone: "ok" | "error"; text: string } | null;

async function readHeadText(res: Response, maxBytes = 32768): Promise<string> {
  if (res.status === 206 || !res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * One message, read.
 *
 * The order on the screen is the argument: what the message says comes before anything that
 * explains it. So — who sent it and when, the verdict about that sender in one line, any code
 * it holds (the reason this mailbox exists), the body, the files, and only then the panels that
 * answer a question the owner sometimes asks: where do these links go, what was checked, did my
 * send arrive. Those fold, and whether they start folded is the owner's choice in Settings.
 */
export function MessageDetail({
  id,
  pane,
  onClose,
  onRead,
  onMarkedRead,
  onOpenMessage,
  onDeleted,
  onTrashed,
  onDone,
  onPrev,
  onNext,
  position,
  markReadOnOpen = true,
}: {
  id: string;
  /** Rendered inside the inbox's reading pane rather than as its own screen. */
  pane?: boolean;
  onClose?: () => void;
  /** Marks read and lets the list move on, so `j` keeps its rhythm. */
  onRead?: (id: string) => void;
  /** Fired after opening an unread message automatically marks it read. */
  onMarkedRead?: (id: string) => void;
  /** Inside the pane, a thread entry swaps the pane rather than leaving the list. */
  onOpenMessage?: (id: string) => void;
  /** A delete from the pane must also leave the list, or the row outlives the mail. */
  onDeleted?: () => void;
  /** Moving to 30-day Trash lets the parent show an instant Undo toast. */
  onTrashed?: (id: string) => void;
  /** In the pane: the message left this list (done, snoozed, trashed) — show the next one. */
  onDone?: (id: string) => void;
  onPrev?: () => void;
  onNext?: () => void;
  /** "2 / 24": where the open message sits in the list beside it. */
  position?: { index: number; total: number } | null;
  /**
   * False when the pane opened this message by itself (the first row on arrival): looking
   * is not reading, so it stays unread until the owner actually picks it or acts on it.
   */
  markReadOnOpen?: boolean;
}) {
  const isMobile = useMediaQuery(MQ_MOBILE);
  const [remoteImages, setRemoteImages] = useState(false);
  const [showText, setShowText] = useState(false);
  const [darkCanvas, setDarkCanvas] = useState(() => theme() === "graphite");
  const [authExpanded, setAuthExpanded] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [entitlementErr, setEntitlementErr] = useState<unknown>(null);
  // Keyed by message id: an explicit "show anyway" must not follow the owner into the next
  // unverified message, where the same click would hand a phisher the payload for free.
  const [revealedUnverifiedId, setRevealedUnverifiedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<NoticeState>(null);
  const [trashedUndoId, setTrashedUndoId] = useState<string | null>(null);
  const undoNavTimerRef = useRef<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmResend, setConfirmResend] = useState(false);
  const [replying, setReplying] = useState(false);
  const [replyAllCcValue, setReplyAllCcValue] = useState("");
  const [smartReplyDraft, setSmartReplyDraft] = useState("");
  const [forwarding, setForwarding] = useState(false);
  // Dual-Brain AI: System 1 (TypeSafe AI Jev) + System 2 (FPT AI Factory + Workers AI)
  const [localDecision, setLocalDecision] = useState<MessageAiDecision | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [aiSummary, setAiSummary] = useState<
    AiGenerationOutcome<{ summary: string; keyPoints: string[]; actionItems: string[] }> | null
  >(null);
  const [summarizing, setSummarizing] = useState(false);
  const [smartReplies, setSmartReplies] = useState<
    AiGenerationOutcome<{ replies: SmartReplyOption[] }> | null
  >(null);
  const [draftingReplies, setDraftingReplies] = useState(false);
  // C11: one translation at a time, for this reader only. C7: the raw header block,
  // fetched from the .eml itself when asked for. C6: three text sizes, remembered.
  const [translated, setTranslated] = useState<{ to: string; text: string } | null>(null);
  const [translating, setTranslating] = useState(false);
  const [headers, setHeaders] = useState<string | null>(null);
  const [bimiBroken, setBimiBroken] = useState(false);
  const [zoom, setZoom] = useState<number>(readZoom);
  const [threadExcerpts, setThreadExcerpts] = useState<Record<string, string>>({});
  const [labelPanelOpen, setLabelPanelOpen] = useState(false);
  const [availableLabels, setAvailableLabels] = useState<Label[]>([]);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [customSnoozeAt, setCustomSnoozeAt] = useState("");
  const [previewAttachment, setPreviewAttachment] = useState<Attachment | null>(null);
  const [rsvpBusy, setRsvpBusy] = useState(false);
  const [localRsvpStatus, setLocalRsvpStatus] = useState<CalendarRsvpStatus | null>(null);
  const [stackedThread, setStackedThread] = useState(false);
  const [stackedDetails, setStackedDetails] = useState<Record<string, MessageDetailDto>>({});
  const [stackedErrors, setStackedErrors] = useState<Record<string, string>>({});
  const [revealedStackIds, setRevealedStackIds] = useState<Set<string>>(() => new Set());
  const [stackRemoteImages, setStackRemoteImages] = useState<Set<string>>(() => new Set());
  const [expandedStackIds, setExpandedStackIds] = useState<Set<string>>(() => new Set());
  const [teamOpen, setTeamOpen] = useState(false);
  const [assignment, setAssignment] = useState<MessageAssignment | null>(null);
  const [internalNotes, setInternalNotes] = useState<MessageInternalNote[]>([]);
  const [activeViewers, setActiveViewers] = useState<MessagePresenceViewer[]>([]);
  const [assigneeInput, setAssigneeInput] = useState("");
  const [ticketStatus, setTicketStatus] = useState<SharedTicketStatus>("OPEN");
  const [ticketPriority, setTicketPriority] = useState<SharedTicketPriority>("NORMAL");
  const [slaDueAt, setSlaDueAt] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [pgpPass, setPgpPass] = useState("");
  const [pgpDecrypted, setPgpDecrypted] = useState<string | null>(null);
  const [pgpDecrypting, setPgpDecrypting] = useState(false);
  const markedRef = useRef<string | null>(null);

  const { data, error, loading, reload } = useAsync(() => api.getMessage(id, remoteImages), [id, remoteImages]);
  const authorAddress = useMemo(
    () => extractAddresses(data?.headerFrom)[0] ?? (data?.envelopeFrom ?? "").trim().toLowerCase(),
    [data?.headerFrom, data?.envelopeFrom],
  );
  // Prefer the author's From domain over shared ESP bounce domains (e.g. amazonses.com).
  const senderDomain =
    authorAddress.split("@")[1]?.toLowerCase() ||
    (data?.envelopeFrom ?? "").split("@")[1]?.toLowerCase() ||
    "";
  const { data: notifPrefs, reload: reloadNotifPrefs } = useAsync(
    () => api.listNotificationPrefs().catch(() => ({ items: [] })),
    [],
  );
  const senderMuted =
    !!senderDomain &&
    !!notifPrefs?.items.some(
      (p) => p.scopeType === "sender_domain" && p.scopeValue === senderDomain && p.action === "mute",
    );
  /*
   * The conversation, asked for by root rather than by this message: opening any reply
   * has to show the whole thread, including the one you are reading.
   */
  const threadId = data?.threadRootId ?? data?.id ?? null;
  const { data: thread, reload: reloadThread } = useAsync(
    () => (threadId ? api.thread(threadId) : Promise.resolve({ id: "", items: [] })),
    [threadId],
  );
  const outbox = useSharedOutbox() ?? EMPTY_OUTBOX;

  useEffect(() => {
    return () => {
      if (undoNavTimerRef.current !== null) {
        window.clearTimeout(undoNavTimerRef.current);
        undoNavTimerRef.current = null;
      }
    };
  }, []);

  // Opening a message marks it read once per id; the row's flag moves locally rather than
  // refetching the whole message — the list's badges answer to its own counters call.
  const [readLocal, setReadLocal] = useState<boolean | null>(null);
  const isRead = readLocal ?? data?.isRead ?? false;
  useEffect(() => {
    if (undoNavTimerRef.current !== null) {
      window.clearTimeout(undoNavTimerRef.current);
      undoNavTimerRef.current = null;
    }
    setReadLocal(null);
    setRemoteImages(false);
    setShowText(false);
    setAuthExpanded(false);
    setMobileMoreOpen(false);
    setEntitlementErr(null);
    setTranslated(null);
    setHeaders(null);
    setNotice(null);
    setTrashedUndoId(null);
    setLocalDecision(null);
    setAiSummary(null);
    setSmartReplies(null);
    setSmartReplyDraft("");
    setBimiBroken(false);
    setLabelPanelOpen(false);
    setSnoozeOpen(false);
    setCustomSnoozeAt("");
    setPreviewAttachment(null);
    setLocalRsvpStatus(null);
    setThreadExcerpts({});
    setStackedThread(false);
    setStackedDetails({});
    setStackedErrors({});
    setRevealedStackIds(new Set());
    setStackRemoteImages(new Set());
    setExpandedStackIds(new Set([id]));
    setTeamOpen(false);
    setAssignment(null);
    setInternalNotes([]);
    setActiveViewers([]);
    setTicketPriority("NORMAL");
    setSlaDueAt(null);
    setNoteDraft("");
    setPgpPass("");
    setPgpDecrypted(null);
    setPgpDecrypting(false);
  }, [id]);
  useEffect(() => {
    if (!markReadOnOpen || !data || data.isRead || markedRef.current === data.id) return;
    let active = true;
    const targetId = data.id;
    markedRef.current = targetId;
    setReadLocal(true);
    void api
      .setMessageRead(targetId, true)
      .then(() => {
        window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
        onMarkedRead?.(targetId);
      })
      .catch((e: unknown) => {
        if (!active) return;
        setReadLocal(false);
        setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
      });
    return () => {
      active = false;
    };
  }, [data, onMarkedRead, markReadOnOpen]);

  const codes = useMemo(() => sortCodes(data?.extractedCodes ?? []), [data]);
  const links = useMemo(() => sortLinks(data?.verificationLinks ?? []), [data]);
  const sent = data?.direction === MessageDirection.Out;
  // A SPOOFED message is the one whose contents are the attack: its code, links, files and body
  // stay behind an explicit "show anyway". UNVERIFIED does not get that treatment — it means
  // MailVault could not prove the sender, not that the sender is fake, and Cloudflare has already
  // refused anything that passed neither SPF nor DKIM. Gating on it hid every code in the mailbox.
  const spoofed = !!data && !sent && data.authVerdict === AuthVerdict.Spoofed;
  const hidingSecrets = spoofed && revealedUnverifiedId !== id;
  // Reply-all (C8): everyone this message named, minus ourselves — the composer's To stays
  // the sender, exactly as a plain reply, and this line becomes the copy line.
  const replyAllCc = useMemo(() => {
    if (!data || sent) return "";
    const excluded = new Set(
      [
        data.aliasAddress.toLowerCase(),
        (data.envelopeFrom ?? "").toLowerCase(),
        ...extractAddresses(data.headerFrom),
        ...extractAddresses(data.replyTo),
      ].filter(Boolean),
    );
    const addrs = [...extractAddresses(data.headerTo), ...extractAddresses(data.cc)].filter(
      (a) => !excluded.has(a),
    );
    return [...new Set(addrs)].join(", ");
  }, [data, sent]);
  const canReply = !!data?.aliasAddress && outbox.aliases.some((a) => a.address === data.aliasAddress);
  const canForward = outbox.aliases.length > 0;

  /*
   * The keys of the message on screen: R reply, A reply all, F forward, E done, H snooze,
   * L label, # trash. They live here rather than in the list because each needs this
   * message's identity, and the reader is the only thing that knows which one is open —
   * Escape, J/K and the read marks are handled by the list around it.
   */
  const keyActions = useRef<Record<string, () => void>>({});
  keyActions.current = {
    r: () => canReply && setReplying(true),
    a: () => {
      if (!canReply) return;
      setReplyAllCcValue(replyAllCc);
      setReplying(true);
    },
    f: () => canForward && setForwarding(true),
    e: () => void (data?.trashedAt ? restoreFromTrash() : toggleArchive()),
    h: () => setSnoozeOpen((v) => !v),
    l: () => void openLabelPanel(),
    "#": () => !data?.trashedAt && void moveToTrash(),
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key === "#" ? "#" : e.key.toLowerCase();
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const run = keyActions.current[key];
      if (!run || !data) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && (el.isContentEditable || Boolean(el.closest(".compose-win"))))
      )
        return;
      if (document.querySelector(".palette, .modal")) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [data]);
  // Mail stored before authentication existed has nothing to report; saying "not verified"
  // every time would train the owner to ignore the real warning.
  const showAuth = !!data && (!!data.auth || data.authVerdict === AuthVerdict.Spoofed);
  // An HTML part with nothing renderable in it is not a body: the text part answers for it.
  const html = data?.htmlBody && htmlHasContent(data.htmlBody) ? data.htmlBody : null;
  const insights = insightsOpen();

  async function toggleRead() {
    if (!data) return;
    const prev = readLocal;
    const next = !isRead;
    // In the pane, reading something is also a request to be shown the next one.
    if (next && onRead) {
      onRead(data.id);
      return;
    }
    setReadLocal(next);
    try {
      await api.setMessageRead(data.id, next);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
    } catch (e) {
      setReadLocal(prev);
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  function reportActionError(e: unknown, fallbackKey = "common.error") {
    if (e instanceof ApiClientError && e.status === 402) {
      setEntitlementErr(e);
      setNotice(null);
      return;
    }
    setNotice({ tone: "error", text: e instanceof Error ? e.message : t(fallbackKey) });
  }

  /** A panel opened from the action bar or dock may be below the fold: bring it into view. */
  const revealPanel = useCallback((el: HTMLDivElement | null) => {
    el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);

  /** The message left the list: the pane moves on, a phone screen goes back to the list. */
  function leave() {
    if (pane) {
      if (onDone && data) onDone(data.id);
      else onClose?.();
    } else {
      navigate("/inbox");
    }
  }

  async function toggleArchive() {
    if (!data) return;
    setNotice(null);
    try {
      const nextArchive = !data.archived;
      await api.bulkMessages(
        [data.id],
        nextArchive ? BulkMessageAction.Archive : BulkMessageAction.Unarchive,
      );
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      onDeleted?.();
      if (nextArchive) leave();
      else reload();
    } catch (e) {
      reportActionError(e, "bulk.failed");
    }
  }

  async function toggleStar() {
    if (!data) return;
    setNotice(null);
    try {
      // The bulk endpoint with one id, rather than a second route for the same flag flip.
      await api.bulkMessages([data.id], data.starred ? BulkMessageAction.Unstar : BulkMessageAction.Star);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("bulk.failed") });
    }
  }

  async function resend() {
    try {
      // The failed attempt stays as history; the send again is a new row in this thread
      // with the same text and files, re-read from the vault by the Worker (B5).
      await api.resendMessage(id);
      setNotice({ tone: "ok", text: t("msg.resent") });
      setConfirmResend(false);
      reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.error") });
      setConfirmResend(false);
    }
  }

  function clearUndoNavTimer() {
    if (undoNavTimerRef.current !== null) {
      window.clearTimeout(undoNavTimerRef.current);
      undoNavTimerRef.current = null;
    }
  }

  async function moveToTrash() {
    if (!data) return;
    setNotice(null);
    try {
      await api.trashMessage(data.id);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      if (onTrashed) {
        onTrashed(data.id);
        leave();
        return;
      }
      onDeleted?.();
      setTrashedUndoId(data.id);
      reload();
      clearUndoNavTimer();
      undoNavTimerRef.current = window.setTimeout(() => {
        undoNavTimerRef.current = null;
        if (pane && onClose) onClose();
        else navigate("/inbox");
      }, 6000);
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function undoTrash() {
    if (!trashedUndoId) return;
    clearUndoNavTimer();
    const restoreId = trashedUndoId;
    setTrashedUndoId(null);
    try {
      await api.restoreMessage(restoreId);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      setNotice({ tone: "ok", text: t("trash.restoredToast") });
      reload();
      onDeleted?.();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function restoreFromTrash() {
    if (!data) return;
    setNotice(null);
    clearUndoNavTimer();
    setTrashedUndoId(null);
    try {
      await api.restoreMessage(data.id);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      setNotice({ tone: "ok", text: t("trash.restoredToast") });
      reload();
      onDeleted?.();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function toggleSpam(nextSpam: boolean) {
    if (!data) return;
    setNotice(null);
    try {
      await api.markSpam(data.id, nextSpam);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      onDeleted?.();
      if (nextSpam && pane) leave();
      else reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function applySnooze(untilIso: string) {
    if (!data) return;
    setNotice(null);
    try {
      const res = await api.snoozeMessage(data.id, untilIso);
      setSnoozeOpen(false);
      setCustomSnoozeAt("");
      setNotice({ tone: "ok", text: t("snooze.done", { at: fullTime(res.snoozedUntil) }) });
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      onDeleted?.();
      if (pane) leave();
      else reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function cancelSnooze() {
    if (!data) return;
    setNotice(null);
    try {
      await api.unsnoozeMessage(data.id);
      setNotice({ tone: "ok", text: t("snooze.cancelled") });
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      reload();
      onDeleted?.();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function openLabelPanel() {
    const next = !labelPanelOpen;
    setLabelPanelOpen(next);
    if (next) {
      try {
        const res = await api.listLabels();
        setAvailableLabels(res.items);
      } catch (e) {
        setAvailableLabels([]);
        setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.error") });
      }
    }
  }

  async function toggleMessageLabel(lblId: string, currentlyApplied: boolean) {
    if (!data) return;
    try {
      await api.patchMessageLabels(
        data.id,
        currentlyApplied ? { removeLabelIds: [lblId] } : { addLabelIds: [lblId] },
      );
      reload();
      onDeleted?.();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    }
  }

  async function sendRsvp(status: CalendarRsvpStatus) {
    if (!data || rsvpBusy) return;
    setRsvpBusy(true);
    setNotice(null);
    try {
      const res = await api.rsvpCalendarInvite(data.id, { status });
      setLocalRsvpStatus(res.rsvp.status);
      setNotice({
        tone: "ok",
        text: res.sentMessageId
          ? t("msg.rsvpSent", { status: res.rsvp.status })
          : t("msg.rsvpSaved", { status: res.rsvp.status }),
      });
      reload();
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.updateFail") });
    } finally {
      setRsvpBusy(false);
    }
  }

  function runTranslate(targetLang: "en" | "vi" | "ja") {
    if (translating) return;
    setTranslating(true);
    setNotice(null);
    setEntitlementErr(null);
    void api
      .translateMessage(id, targetLang)
      .then(setTranslated)
      .catch((e: unknown) => reportActionError(e, "common.error"))
      .finally(() => setTranslating(false));
  }

  function loadStackedMessage(msgId: string, withRemoteImages = false) {
    setStackedErrors((cur) => {
      if (!(msgId in cur)) return cur;
      const next = { ...cur };
      delete next[msgId];
      return next;
    });
    void api
      .getMessage(msgId, withRemoteImages)
      .then((full) => {
        setStackedDetails((cur) => ({ ...cur, [msgId]: full }));
      })
      .catch((e: unknown) => {
        setStackedErrors((cur) => ({
          ...cur,
          [msgId]: e instanceof Error ? e.message : t("common.error"),
        }));
      });
  }

  async function toggleStackedThread() {
    const next = !stackedThread;
    setStackedThread(next);
    if (!next || !thread?.items) return;
    const allIds = new Set(thread.items.map((m) => m.id));
    setExpandedStackIds(allIds);
    for (const item of thread.items) {
      if (item.id === data?.id || stackedDetails[item.id]) continue;
      loadStackedMessage(item.id, stackRemoteImages.has(item.id));
    }
  }

  useEffect(() => {
    if (!teamOpen || !data) return;
    let alive = true;
    const msgId = data.id;
    const mode: "viewing" | "replying" = replying ? "replying" : "viewing";
    const beat = () => {
      void api
        .touchMessagePresence(msgId, mode)
        .then((res) => {
          if (alive) setActiveViewers(res.viewers);
        })
        .catch(() => undefined);
    };
    beat();
    const timer = window.setInterval(beat, 20_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [teamOpen, data, replying]);

  async function toggleTeamPanel() {
    const next = !teamOpen;
    setTeamOpen(next);
    if (next && data) {
      try {
        const res = await api.getMessageCollaboration(data.id);
        setAssignment(res.assignment);
        setInternalNotes(res.notes);
        setActiveViewers(res.viewers ?? []);
        setAssigneeInput(res.assignment?.assigneeEmail ?? "");
        setTicketStatus(res.assignment?.status ?? "OPEN");
        setTicketPriority(res.assignment?.priority ?? "NORMAL");
        setSlaDueAt(res.assignment?.slaDueAt ?? null);
      } catch (e) {
        setInternalNotes([]);
        reportActionError(e, "common.error");
      }
    }
  }

  async function saveTeamAssignment(override?: { slaDueAt?: string | null; priority?: SharedTicketPriority }) {
    if (!data) return;
    const nextPriority = override?.priority ?? ticketPriority;
    const nextSla = override && "slaDueAt" in override ? override.slaDueAt : slaDueAt;
    try {
      const saved = await api.setMessageAssignment(data.id, {
        assigneeEmail: assigneeInput.trim() || null,
        status: ticketStatus,
        priority: nextPriority,
        slaDueAt: nextSla ?? null,
      });
      setAssignment(saved);
      setTicketPriority(saved.priority ?? "NORMAL");
      setSlaDueAt(saved.slaDueAt ?? null);
      setNotice({ tone: "ok", text: t("common.saved") });
    } catch (e) {
      reportActionError(e, "common.updateFail");
    }
  }

  async function postTeamNote() {
    if (!data || !noteDraft.trim()) return;
    try {
      const created = await api.addInternalNote(data.id, noteDraft.trim());
      setInternalNotes((prev) => [...prev, created]);
      setNoteDraft("");
    } catch (e) {
      reportActionError(e, "common.saveFail");
    }
  }

  async function decryptPgpBody() {
    if (!data?.textBody || !pgpPass || pgpDecrypting) return;
    const isVi = lang() === "vi";
    setNotice(null);
    setPgpDecrypting(true);
    try {
      const { items } = await api.listPgpKeys();
      const withBackup = items.filter((k) => Boolean(k.encryptedPrivateKey));
      if (withBackup.length === 0) {
        setNotice({
          tone: "error",
          text: isVi
            ? "Chưa có bản sao lưu khóa riêng MailVault E2E nào trong kho khóa của bạn."
            : "No encrypted MailVault E2E private key is stored in your keyring.",
        });
        return;
      }
      const kid = extractArmoredKeyId(data.textBody);
      const selected =
        (kid ? withBackup.find((k) => k.fingerprint.toUpperCase() === kid.toUpperCase()) : undefined) ??
        withBackup.find((k) => k.isPrimary) ??
        withBackup[0];
      if (!selected?.encryptedPrivateKey) {
        setNotice({
          tone: "error",
          text: isVi
            ? "Không tìm thấy khóa riêng MailVault E2E phù hợp."
            : "No matching MailVault E2E private key was found.",
        });
        return;
      }
      const plain = await decryptArmoredMessage(selected.encryptedPrivateKey, pgpPass, data.textBody);
      setPgpDecrypted(plain);
      setPgpPass("");
    } catch (e) {
      let text = t("eco.pgpDecryptFail");
      if (e instanceof E2eDecryptError) {
        if (e.code === "EXTERNAL_OPENPGP") {
          text = isVi
            ? "Thư này dùng chuẩn OpenPGP bên ngoài (RFC 4880, như GPG/Thunderbird/ProtonMail) nên MailVault E2E không thể giải mã."
            : "This message uses external RFC 4880 OpenPGP (e.g. GPG, Thunderbird, or ProtonMail) and cannot be decrypted by MailVault E2E.";
        } else if (e.code === "WRONG_PASSPHRASE") {
          text = isVi
            ? "Sai mật khẩu mở khóa khóa riêng MailVault E2E."
            : "Incorrect passphrase for your MailVault E2E private key.";
        } else if (e.code === "WRONG_KEY") {
          text = isVi
            ? "Thư này được mã hóa cho một khóa MailVault E2E khác không khớp với khóa trong kho của bạn."
            : "This message was encrypted for a different MailVault E2E key.";
        } else {
          text = isVi
            ? "Khối dữ liệu mã hóa không hợp lệ hoặc đã bị hỏng."
            : "The encrypted message block is invalid or corrupted.";
        }
      }
      setNotice({ tone: "error", text });
    } finally {
      setPgpDecrypting(false);
    }
  }

  async function remove() {
    try {
      // Deleting the only copy is irreversible, so it carries the passkey step-up the rest
      // of the irreversible surface requires — sign-in alone must not authorize it.
      await withStepUp(() => api.deleteMessage(id));
      clearUndoNavTimer();
      setTrashedUndoId(null);
      window.dispatchEvent(new CustomEvent("mailvault:counters-changed"));
      if (pane && onClose) onClose();
      onDeleted?.();
      if (!pane) navigate("/inbox");
    } catch (e) {
      setNotice({ tone: "error", text: e instanceof Error ? e.message : t("common.deleteFail") });
      setConfirmDelete(false);
    }
  }

  function runSummarize() {
    if (summarizing) return;
    setSummarizing(true);
    setEntitlementErr(null);
    void api
      .summarizeMessage(id, { lang: lang() === "vi" ? "vi" : "en", includeThread: true })
      .then(setAiSummary)
      .catch((e: unknown) => reportActionError(e, "common.error"))
      .finally(() => setSummarizing(false));
  }

  const isCleanTrusted =
    !!data &&
    !sent &&
    showAuth &&
    data.authVerdict === AuthVerdict.Trusted &&
    !data.auth?.homograph?.suspicious;

  const moreMenuItems: MenuItem[] = data
    ? (
        [
          !sent
            ? {
                id: "ai-summary",
                label: summarizing ? t("common.working") : t("ai.summarizeBtn"),
                disabled: summarizing,
                onSelect: runSummarize,
              }
            : null,
          !isMobile
            ? {
                id: "star",
                label: t(data.starred ? "msg.unstar" : "msg.star"),
                onSelect: () => void toggleStar(),
              }
            : null,
          replyAllCc
            ? {
                id: "reply-all",
                label: t("msg.replyAll"),
                disabled: !canReply,
                onSelect: () => {
                  setReplyAllCcValue(replyAllCc);
                  setReplying(true);
                },
              }
            : null,
          {
            id: "forward",
            label: t("msg.forward"),
            disabled: !canForward,
            onSelect: () => setForwarding(true),
          },
          {
            id: "toggle-read",
            label: t(isRead ? "msg.markUnread" : "msg.markRead"),
            onSelect: () => void toggleRead(),
          },
          !sent
            ? {
                id: "smart-reply",
                label: draftingReplies ? t("common.working") : t("ai.smartReplyBtn"),
                disabled: draftingReplies,
                onSelect: () => {
                  setDraftingReplies(true);
                  setEntitlementErr(null);
                  void api
                    .smartReplyMessage(id, { lang: lang() === "vi" ? "vi" : "en" })
                    .then(setSmartReplies)
                    .catch((e: unknown) => reportActionError(e, "common.error"))
                    .finally(() => setDraftingReplies(false));
                },
              }
            : null,
          !sent
            ? {
                id: "analyze",
                label: analyzing ? t("common.working") : t("ai.analyzeBtn"),
                disabled: analyzing,
                onSelect: () => {
                  setAnalyzing(true);
                  setEntitlementErr(null);
                  void api
                    .analyzeMessage(id)
                    .then((r) => setLocalDecision(r.decision))
                    .catch((e: unknown) => reportActionError(e, "common.error"))
                    .finally(() => setAnalyzing(false));
                },
              }
            : null,
          { id: "team", label: t("team.btn"), onSelect: () => void toggleTeamPanel() },
          {
            id: "spam",
            label: t(data.isSpam ? "msg.notSpam" : "msg.reportSpam"),
            onSelect: () => void toggleSpam(!data.isSpam),
          },
          ...(isMobile && html
            ? [
                {
                  id: "toggle-dark-canvas",
                  label: t(darkCanvas ? "reader.paperMode" : "reader.darkMode"),
                  onSelect: () => setDarkCanvas((d) => !d),
                },
              ]
            : []),
          ...(isMobile
            ? [
                {
                  id: "zoom-out",
                  label: `${t("msg.zoomOut")} (A−)`,
                  disabled: zoom === 0,
                  onSelect: () => {
                    const next = Math.max(0, zoom - 1);
                    setZoom(next);
                    saveZoom(next);
                  },
                },
                {
                  id: "zoom-in",
                  label: `${t("msg.zoomIn")} (A+)`,
                  disabled: zoom === 2,
                  onSelect: () => {
                    const next = Math.min(2, zoom + 1);
                    setZoom(next);
                    saveZoom(next);
                  },
                },
              ]
            : []),
          ...(!sent
            ? TRANSLATE_LANGS.map((tl) => ({
                id: `translate-${tl.code}`,
                label: `${t("msg.translate")} (${tl.label})`,
                disabled: translating,
                onSelect: () => runTranslate(tl.code),
              }))
            : []),
          { id: "print", label: t("msg.print"), onSelect: () => window.print() },
          !sent && !headers
            ? {
                id: "full-headers",
                label: t("msg.fullHeaders"),
                onSelect: () => {
                  setNotice(null);
                  void fetch(rawMessageHref(id), { headers: { Range: "bytes=0-32767" } })
                    .then(async (r) => {
                      if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
                      return readHeadText(r, 32768);
                    })
                    .then((raw) => {
                      const crlf = raw.indexOf("\r\n\r\n");
                      const lf = raw.indexOf("\n\n");
                      const end = crlf > 0 ? crlf : lf > 0 ? lf : raw.length;
                      setHeaders(raw.slice(0, end));
                    })
                    .catch((e: unknown) => {
                      setHeaders(null);
                      reportActionError(e, "common.error");
                    });
                },
              }
            : null,
          senderDomain
            ? {
                id: "block-sender",
                label: t("msg.blockSender"),
                onSelect: () => {
                  void api
                    .createRule({
                      match: { senderDomain },
                      action: { archive: true, tag: "Blocked" },
                    })
                    .then(() => setNotice({ tone: "ok", text: t("msg.blocked") }))
                    .catch((e: unknown) => reportActionError(e, "rule.createFail"));
                },
              }
            : null,
          ...(!sent && authorAddress
            ? [
                {
                  id: "save-contact",
                  label: t("msg.saveContact"),
                  onSelect: () => {
                    void api
                      .saveContact({
                        address: authorAddress,
                        name: senderName(data.headerFrom, authorAddress),
                      })
                      .then(() => setNotice({ tone: "ok", text: t("msg.contactSaved") }))
                      .catch((e: unknown) => reportActionError(e, "common.saveFail"));
                  },
                },
              ]
            : []),
          ...(senderDomain
            ? [
                {
                  id: "mute-sender",
                  label: t(senderMuted ? "msg.unmuteSender" : "msg.muteSender"),
                  onSelect: () => {
                    void api
                      .setNotificationPref({
                        scopeType: "sender_domain",
                        scopeValue: senderDomain,
                        action: senderMuted ? "all" : "mute",
                      })
                      .then(reloadNotifPrefs)
                      .catch((e: unknown) => reportActionError(e, "common.updateFail"));
                  },
                },
              ]
            : []),
          {
            id: "download-eml",
            label: t("msg.downloadEml"),
            onSelect: () => {
              window.location.href = rawMessageHref(data.id);
            },
          },
          {
            id: "delete",
            label: t("msg.delete"),
            onSelect: () => setConfirmDelete(true),
            danger: true,
          },
        ] as Array<MenuItem | null>
      ).filter((item): item is MenuItem => item !== null)
    : [];

  return (
    <div className={`reader-shell${pane ? " is-pane" : ""}`}>
      <div className="reader-bar">
        <div className="reader-bar-left">
          {pane ? (
            <>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("reader.prev")}
                title={t("reader.prev")}
                disabled={!onPrev}
                onClick={onPrev}
              >
                <IconChevronUp size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("reader.next")}
                title={t("reader.next")}
                disabled={!onNext}
                onClick={onNext}
              >
                <IconChevronDown size={18} />
              </button>
              {position ? (
                <span className="reader-pos">
                  {position.index} / {position.total}
                </span>
              ) : null}
            </>
          ) : (
            <Link className="btn ghost small reader-back" to="/inbox">
              <IconArrowLeft size={15} />
              <span>{t("nav.inbox")}</span>
            </Link>
          )}
        </div>

        {data ? (
          <div className="reader-bar-actions mail-actions">
            {!isMobile ? (
              <>
                {data.trashedAt ? (
                  <button type="button" className="small" onClick={() => void restoreFromTrash()}>
                    {t("msg.restoreFromTrash")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="reader-act"
                    aria-keyshortcuts="e"
                    title={t(data.archived ? "reader.undone" : "reader.done")}
                    onClick={() => void toggleArchive()}
                  >
                    <IconArchive size={16} />
                    <span>{t(data.archived ? "reader.undone" : "reader.done")}</span>
                    <kbd>E</kbd>
                  </button>
                )}
                <button
                  type="button"
                  className={`reader-act${snoozeOpen ? " is-on" : ""}`}
                  aria-keyshortcuts="h"
                  aria-expanded={snoozeOpen}
                  onClick={() => setSnoozeOpen((v) => !v)}
                >
                  <IconClock size={16} />
                  <span>{t("reader.snooze")}</span>
                  <kbd>H</kbd>
                </button>
                <button
                  type="button"
                  className={`reader-act${labelPanelOpen ? " is-on" : ""}`}
                  aria-keyshortcuts="l"
                  aria-expanded={labelPanelOpen}
                  onClick={() => void openLabelPanel()}
                >
                  <IconTag size={16} />
                  <span>{t("reader.label")}</span>
                  <kbd>L</kbd>
                </button>
                {!data.trashedAt ? (
                  <button
                    type="button"
                    className="reader-act"
                    aria-label={t("bulk.trash")}
                    title={t("bulk.trash")}
                    aria-keyshortcuts="#"
                    onClick={() => void moveToTrash()}
                  >
                    <IconTrash size={16} />
                    <kbd>#</kbd>
                  </button>
                ) : null}
                <Menu
                  ariaLabel={t("common.more")}
                  triggerClassName="icon-btn"
                  label={<IconMoreHorizontal size={18} />}
                  items={moreMenuItems}
                />
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={`icon-btn${data.starred ? " is-starred" : ""}`}
                  aria-label={t(data.starred ? "msg.unstar" : "msg.star")}
                  aria-pressed={data.starred}
                  onClick={() => void toggleStar()}
                >
                  <IconStar size={18} fill={data.starred ? "currentColor" : "none"} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t("common.more")}
                  aria-haspopup="menu"
                  aria-expanded={mobileMoreOpen}
                  onClick={() => setMobileMoreOpen(true)}
                >
                  <IconMoreHorizontal size={18} />
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className={`reader-content${isMobile && data && !replying && !forwarding ? " has-mobile-dock" : ""}`}>
      {entitlementErr ? <EntitlementErrorBanner error={entitlementErr} /> : null}
      {notice ? (
        <div
          className={`banner ${notice.tone === "error" ? "error" : "ok"}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="ghost small"
            aria-label={t("common.close")}
            onClick={() => setNotice(null)}
          >
            ✕
          </button>
        </div>
      ) : null}
      {trashedUndoId ? (
        <div className="banner ok row spread wrap g-8" role="status">
          <span>{t("trash.movedToast", { n: 1 })}</span>
          <div className="row g-6">
            <button type="button" className="small primary" onClick={() => void undoTrash()}>
              {t("trash.undo")}
            </button>
            <button
              type="button"
              className="ghost small"
              aria-label={t("common.close")}
              onClick={() => {
                clearUndoNavTimer();
                setTrashedUndoId(null);
                if (pane && onClose) onClose();
                else navigate("/inbox");
              }}
            >
              ✕
            </button>
          </div>
        </div>
      ) : null}
      {error && <ErrorBanner message={error} />}
      {loading && !data && <Loading />}

      {data && (
        <>
          <header className="reader-header">
            {data.labels && data.labels.length > 0 ? (
            <div className="reader-header-top">
              {data.labels && data.labels.length > 0 ? (
                <div className="reader-labels">
                  {data.labels.map((lbl) => (
                    <span key={lbl.id} className="pill label-pill" style={cssVars({ "--label": lbl.color })}>
                      <span className="label-dot" aria-hidden="true" />
                      {lbl.name}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            ) : null}
            <h1 className="reader-subject">{data.subject || t("inbox.noSubject")}</h1>
            <div className="reader-from">
              {!sent &&
              data.authVerdict === AuthVerdict.Trusted &&
              data.bimiLogoUrl &&
              !bimiBroken ? (
                <img
                  className="reader-bimi"
                  src={bimiLogoHref(data.id)}
                  alt={t("msg.bimiAlt")}
                  width={44}
                  height={44}
                  onError={() => setBimiBroken(true)}
                />
              ) : (
                <Monogram name={sent ? data.aliasAddress : senderName(data.headerFrom, data.envelopeFrom)} large />
              )}
              <div className="reader-meta">
                <div className="reader-from-line">
                  <b className="reader-from-name">
                    {sent ? t("msg.youSent") : senderName(data.headerFrom, data.envelopeFrom)}
                  </b>
                  {!sent && <span className="addr">&lt;{data.envelopeFrom}&gt;</span>}
                  {isCleanTrusted ? (
                    <button
                      type="button"
                      className={`auth-inline-pill${authExpanded ? " is-open" : ""}`}
                      aria-expanded={authExpanded}
                      title={t("reader.verifiedTitle")}
                      onClick={() => setAuthExpanded((v) => !v)}
                    >
                      <IconCheck size={11} />
                      <span>{t("reader.verifiedShort")}</span>
                    </button>
                  ) : null}
                </div>
                <div className="reader-to-line">
                  <span>
                    {sent
                      ? t("msg.sentFrom", { address: data.aliasAddress })
                      : t("msg.arrivedAt", { address: data.aliasAddress })}
                    {data.aliasLabel ? ` (${data.aliasLabel})` : ""}
                  </span>
                  {data.headerTo && (sent || data.headerTo !== data.aliasAddress) ? (
                    <span>
                      {t("msg.to")} <span className="addr">{data.headerTo}</span>
                    </span>
                  ) : null}
                </div>
              </div>
              <time className="reader-time">{fullTime(data.receivedAt)}</time>
            </div>
            {!sent && !isMobile && !aiSummary ? (
              <AiButton className="small reader-summary-btn" disabled={summarizing} onClick={runSummarize}>
                <IconSparkles size={13} />
                <span>{summarizing ? t("common.working") : t("reader.summary")}</span>
              </AiButton>
            ) : null}
            {isCleanTrusted && authExpanded ? (
              <div className="card auth-inline-detail">
                <AuthDetail verdict={data.authVerdict} auth={data.auth ?? null} />
              </div>
            ) : null}
          </header>

          {data.parseDegraded && <div className="banner error mt">{t("msg.degraded")}</div>}

          <AgentSafetyBanner messageId={data.id} />

          {data.trashedAt ? (
            <div className="banner mt row spread wrap g-8">
              <span>{t("msg.trashBanner")}</span>
              <button type="button" className="small primary" onClick={() => void restoreFromTrash()}>
                {t("msg.restoreFromTrash")}
              </button>
            </div>
          ) : null}

          {data.isSpam ? (
            <div className="banner error mt row spread wrap g-8">
              <span>{t("msg.spamBanner")}</span>
              <button type="button" className="small" onClick={() => void toggleSpam(false)}>
                {t("msg.notSpam")}
              </button>
            </div>
          ) : null}

          {data.snoozedUntil ? (
            <div className="banner mt row spread wrap g-8">
              <span>{t("snooze.banner", { at: fullTime(data.snoozedUntil) })}</span>
              <button type="button" className="small" onClick={() => void cancelSnooze()}>
                {t("snooze.cancel")}
              </button>
            </div>
          ) : null}

          {labelPanelOpen ? (
            <div className="card mt p-12" ref={revealPanel}>
              <div className="row spread mb-8">
                <b>{t("labels.manage")}</b>
                <button type="button" className="ghost small" onClick={() => setLabelPanelOpen(false)}>
                  ✕
                </button>
              </div>
              {availableLabels.length === 0 ? (
                <p className="muted m-0 t-sm">
                  {t("labels.empty")}
                </p>
              ) : (
                <div className="row wrap g-6">
                  {availableLabels.map((lbl) => {
                    const active = Boolean(data.labels?.some((x) => x.id === lbl.id));
                    return (
                      <button
                        key={lbl.id}
                        type="button"
                        className={active ? "small is-tinted" : "small ghost"}
                        aria-pressed={active}
                        style={cssVars({ "--label": lbl.color })}
                        onClick={() => void toggleMessageLabel(lbl.id, active)}
                      >
                        <span className="label-dot" aria-hidden="true" style={cssVars({ "--label": lbl.color })} />
                        {active ? "✓ " : "+ "}
                        {lbl.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {teamOpen ? (
            <div className="card mt stack p-12 g-10">
              <div className="row spread">
                <b>{t("team.title")}</b>
                <button type="button" className="ghost small" onClick={() => setTeamOpen(false)}>
                  ✕
                </button>
              </div>
              {activeViewers.length > 0 ? (
                <div className="row wrap g-6 t-xs">
                  <span className="pill neutral">
                    {lang() === "vi" ? "Đang hoạt động:" : "Active now:"}{" "}
                    {activeViewers
                      .map((v) => {
                        const stateLabel =
                          lang() === "vi"
                            ? v.mode === "replying"
                              ? "đang trả lời"
                              : "đang xem"
                            : v.mode === "replying"
                              ? "replying"
                              : "viewing";
                        return `${v.actorEmail} (${stateLabel})`;
                      })
                      .join(", ")}
                  </span>
                </div>
              ) : null}
              <div className="row wrap g-6">
                <input
                  className="search fill-200"
                  type="email"
                  placeholder={t("team.assignee")}
                  value={assigneeInput}
                  onChange={(e) => setAssigneeInput(e.target.value)}
                />
                <select
                  aria-label="Ticket status"
                  value={ticketStatus}
                  onChange={(e) => setTicketStatus(e.target.value as SharedTicketStatus)}
                >
                  <option value="OPEN">OPEN</option>
                  <option value="PENDING">PENDING</option>
                  <option value="RESOLVED">RESOLVED</option>
                </select>
                <select
                  aria-label="Ticket priority"
                  value={ticketPriority}
                  onChange={(e) => setTicketPriority(e.target.value as SharedTicketPriority)}
                >
                  <option value="NORMAL">NORMAL</option>
                  <option value="HIGH">HIGH</option>
                  <option value="URGENT">URGENT</option>
                </select>
                <button type="button" className="small primary" onClick={() => void saveTeamAssignment()}>
                  {t("team.saveAssign")}
                </button>
              </div>
              <div className="row wrap g-6 items-center">
                <span className="faint t-xs">
                  {lang() === "vi" ? "Hạn SLA:" : "SLA target:"}
                </span>
                {[1, 4, 24].map((hrs) => (
                  <button
                    key={hrs}
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      const due = new Date(Date.now() + hrs * 3_600_000).toISOString();
                      setSlaDueAt(due);
                      void saveTeamAssignment({ slaDueAt: due });
                    }}
                  >
                    +{hrs}h
                  </button>
                ))}
                {slaDueAt ? (
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => {
                      setSlaDueAt(null);
                      void saveTeamAssignment({ slaDueAt: null });
                    }}
                  >
                    {lang() === "vi" ? "Xóa SLA" : "Clear SLA"}
                  </button>
                ) : null}
                {slaDueAt ? (() => {
                  const remainMin = Math.round((Date.parse(slaDueAt) - Date.now()) / 60_000);
                  const overdue = remainMin < 0;
                  const urgent = !overdue && remainMin <= 60;
                  const label = overdue
                    ? `${lang() === "vi" ? "Quá hạn SLA" : "SLA overdue"} (${Math.abs(remainMin)}m)`
                    : remainMin >= 60
                      ? `SLA: ${Math.floor(remainMin / 60)}h ${remainMin % 60}m`
                      : `SLA: ${remainMin}m`;
                  return (
                    <span
                      className={`pill ${overdue ? "bad" : urgent ? "warn" : "neutral"} t-2xs`}
                    >
                      {label}
                    </span>
                  );
                })() : null}
              </div>
              {assignment ? (
                <div className="faint t-xs">
                  Status: {assignment.status} · Priority: {assignment.priority ?? "NORMAL"} · Assignee:{" "}
                  {assignment.assigneeEmail ?? "Unassigned"}
                </div>
              ) : null}
              <div className="stack g-6">
                {internalNotes.length === 0 ? (
                  <p className="muted m-0 t-xs">
                    {t("team.noNotes")}
                  </p>
                ) : (
                  internalNotes.map((n) => (
                    <div key={n.id} className="banner row spread g-8">
                      <div>
                        <b className="t-xs">{n.authorEmail}</b>
                        <div className="pre-wrap t-sm">{n.body}</div>
                      </div>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => {
                          if (!data) return;
                          void api
                            .deleteInternalNote(data.id, n.id)
                            .then(() => {
                              setInternalNotes((prev) => prev.filter((x) => x.id !== n.id));
                            })
                            .catch((e: unknown) =>
                              setNotice({
                                tone: "error",
                                text: e instanceof Error ? e.message : t("common.deleteFail"),
                              }),
                            );
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  ))
                )}
                <div className="row wrap g-6">
                  <input
                    className="search fill-220"
                    placeholder={t("team.notePlaceholder")}
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="small"
                    disabled={!noteDraft.trim()}
                    onClick={() => void postTeamNote()}
                  >
                    {t("team.addNote")}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {snoozeOpen ? (
            <div className="card mt p-12" ref={revealPanel}>
              <div className="row spread mb-8">
                <b>{t("snooze.title")}</b>
                <button type="button" className="ghost small" onClick={() => setSnoozeOpen(false)}>
                  ✕
                </button>
              </div>
              <div className="row wrap g-6">
                <button
                  type="button"
                  className="small"
                  onClick={() =>
                    void applySnooze(new Date(Date.now() + 3 * 3_600_000).toISOString())
                  }
                >
                  {t("snooze.laterToday")}
                </button>
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    const d = new Date();
                    d.setDate(d.getDate() + 1);
                    d.setHours(9, 0, 0, 0);
                    void applySnooze(d.toISOString());
                  }}
                >
                  {t("snooze.tomorrow")}
                </button>
                <button
                  type="button"
                  className="small"
                  onClick={() =>
                    void applySnooze(new Date(Date.now() + 7 * 86_400_000).toISOString())
                  }
                >
                  {t("snooze.nextWeek")}
                </button>
                <input
                  type="datetime-local"
                  value={customSnoozeAt}
                  min={toLocalDatetimeMin()}
                  onChange={(e) => setCustomSnoozeAt(e.target.value)}
                />
                <button
                  type="button"
                  className="small primary"
                  disabled={!customSnoozeAt}
                  onClick={() => {
                    const ms = Date.parse(customSnoozeAt);
                    if (Number.isNaN(ms) || ms <= Date.now()) {
                      setNotice({ tone: "error", text: t("composer.scheduleAtInvalid") });
                      return;
                    }
                    void applySnooze(new Date(ms).toISOString());
                  }}
                >
                  {t("snooze.apply")}
                </button>
              </div>
            </div>
          ) : null}

          {data.dsnForMessageId ? (
            <div className="banner error mt">
              <span>{t("msg.dsnNotice")}</span>{" "}
              <Link to={`/messages/${data.dsnForMessageId}`}>{t("msg.dsnViewSent")}</Link>
            </div>
          ) : null}

          {/* Clean trusted mail uses the inline ✓ SPF/DKIM pill in the sender row so the body starts
              above the fold on phones; spoofed, unverified, or homograph mail renders the full banner. */}
          {!sent && showAuth && !isCleanTrusted ? (
            <div className="mt">
              <AuthBanner verdict={data.authVerdict} auth={data.auth} />
            </div>
          ) : null}

          {(() => {
            const dec = localDecision ?? data.aiDecision ?? null;
            if (!dec) return null;
            const highRisk = dec.phishingProb >= 0.45;
            return (
              <div className={`banner ${highRisk ? "error" : ""} mt`}>
                <div className="row wrap g-8 items-center">
                  <b>{t("ai.jevStripTitle")}:</b>
                  <span className="pill accent">{dec.category.toUpperCase()}</span>
                  <span className={`pill ${dec.urgencyLabel === "critical" || dec.urgencyLabel === "high" ? "conflict" : "neutral"}`}>
                    {t("ai.urgency", { level: dec.urgencyLabel })}
                  </span>
                  <span className={`pill ${highRisk ? "error" : "ready"}`}>
                    {t("ai.phishingRisk", { pct: Math.round(dec.phishingProb * 100) })}
                  </span>
                  <span className="pill neutral">
                    {dec.needsReply
                      ? t("ai.needsReplyYes", { pct: Math.round(dec.needsReplyProb * 100) })
                      : t("ai.needsReplyNo")}
                  </span>
                  <span className="faint addr t-xs">
                    ({dec.engine === "typesafe-jev" ? `TypeSafe ${dec.model}` : "Calibrated Fallback"})
                  </span>
                </div>
              </div>
            );
          })()}

          {aiSummary ? (
            <AiCard
              title={t("ai.summaryTitle")}
              meta={`${aiSummary.provider} · ${aiSummary.latencyMs}ms`}
            >
              <p className="ai-card-lede">{aiSummary.data.summary}</p>
              {aiSummary.data.keyPoints.length > 0 ? (
                <div>
                  <b>{t("ai.keyPoints")}:</b>
                  <ul className="ai-card-list">
                    {aiSummary.data.keyPoints.map((pt, idx) => (
                      <li key={idx}>{pt}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {aiSummary.data.actionItems.length > 0 ? (
                <div>
                  <b>{t("ai.actionItems")}:</b>
                  <ul className="ai-card-list">
                    {aiSummary.data.actionItems.map((act, idx) => (
                      <li key={idx}>{act}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </AiCard>
          ) : null}

          {smartReplies ? (
            <div className="mt">
              <Fold
                title={`${t("ai.smartRepliesTitle")} (${smartReplies.provider} - ${smartReplies.latencyMs}ms)`}
                open
              >
                <div className="stack g-8">
                  {smartReplies.data.replies.map((opt, idx) => (
                    <div key={`${opt.tone}-${idx}`} className="card p-10">
                      <div className="row spread wrap mb-6">
                        <div>
                          <span className="pill accent">{opt.tone}</span>{" "}
                          <b>{opt.label}</b>
                        </div>
                        <button
                          type="button"
                          className="small primary"
                          disabled={!canReply}
                          onClick={() => {
                            setSmartReplyDraft(opt.body);
                            setReplying(true);
                          }}
                        >
                          {t("ai.useDraft")}
                        </button>
                      </div>
                      <div className="pre-wrap t-sm">{opt.body}</div>
                    </div>
                  ))}
                </div>
              </Fold>
            </div>
          ) : null}

          {/* Says why this mail is where it is, in the words the rule had at the time — so an
              archive still explains itself after the rule is edited or deleted. */}
          {data.appliedRuleNote && (
            <div className="banner mt">
              <span className="muted">{t("msg.filedAuto", { note: data.appliedRuleNote })}</span>{" "}
              <Link to="/settings/rules">{t("msg.reviewRules")}</Link>
            </div>
          )}

          {hidingSecrets &&
          (codes.length > 0 ||
            links.length > 0 ||
            data.attachments.length > 0 ||
            data.textBody ||
            data.htmlBody) ? (
            <div className="banner error mt">
              <div>
                <strong>{t("msg.secretsHidden")}</strong>
                {t("msg.secretsHiddenBody")}
              </div>
              <button
                type="button"
                className="small danger mt-8"
                onClick={() => setRevealedUnverifiedId(id)}
              >
                {t("msg.showAnyway", { n: codes.length + links.length })}
              </button>
            </div>
          ) : null}

          {!hidingSecrets && hasArmoredPgpMessage(data.textBody) ? (
            <div className="banner mt stack g-8">
              <b>
                🔒{" "}
                {lang() === "vi"
                  ? "Thư này chứa nội dung mã hóa MailVault E2E (RSA-OAEP-2048)."
                  : "This message contains a MailVault E2E encrypted payload."}
              </b>
              {pgpDecrypted !== null ? (
                <div>
                  <div className="faint t-xs mb-4">
                    {lang() === "vi"
                      ? "Nội dung MailVault E2E đã giải mã (chỉ trong RAM trình duyệt)"
                      : "Decrypted MailVault E2E content (local RAM only)"}
                  </div>
                  <div className="pre-wrap">{pgpDecrypted}</div>
                </div>
              ) : (
                <div className="row wrap g-6">
                  <input
                    className="search maxw-240"
                    type="password"
                    placeholder={t("eco.pgpPassHint")}
                    value={pgpPass}
                    disabled={pgpDecrypting}
                    onChange={(e) => setPgpPass(e.target.value)}
                  />
                  <button
                    type="button"
                    className="small primary"
                    disabled={!pgpPass || pgpDecrypting}
                    onClick={() => void decryptPgpBody()}
                  >
                    {pgpDecrypting
                      ? lang() === "vi"
                        ? "Đang giải mã..."
                        : "Decrypting..."
                      : t("eco.pgpDecryptBtn")}
                  </button>
                </div>
              )}
            </div>
          ) : null}

          {/* A code is the reason the mailbox exists, so it is neither folded nor sent below
              the body: it is the first thing after the verdict, and one tap from being copied. */}
          {codes.length > 0 && !hidingSecrets && (
            <div className="code-strip mt" role="group" aria-label={t("msg.codes")}>
              {codes.map((c, i) => (
                <CodeCard key={`${c.value}-${i}`} code={c} />
              ))}
            </div>
          )}

          {!hidingSecrets && (
          <section className="mail-body mt" style={cssVars({ "--reader-size": `${[14, 15, 17][zoom] ?? 14}px` })}>
            <div className="row spread wrap body-bar">
              <h2>{t("msg.body")}</h2>
              <div className="row wrap body-tools">
                {!isMobile ? (
                  <>
                    <button
                      type="button"
                      className="small ghost"
                      aria-label={t("msg.zoomOut")}
                      disabled={zoom === 0}
                      onClick={() => {
                        const next = Math.max(0, zoom - 1);
                        setZoom(next);
                        saveZoom(next);
                      }}
                    >
                      A−
                    </button>
                    <button
                      type="button"
                      className="small ghost"
                      aria-label={t("msg.zoomIn")}
                      disabled={zoom === 2}
                      onClick={() => {
                        const next = Math.min(2, zoom + 1);
                        setZoom(next);
                        saveZoom(next);
                      }}
                    >
                      A+
                    </button>
                  </>
                ) : null}
                {html && !showText && !isMobile ? (
                  <button
                    type="button"
                    className="small ghost"
                    onClick={() => setDarkCanvas((d) => !d)}
                  >
                    {darkCanvas ? <IconSun size={13} /> : <IconMoon size={13} />}
                    <span>{t(darkCanvas ? "reader.paperMode" : "reader.darkMode")}</span>
                  </button>
                ) : null}
                {html && (
                  <button type="button" className="small ghost" onClick={() => setShowText((s) => !s)}>
                    {t(showText ? "msg.showHtml" : "msg.showPlain")}
                  </button>
                )}
                {html && !remoteImages && (
                  <button type="button" className="small" onClick={() => setRemoteImages(true)}>
                    {t("msg.loadImages")}
                  </button>
                )}
                {remoteImages && (
                  <button type="button" className="small ghost" onClick={() => setRemoteImages(false)}>
                    {t("msg.hideImages")}
                  </button>
                )}
              </div>
            </div>

            {remoteImages && html && <div className="banner">{t("msg.imagesWarn")}</div>}

            {/* An HTML part with nothing renderable in it is a tall white box, not a message:
                the text part answers for it, and if there is none the screen says so. */}
            {showText || !html ? (
              data.textBody ? (
                <TextBody text={data.textBody} />
              ) : (
                <p className="muted">{t("msg.noBody")}</p>
              )
            ) : (
              <MessageHtml
                html={html}
                fontSize={[14, 15, 17][zoom] ?? 14}
                allowRemoteImages={remoteImages}
                darkCanvas={darkCanvas}
              />
            )}
          </section>
          )}

          {!hidingSecrets && data.attachments.length > 0 && (
            <section className="mt attach-section">
              <h2 className="section-title">{t("msg.attachments")}</h2>
              <div className="attach-grid">
                {data.attachments.map((a) => (
                  <div key={a.id} className="attach">
                    <FileIcon filename={a.filename} />
                    <span className="attach-meta">
                      <span className="file-name">{a.filename}</span>
                      <span className="faint file-size">{attachmentSizeLabel(a.contentType, a.size)}</span>
                    </span>
                    <span className="attach-actions">
                    {/* Authenticated same-origin download; never a public URL. */}
                    <a className="btn small" href={attachmentHref(data.id, a.id)} rel="noreferrer">
                      {t("msg.download")}
                    </a>
                    <button
                      type="button"
                      className="small ghost"
                      onClick={() => setPreviewAttachment(a)}
                    >
                      {t("msg.preview")}
                    </button>
                    {SAFE_INLINE_IMAGE_RE.test(a.contentType) ? (
                      <a
                        className="btn small"
                        href={`${attachmentHref(data.id, a.id)}?inline=1`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t("msg.viewImage")}
                      </a>
                    ) : null}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* C11: the translation lives under the body it answers, for this reader only. */}
          {translated ? (
            <div className="mt">
              <Fold title={`${t("msg.translated")} (${translated.to.toUpperCase()})`} open>
                <div className="row spread wrap mb-8 g-6">
                  <div className="row wrap g-4">
                    {TRANSLATE_LANGS.map((tl) => (
                      <button
                        key={tl.code}
                        type="button"
                        className={`small ${translated.to === tl.code ? "tonal" : "ghost"}`}
                        disabled={translating}
                        onClick={() => runTranslate(tl.code)}
                      >
                        {tl.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t("common.close")}
                    onClick={() => setTranslated(null)}
                  >
                    ✕
                  </button>
                </div>
                <div className="text-body pre-wrap">{translated.text}</div>
              </Fold>
            </div>
          ) : null}
          {translating ? <p className="faint mt">{t("msg.translating")}</p> : null}

          {/* C7: the untouched header block, straight from the stored .eml. */}
          {headers ? (
            <div className="mt">
              <Fold title={t("msg.fullHeaders")} open>
                <pre className="text-plain maxh-320 ov-auto">{headers}</pre>
              </Fold>
            </div>
          ) : null}

          {/* C9 + Phase 4: Interactive Calendar Invite & RFC 6047 iMIP RSVP */}
          {data.calendar ? (
            <div className="mt">
              <Fold title={t("msg.inviteTitle")} open>
                <div className="stack g-8">
                  {data.calendar.summary ? <div><b>{data.calendar.summary}</b></div> : null}
                  {data.calendar.startsAt ? <div>🕒 {fullTime(data.calendar.startsAt)}</div> : null}
                  {data.calendar.endsAt ? <div>→ {fullTime(data.calendar.endsAt)}</div> : null}
                  {data.calendar.location ? <div>📍 {data.calendar.location}</div> : null}
                  {data.calendar.organizer ? (
                    <div className="faint addr t-xs">
                      {t("msg.rsvpOrganizer", { email: data.calendar.organizer })}
                    </div>
                  ) : null}
                  {localRsvpStatus ?? data.calendar.rsvpStatus ? (
                    <div>
                      <span className="pill accent">
                        {t("msg.rsvpStatus", {
                          status: (localRsvpStatus ?? data.calendar.rsvpStatus)!,
                        })}
                      </span>
                    </div>
                  ) : null}
                  <div className="row wrap g-6">
                    <button
                      type="button"
                      className="small primary"
                      disabled={rsvpBusy}
                      onClick={() => void sendRsvp("ACCEPTED")}
                    >
                      ✓ {t("msg.rsvpAccept")}
                    </button>
                    <button
                      type="button"
                      className="small"
                      disabled={rsvpBusy}
                      onClick={() => void sendRsvp("TENTATIVE")}
                    >
                      ? {t("msg.rsvpTentative")}
                    </button>
                    <button
                      type="button"
                      className="small danger"
                      disabled={rsvpBusy}
                      onClick={() => void sendRsvp("DECLINED")}
                    >
                      ✕ {t("msg.rsvpDecline")}
                    </button>
                  </div>
                </div>
              </Fold>
            </div>
          ) : null}
          {data.vcard ? (
            <div className="mt">
              <Fold title={t("msg.vcardTitle")} open={insights}>
                <div className="stack">
                  {data.vcard.name ? <div><b>{data.vcard.name}</b></div> : null}
                  {data.vcard.org ? <div className="muted">{data.vcard.org}</div> : null}
                  {data.vcard.email ? <div className="addr">{data.vcard.email}</div> : null}
                  {data.vcard.email ? (
                    <button
                      type="button"
                      className="small"
                      onClick={() => {
                        void api
                          .saveContact({ address: data.vcard!.email ?? "", name: data.vcard!.name })
                          .then(() => setNotice({ tone: "ok", text: t("msg.contactSaved") }))
                          .catch((e: unknown) =>
                            setNotice({
                              tone: "error",
                              text: e instanceof Error ? e.message : t("common.saveFail"),
                            }),
                          );
                      }}
                    >
                      {t("msg.saveContact")}
                    </button>
                  ) : null}
                </div>
              </Fold>
            </div>
          ) : null}

          {/* Everything that explains the message rather than being it. */}
          {links.length > 0 && !hidingSecrets && (
            <div className="mt">
              <Fold title={t("msg.links")} count={links.length} open={insights}>
                <div className="stack">
                  {links.map((l, i) => (
                    <LinkCard key={`${l.url}-${i}`} link={l} />
                  ))}
                </div>
              </Fold>
            </div>
          )}

          {!sent && data.listUnsubscribe ? (
            // Unsubscribe stays gated on TRUSTED, unlike reading a code: clicking it sends a
            // request to a party this app cannot verify, and confirms to them that the address
            // is live. Showing somebody their own OTP asks nothing of the sender.
            data.authVerdict === AuthVerdict.Trusted ? (
              <div className="mt">
                <Fold title={t("msg.unsubscribeTitle")} open={insights}>
                  <UnsubscribeCard
                    messageId={data.id}
                    url={parseUnsubscribe(data.listUnsubscribe).url}
                    mailto={parseUnsubscribe(data.listUnsubscribe).mailto}
                    oneClick={data.oneClickUnsubscribe}
                    unsubscribedAt={data.unsubscribedAt}
                  />
                </Fold>
              </div>
            ) : (
              <div className="banner mt">
                <span className="muted">{t("msg.unsubscribeHidden")}</span>
              </div>
            )
          ) : null}

          {sent &&
          (data.sendStatus === SendStatus.Failed ||
            data.sendStatus === SendStatus.Bounced ||
            data.sendStatus === SendStatus.Rejected ||
            data.sendStatus === SendStatus.Suppressed) ? (
            <div className="banner error mt">
              <div>
                <strong>{t("msg.resendNotice")}</strong>
                {t("msg.resendBody")}
              </div>
              <button type="button" className="small mt-8" onClick={() => setConfirmResend(true)}>
                {t("msg.resendAction")}
              </button>
            </div>
          ) : null}

          {sent ? (
            <div className="mt">
              <Fold title={t("msg.deliveryTitle")} count={data.recipients.length} open={insights}>
                <DeliveryReport status={data.sendStatus} error={data.sendError} recipients={data.recipients} />
              </Fold>
            </div>
          ) : null}

          {!sent && showAuth ? (
            <div className="mt">
              <Fold title={t("msg.authTitle")} open={insights}>
                <AuthDetail verdict={data.authVerdict} auth={data.auth ?? null} />
              </Fold>
            </div>
          ) : null}
        </>
      )}

      {/*
        The conversation under the message you asked for. A reply that appears somewhere
        else is the failure this removes: the whole exchange, in order, on one screen —
        including your own outgoing answers, which live in the same table.
      */}
      {data && thread && thread.items.length > 1 ? (
        <section className="thread mt">
          <div className="row spread wrap mb-8">
            <h2 className="thread-title m-0">
              {t("msg.threadTitle")} <span className="faint">{thread.items.length}</span>
            </h2>
            <button type="button" className="ghost small" onClick={() => void toggleStackedThread()}>
              {t(stackedThread ? "msg.threadCollapseAll" : "msg.threadExpandAll")}
            </button>
          </div>
          {stackedThread ? (
            <div className="stack g-10">
              {thread.items.map((m) => {
                const outgoing = m.direction === MessageDirection.Out;
                const full = m.id === data.id ? data : stackedDetails[m.id];
                const stackErr = m.id === data.id ? null : stackedErrors[m.id];
                const isOpen = expandedStackIds.has(m.id);
                const fullHtml = full?.htmlBody && htmlHasContent(full.htmlBody) ? full.htmlBody : null;
                const isStackSpoofed =
                  !!full && full.direction !== MessageDirection.Out && full.authVerdict === AuthVerdict.Spoofed;
                const isStackHidden =
                  isStackSpoofed && (m.id === data.id ? hidingSecrets : !revealedStackIds.has(m.id));
                const itemRemoteImages = m.id === data.id ? remoteImages : stackRemoteImages.has(m.id);
                return (
                  <article key={m.id} className="thread-stack-card">
                    <button
                      type="button"
                      className="thread-stack-head"
                      onClick={() => {
                        const willOpen = !expandedStackIds.has(m.id);
                        setExpandedStackIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(m.id)) next.delete(m.id);
                          else next.add(m.id);
                          return next;
                        });
                        if (willOpen && m.id !== data.id && !stackedDetails[m.id]) {
                          loadStackedMessage(m.id, stackRemoteImages.has(m.id));
                        }
                      }}
                    >
                      <span>
                        <b>
                          {outgoing
                            ? `${t("msg.youSent")} -> ${m.headerTo || m.aliasAddress}`
                            : senderName(m.headerFrom, m.envelopeFrom)}
                        </b>
                        {m.subject ? (
                          <span className="muted ml-8 t-sm">
                            {m.subject}
                          </span>
                        ) : null}
                      </span>
                      <span className="faint t-xs">
                        {fullTime(m.receivedAt)} {isOpen ? "▾" : "▸"}
                      </span>
                    </button>
                    {isOpen ? (
                      <div className="thread-stack-body">
                        {stackErr && !full ? (
                          <div className="banner error" role="alert">
                            <span>{stackErr}</span>
                            <button
                              type="button"
                              className="small"
                              onClick={() => loadStackedMessage(m.id, itemRemoteImages)}
                            >
                              {t("common.retry")}
                            </button>
                          </div>
                        ) : !full ? (
                          <Loading />
                        ) : isStackHidden ? (
                          <div className="banner error">
                            <div>
                              <strong>{t("msg.secretsHidden")}</strong> {t("msg.secretsHiddenBody")}
                            </div>
                            <button
                              type="button"
                              className="small danger"
                              onClick={() => {
                                if (m.id === data.id) {
                                  setRevealedUnverifiedId(data.id);
                                } else {
                                  setRevealedStackIds((prev) => new Set(prev).add(m.id));
                                }
                              }}
                            >
                              {t("msg.showAnyway", {
                                n: (full.extractedCodes?.length ?? 0) + (full.verificationLinks?.length ?? 0),
                              })}
                            </button>
                          </div>
                        ) : fullHtml ? (
                          <>
                            {stackErr ? (
                              <div className="banner error" role="alert">
                                <span>{stackErr}</span>
                                <button
                                  type="button"
                                  className="small"
                                  onClick={() => loadStackedMessage(m.id, itemRemoteImages)}
                                >
                                  {t("common.retry")}
                                </button>
                              </div>
                            ) : null}
                            <div className="row wrap g-6">
                              {!itemRemoteImages ? (
                                <button
                                  type="button"
                                  className="small"
                                  onClick={() => {
                                    if (m.id === data.id) {
                                      setRemoteImages(true);
                                    } else {
                                      setStackRemoteImages((prev) => {
                                        const next = new Set(prev);
                                        next.add(m.id);
                                        return next;
                                      });
                                      loadStackedMessage(m.id, true);
                                    }
                                  }}
                                >
                                  {t("msg.loadImages")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="small ghost"
                                  onClick={() => {
                                    if (m.id === data.id) {
                                      setRemoteImages(false);
                                    } else {
                                      setStackRemoteImages((prev) => {
                                        const next = new Set(prev);
                                        next.delete(m.id);
                                        return next;
                                      });
                                      loadStackedMessage(m.id, false);
                                    }
                                  }}
                                >
                                  {t("msg.hideImages")}
                                </button>
                              )}
                            </div>
                            {itemRemoteImages ? <div className="banner">{t("msg.imagesWarn")}</div> : null}
                            <MessageHtml
                              html={fullHtml}
                              fontSize={[14, 15, 17][zoom] ?? 14}
                              allowRemoteImages={itemRemoteImages}
                              darkCanvas={darkCanvas}
                            />
                          </>
                        ) : full.textBody ? (
                          <TextBody text={full.textBody} />
                        ) : (
                          <p className="muted">{t("msg.noBody")}</p>
                        )}
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          ) : (
          <ol className="thread-list">
            {thread.items.map((m) => {
              const current = m.id === data.id;
              const outgoing = m.direction === MessageDirection.Out;
              const entry = (
                <ThreadEntry
                  outgoing={outgoing}
                  label={
                    outgoing
                      ? `${t("msg.youSent")} → ${m.headerTo || m.aliasAddress}`
                      : senderName(m.headerFrom, m.envelopeFrom)
                  }
                  subject={m.subject}
                  when={m.receivedAt}
                />
              );
              return (
                <li key={m.id} aria-current={current ? "true" : undefined} className={current ? "is-current" : ""}>
                  {/* Same content either way; only the gesture differs, and it is the one the
                      surrounding screen can honour — a pane swaps, a page navigates. */}
                  {onOpenMessage ? (
                    <button
                      type="button"
                      className="thread-link"
                      onClick={() => onOpenMessage(m.id)}
                    >
                      {entry}
                    </button>
                  ) : (
                    <Link to={`/messages/${m.id}`} className="thread-link">
                      {entry}
                    </Link>
                  )}
                
                  {threadExcerpts[m.id] ? (
                    <pre className="thread-excerpt">{threadExcerpts[m.id]}</pre>
                  ) : null}</li>
              );
            })}
          </ol>
          )}
        </section>
      ) : null}

      {previewAttachment && data ? (
        <AttachmentPreviewModal
          messageId={data.id}
          attachment={previewAttachment}
          onClose={() => setPreviewAttachment(null)}
        />
      ) : null}

      {forwarding ? (
        <Suspense fallback={null}>
          <Composer
            forwardOf={data}
            sendableAliases={outbox.aliases}
            remaining={outbox.capabilities?.remaining ?? 0}
            bindingMissing={outbox.capabilities?.bindingMissing}
            onScheduled={() => {
              setNotice({ tone: "ok", text: t("msg.scheduled") });
              window.dispatchEvent(new Event("mailvault:scheduled-changed"));
            }}
            onClose={() => setForwarding(false)}
            onSent={() => {
              setForwarding(false);
              reload();
              outbox.reload();
              setNotice({ tone: "ok", text: t("msg.forwardSent") });
            }}
          />
        </Suspense>
      ) : null}

      {replying ? (
        <Suspense fallback={null}>
          <Composer
            replyTo={data}
            initialCc={replyAllCcValue}
            initialBody={smartReplyDraft || undefined}
            sendableAliases={outbox.aliases}
            remaining={outbox.capabilities?.remaining ?? 0}
            bindingMissing={outbox.capabilities?.bindingMissing}
            onScheduled={() => {
              setNotice({ tone: "ok", text: t("msg.scheduled") });
              window.dispatchEvent(new Event("mailvault:scheduled-changed"));
            }}
            onClose={() => { setReplying(false); setReplyAllCcValue(""); setSmartReplyDraft(""); }}
            onSent={() => {
              setReplying(false);
              setReplyAllCcValue("");
              setSmartReplyDraft("");
              reload();
              reloadThread();
              // The day's budget moved with the send, and the composer shows it.
              outbox.reload();
              setNotice({ tone: "ok", text: t("msg.replySent") });
            }}
          />
        </Suspense>
      ) : null}

      {confirmResend && (
        <ConfirmDialog
          title={t("msg.resendTitle")}
          confirmLabel={t("msg.resendConfirm")}
          description={t("msg.resendBody")}
          onConfirm={resend}
          onClose={() => setConfirmResend(false)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={t("msg.deleteTitle")}
          confirmLabel={t("msg.deleteConfirm")}
          description={t("msg.deleteBody")}
          onConfirm={remove}
          onClose={() => setConfirmDelete(false)}
        />
      )}

      {isMobile ? (
        <BottomSheet
          open={mobileMoreOpen}
          title={t("common.more")}
          onClose={() => setMobileMoreOpen(false)}
        >
          <div className="reader-more-menu" role="menu">
            {moreMenuItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={`reader-more-item${item.danger ? " is-danger" : ""}`}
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
      ) : null}
      </div>

      {!isMobile && data && !replying && !forwarding && (canReply || canForward) ? (
        <div className="reader-replybox" role="group" aria-label={t("msg.reply")}>
          <button
            type="button"
            className="reader-replybox-main"
            disabled={!canReply}
            title={canReply ? undefined : t("composer.noAliases")}
            aria-keyshortcuts="r"
            onClick={() => setReplying(true)}
          >
            <IconReply size={16} />
            <span className="reader-replybox-hint">
              {t("reader.replyTo", {
                name: sent ? data.headerTo || data.aliasAddress : senderName(data.headerFrom, data.envelopeFrom),
              })}
            </span>
            <kbd>R</kbd>
          </button>
          {replyAllCc ? (
            <button
              type="button"
              className="reader-replybox-alt"
              disabled={!canReply}
              aria-keyshortcuts="a"
              onClick={() => {
                setReplyAllCcValue(replyAllCc);
                setReplying(true);
              }}
            >
              {t("msg.replyAll")} <kbd>A</kbd>
            </button>
          ) : null}
          <button
            type="button"
            className="reader-replybox-alt"
            disabled={!canForward}
            aria-keyshortcuts="f"
            onClick={() => setForwarding(true)}
          >
            {t("msg.forward")} <kbd>F</kbd>
          </button>
        </div>
      ) : null}

      {isMobile && data && !replying && !forwarding ? (
        <div className="reader-mobile-dock" role="toolbar" aria-label={t("common.showActions")}>
          {data.trashedAt ? (
            <button type="button" className="reader-dock-btn" onClick={() => void restoreFromTrash()}>
              <IconArchive size={19} />
              <span>{t("msg.restoreFromTrash")}</span>
            </button>
          ) : (
            <button type="button" className="reader-dock-btn" onClick={() => void toggleArchive()}>
              <IconArchive size={19} />
              <span>{t(data.archived ? "reader.undone" : "reader.done")}</span>
            </button>
          )}
          <button
            type="button"
            className={`reader-dock-btn${snoozeOpen ? " is-on" : ""}`}
            aria-expanded={snoozeOpen}
            onClick={() => setSnoozeOpen((v) => !v)}
          >
            <IconClock size={19} />
            <span>{t("reader.snooze")}</span>
          </button>
          <button
            type="button"
            className="primary reader-dock-reply"
            disabled={!canReply}
            title={canReply ? undefined : t("composer.noAliases")}
            onClick={() => setReplying(true)}
          >
            <IconReply size={16} />
            <span>{t("msg.reply")}</span>
          </button>
          <button
            type="button"
            className={`reader-dock-btn${labelPanelOpen ? " is-on" : ""}`}
            aria-expanded={labelPanelOpen}
            onClick={() => void openLabelPanel()}
          >
            <IconTag size={19} />
            <span>{t("reader.label")}</span>
          </button>
          <button
            type="button"
            className="reader-dock-btn"
            disabled={Boolean(data.trashedAt)}
            onClick={() => void moveToTrash()}
          >
            <IconTrash size={19} />
            <span>{t("reader.delete")}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Prompt-injection quarantine, shown to the owner too: the same verdict the agent API acts on.
 * Silent when there is no verdict, the feature is unavailable, or the mail was released.
 */
function AgentSafetyBanner({ messageId }: { messageId: string }) {
  const { data } = useAsync(() => Promise.resolve().then(() => api.messageSafety(messageId)), [messageId]);
  const v = data?.verdict;
  if (!v || !v.quarantined) return null;
  return (
    <div className="banner error mt" role="note">
      <strong>{t("msg.safety.title")}</strong>
      <span>{t("msg.safety.body", { hidden: v.hiddenChars > 0 ? t("msg.safety.hidden") : "" })}</span>
    </div>
  );
}
