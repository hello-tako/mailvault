import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiClientError, api } from "../lib/api";
import { formatBytes, fullTime } from "../lib/format";
import { SEND_LIMITS } from "@mailvault/shared/constants";
import type { MailTemplate, MessageDetail, RecipientSuggestion, SendOutcome } from "@mailvault/shared";
import { t } from "../lib/i18n";
import { clearDraft, draftIsBlank, readDraft, saveDraft } from "../lib/drafts";
import type { SendableAlias } from "../lib/useOutbox";
import { BottomSheet, Modal, EntitlementErrorBanner } from "./ui";
import { MQ_MOBILE } from "../lib/breakpoints";
import { useMediaQuery } from "../lib/useMediaQuery";
import { isEntitlementError } from "../lib/entitlementError";

/** A reason to refuse the send button, phrased in the interface language. */
const ERROR_KEYS: Record<string, string> = {
  UNKNOWN_SENDER: "send.err.unknownSender",
  SENDING_DISABLED: "send.err.sendingDisabled",
  BINDING_MISSING: "send.err.binding",
  NO_RECIPIENTS: "send.err.noRecipients",
  NO_TARGET: "send.err.noTarget",
  NO_ALIAS: "send.err.noAlias",
  TOO_MANY_RECIPIENTS: "send.err.tooMany",
  DAILY_LIMIT: "send.err.dailyLimit",
  SPOOFED_PARENT: "send.err.spoofedParent",
  EMPTY_BODY: "send.err.empty",
  TOO_LARGE: "send.err.tooLarge",
  BAD_ADDRESS: "send.err.badAddress",
  TOO_MANY_ATTACHMENTS: "send.err.tooManyAttachments",
  BAD_ATTACHMENT: "send.err.badAttachment",
  E_RECIPIENT_SUPPRESSED: "send.err.suppressed",
  E_DAILY_LIMIT_EXCEEDED: "send.err.dailyLimit",
  E_SENDER_NOT_VERIFIED: "send.err.sendingDisabled",
  E_TOO_MANY_RECIPIENTS: "send.err.tooMany",
  E_CONTENT_TOO_LARGE: "send.err.tooLarge",
};

function splitAddresses(raw: string): string[] {
  return raw
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A chosen file, read into memory and waiting for the send button. */
interface PendingFile {
  name: string;
  type: string;
  /** Bytes on disk, which is what the owner reads in the chip. */
  size: number;
  /** Base64 fallback payload when not binary-staged to R2. */
  content: string;
  /** Server-side binary R2 staged attachment ID (`PUT /api/attachments/stage`). */
  stagedId?: string;
  expiresAt?: string;
  /** An image may live inside the text rather than under it (B3): the cid name the body
   * references and the wire part will both carry. */
  inline?: boolean;
  cidToken?: string;
}

/** Base64 of a file, chunked so a large one cannot blow the argument list. */
async function readAsBase64(file: File): Promise<PendingFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return {
    name: file.name,
    type: file.type || "application/octet-stream",
    size: bytes.byteLength,
    content: btoa(binary),
  };
}

/**
 * What this compose will weigh once it is a message.
 *
 * Base64 writes four characters for every three bytes, so a file is always a third bigger on
 * the wire than on disk. This is deliberately the rough figure the compose screen can update on
 * every keystroke; the Worker measures the assembled bytes and has the last word.
 */
const SAFE_INLINE_IMAGE_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;
const SAFE_CID_SRC_RE = /^cid:[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/i;
const LOCAL_DRAFT_PREFIX = "mailvault-draft";

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function plainToSimpleHtml(plain: string): string {
  return plain
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
}

function htmlToPlain(rawHtml: string): string {
  if (!rawHtml) return "";
  const withBreaks = rawHtml
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|blockquote)>/gi, "\n");
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(withBreaks, "text/html");
    return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
  }
  return withBreaks.replace(/<[^>]+>/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

function isSafeLinkUrl(raw: string): boolean {
  if (!/^(?:https?:\/\/|mailto:)/i.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") return Boolean(u.hostname);
    if (u.protocol === "mailto:") return raw.slice("mailto:".length).trim().length > 0;
    return false;
  } catch {
    return false;
  }
}

function sanitizeEditorHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  if (typeof DOMParser === "undefined") return plainToSimpleHtml(rawHtml);
  const ALLOWED = new Set([
    "b", "strong", "i", "em", "u", "br", "p", "div", "ul", "ol", "li", "blockquote", "a", "img",
  ]);
  const DROP_SUBTREE = new Set([
    "script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript",
  ]);
  const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
  const serializeNode = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_SUBTREE.has(tag)) return "";
    if (tag === "br") return "<br>";
    if (tag === "img") {
      const src = (el.getAttribute("src") ?? "").trim();
      if (SAFE_CID_SRC_RE.test(src)) {
        const alt = escapeAttr(el.getAttribute("alt") ?? "");
        return `<img src="${src}" alt="${alt}" />`;
      }
      return "";
    }
    const inner = Array.from(el.childNodes).map(serializeNode).join("");
    if (!ALLOWED.has(tag)) return inner;
    if (tag === "a") {
      const href = (el.getAttribute("href") ?? "").trim();
      if (/^(?:https?:\/\/|mailto:)/i.test(href)) {
        return `<a href="${escapeAttr(href)}" rel="noopener noreferrer">${inner}</a>`;
      }
      return inner;
    }
    return `<${tag}>${inner}</${tag}>`;
  };
  return Array.from(parsed.body.childNodes).map(serializeNode).join("");
}

function rawPayloadBytes(text: string, files: PendingFile[]): number {
  return new TextEncoder().encode(text).byteLength + files.reduce((n, f) => n + f.size, 0);
}

function totalBase64Chars(files: PendingFile[]): number {
  return files.reduce((n, f) => n + f.content.length, 0);
}

/**
 * The original, folded into the reply the way any mail client does it.
 *
 * The quote is built from the body the owner is looking at, so it cannot be pointed at
 * somebody else's message, and it is capped: quoting a 400 kB log dump into a reply would
 * push the answer past the size a single message may be.
 */
function quoteOf(m: MessageDetail, max = 6000): string {
  const body = (m.textBody ?? "").trim();
  if (!body) return "";
  const clipped = body.length > max ? `${body.slice(0, max)}\n…` : body;
  const who = m.headerFrom ?? m.envelopeFrom;
  const when = fullTime(m.receivedAt);
  const quoted = clipped
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  return `\n\n── ${t("composer.quotedFrom", { who, when })} ──\n${quoted}`;
}

/**
 * One recipient line, completed from this mailbox's own correspondence.
 *
 * Only the fragment being typed is matched, and only the tail of the field is replaced on
 * pick, so completing "cus" never rewrites the addresses already committed before it. The
 * list is a real combobox because Enter here means "accept the suggestion", not "send" — a
 * mailbox must not fire off a message because somebody finished an address.
 */
function RecipientField({
  id,
  label,
  hint,
  value,
  onPick,
  inputRef,
  mode = "owner",
}: {
  /** Stable because it is what the label points at: derived from a translated string, two
   *  Vietnamese labels could collapse to the same id and unlatch both fields. */
  id: string;
  label: string;
  hint: string;
  value: string;
  onPick: (next: string) => void;
  inputRef?: React.RefObject<HTMLInputElement>;
  mode?: "owner" | "byoc";
}) {
  const [items, setItems] = useState<RecipientSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // Everything after the last separator is the token worth completing.
  const tailStart =
    Math.max(value.lastIndexOf(","), value.lastIndexOf(";"), value.lastIndexOf("\n")) + 1;
  const tail = value.slice(tailStart);
  const token = tail.trim();

  useEffect(() => {
    if (token.length < 2) {
      setItems([]);
      setOpen(false);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      const fetchList =
        mode === "byoc"
          ? api.byocCorrespondents(token, 12).then((r) =>
              r.items.map(
                (c): RecipientSuggestion => ({
                  address: c.address,
                  name: c.name,
                  lastSeen: c.lastSeen,
                  outgoing: c.outgoing,
                }),
              ),
            )
          : api.recipients(token).then((r) => r.items);
      fetchList
        .then((nextItems) => {
          if (stale) return;
          setItems(nextItems);
          setActive(0);
          setOpen(nextItems.length > 0);
        })
        .catch(() => {
          if (stale) return;
          setItems([]);
          setOpen(false);
        });
    }, 200);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [mode, token]);

  function complete(suggestion: RecipientSuggestion) {
    onPick(`${value.slice(0, tailStart)}${suggestion.address}, `);
    setOpen(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || items.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab" || e.key === ",") {
      e.preventDefault();
      complete(items[active] ?? items[0]!);
      return;
    }
    if (e.key === "Escape") {
      // Stops before the modal's own Escape handler, so the first Escape closes the list and
      // the second one leaves the composer.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  }

  return (
    <div className="field recipient-field">
      <label htmlFor={id}>{label}</label>
      <input
        ref={inputRef}
        id={id}
        value={value}
        onChange={(e) => {
          onPick(e.target.value);
          setOpen(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        placeholder={hint}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && items[active] ? `${id}-opt-${active}` : undefined}
      />
      {/* The input names this list through aria-controls; giving the list the same accessible
          name as the field would make the field itself ambiguous to locate. */}
      {open ? (
        <ul className="recip-list" id={`${id}-list`} role="listbox">
          {items.map((it, i) => (
            <li
              key={it.address}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? "is-active" : ""}
              onMouseDown={(e) => {
                // mousedown, not click: the input's blur would otherwise close the list first.
                e.preventDefault();
                complete(it);
              }}
            >
              <span className="recip-name">{it.name ?? it.address}</span>
              {it.name && it.name !== it.address ? (
                <span className="recip-addr faint">{it.address}</span>
              ) : null}
              {it.outgoing ? (
                <span className="recip-tag faint">{t("composer.youWrote")}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Compose a new message, or answer one.
 *
 * In reply mode neither end is editable: the sender is the alias the message arrived on and
 * the recipient is whoever that message named, both decided by the Worker. Showing an
 * editable "To" the server would ignore would be worse than showing no field at all, so the
 * resolved party is shown as text instead.
 */
export function Composer({
  replyTo,
  forwardOf,
  sendableAliases,
  remaining,
  bindingMissing = false,
  onClose,
  onSent,
  onScheduled,
  onSubjectChange,
  draftSlot: draftSlotProp,
  initialFrom,
  initialFromName,
  initialCc,
  initialBody,
  initialBodyHtml,
  initialTo,
  initialSubject,
  docked = false,
  mode = "owner",
  byocAliasFromNames,
  recipientMode,
  byocReplyHeaders,
  onByocSent,
}: {
  replyTo?: MessageDetail | null;
  /** Forwarding one stored message: compose fields plus the original, quoted or attached. */
  forwardOf?: MessageDetail | null;
  sendableAliases: SendableAlias[];
  remaining: number;
  /** The server has no way to send at all — said once, up front, instead of on Submit. */
  bindingMissing?: boolean;
  onClose: () => void;
  onSent: (outcome: SendOutcome) => void;
  /** A scheduled send left the composer waiting, not gone (B6). */
  onScheduled?: (scheduled: { id: string; sendAt: string }) => void;
  /** Called whenever the subject text changes (e.g. to update a docked window title). */
  onSubjectChange?: (subject: string) => void;
  /** Explicit server/local autosave slot (e.g. docked window ID). Pass `null` to disable drafts. */
  draftSlot?: string | null;
  /** Optional prefilled sender address. */
  initialFrom?: string;
  /** Optional prefilled sender display name. */
  initialFromName?: string;
  /** Reply-all's copy line, prefilled (C8). */
  initialCc?: string;
  /** Optional AI Smart Reply draft body to prefill above the quoted message. */
  initialBody?: string;
  /** Optional sanitized HTML body to prefill and open the rich editor immediately. */
  initialBodyHtml?: string;
  /** Optional prefilled recipient address (e.g. from Contacts VIP Hub). */
  initialTo?: string;
  /** Optional prefilled subject. */
  initialSubject?: string;
  /** Render inside a floating bottom-right docked window instead of a blocking modal. */
  docked?: boolean;
  /** Owner D1 outbox or BYOC customer sovereign outbox. */
  mode?: "owner" | "byoc";
  /** Optional map of BYOC alias address -> default sender display name. */
  byocAliasFromNames?: Record<string, string | null>;
  recipientMode?: string | null;
  /** Optional threading headers for BYOC replies. */
  byocReplyHeaders?: { inReplyTo?: string; references?: string[] };
  /** Callback invoked when BYOC send succeeds. */
  onByocSent?: (res: { id: string; messageId: string | null; sent: boolean }) => void;
}) {
  const isByoc = mode === "byoc";
  const uid = useId();
  const replyCcId = `${uid}-reply-cc`;
  const replySubjectId = `${uid}-reply-subject`;
  const fromId = `${uid}-from`;
  const toId = `${uid}-to`;
  const ccId = `${uid}-cc`;
  const bccId = `${uid}-bcc`;
  const subjectId = `${uid}-subject`;
  const fromNameId = `${uid}-fromname`;
  const bodyId = `${uid}-body`;
  const templateId = `${uid}-template`;
  const templateNameId = `${uid}-template-name`;
  const linkUrlId = `${uid}-link-url`;
  const filesId = `${uid}-files`;
  const delayId = `${uid}-delay`;
  const scheduleId = `${uid}-schedule`;
  const isMobile = useMediaQuery(MQ_MOBILE);

  const isReply = !!replyTo;
  const isForward = !!forwardOf;
  // The slot this composer autosaves into (B4): explicit slot when docked, one per message
  // being answered/forwarded, or "compose" for a standalone new message.
  const sourceAttachments = useMemo(
    () => (replyTo?.attachments ?? forwardOf?.attachments ?? []),
    [replyTo, forwardOf],
  );

  const draftSlot = useMemo(
    () =>
      draftSlotProp !== undefined
        ? draftSlotProp
        : replyTo
          ? `reply-${replyTo.id}`
          : forwardOf
            ? `forward-${forwardOf.id}`
            : "compose",
    [draftSlotProp, replyTo, forwardOf],
  );
  const localDraftKey =
    draftSlotProp !== undefined
      ? draftSlotProp
        ? `${LOCAL_DRAFT_PREFIX}:${draftSlotProp}`
        : null
      : !replyTo && !forwardOf
        ? LOCAL_DRAFT_PREFIX
        : null;

  // A new compose picks up where the last one left off. Replies and forwards have their own
  // message context, so neither reads nor clears the standalone compose draft slot.
  const [restoredDraft] = useState(() => {
    if (!localDraftKey) return null;
    if (!isByoc && (replyTo || forwardOf || initialTo || initialCc || initialSubject || initialBody || initialBodyHtml)) return null;
    return readDraft(localDraftKey);
  });
  const initialQuote = useMemo(() => (replyTo ? quoteOf(replyTo) : ""), [replyTo]);
  const defaultForwardSubject = useMemo(
    () =>
      forwardOf?.subject
        ? /^fwd:/i.test(forwardOf.subject)
          ? forwardOf.subject
          : `Fwd: ${forwardOf.subject}`
        : "",
    [forwardOf],
  );
  const [initialRichBody] = useState(() =>
    initialBodyHtml ? sanitizeEditorHtml(initialBodyHtml) : "",
  );
  const initialRich = restoredDraft ? sanitizeEditorHtml(restoredDraft.html ?? "") : initialRichBody
    ? initialQuote
      ? `${initialRichBody}${plainToSimpleHtml(initialQuote)}`
      : initialRichBody
    : "";
  const [from, setFrom] = useState(
    replyTo?.aliasAddress ?? restoredDraft?.from ?? initialFrom ?? sendableAliases[0]?.address ?? "",
  );
  const [to, setTo] = useState(restoredDraft?.to ?? initialTo ?? "");
  const [cc, setCc] = useState(restoredDraft?.cc ?? initialCc ?? "");
  const [bcc, setBcc] = useState(restoredDraft?.bcc ?? "");
  // A reply starts from the subject it answers (the Worker adds "Re:" if it is missing);
  // the owner can still reword it, and bring more people into the copy line.
  const [subject, setSubject] = useState(
    restoredDraft?.subject ?? initialSubject ?? (defaultForwardSubject || (replyTo?.subject ?? "")),
  );
  const [fromName, setFromName] = useState(
    () =>
      initialFromName ??
      (initialFrom ? byocAliasFromNames?.[initialFrom.toLowerCase()] ?? "" : "") ??
      "",
  );
  const fromNameTouchedRef = useRef(Boolean(initialFromName));
  const [attachOriginal, setAttachOriginal] = useState(true);
  // B6 + Phase 3: send now, delay via queue, or schedule custom date up to 365 days (`delaySec === -1`).
  const [delaySec, setDelaySec] = useState(0);
  const [customSendAt, setCustomSendAt] = useState("");
  const [refIds, setRefIds] = useState<Set<string>>(new Set());
  const [text, setText] = useState(() =>
    restoredDraft?.text ?? (initialBody
      ? `${initialBody}${initialQuote}`
      : initialBodyHtml
        ? `${htmlToPlain(initialRichBody)}${initialQuote}`
        : replyTo
          ? initialQuote
          : ""),
  );
  // Phase 4: Rich WYSIWYG HTML mode, Canned Templates & Per-Alias HTML Signature
  const [richMode, setRichMode] = useState(() => Boolean(initialRich));
  const [richHtml, setRichHtml] = useState(() => initialRich);
  const richModeRef = useRef(richMode);
  richModeRef.current = richMode;
  const plainDirtyRef = useRef(false);
  const [fmtState, setFmtState] = useState({
    bold: false,
    italic: false,
    underline: false,
    ul: false,
    ol: false,
    quote: false,
  });
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const savedRangeRef = useRef<Range | null>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);

  const [includeSignature, setIncludeSignature] = useState(true);
  const [templates, setTemplates] = useState<MailTemplate[]>([]);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [saveTplOpen, setSaveTplOpen] = useState(false);
  const [saveTplName, setSaveTplName] = useState("");
  const [savingTpl, setSavingTpl] = useState(false);
  const saveTplInputRef = useRef<HTMLInputElement>(null);

  const editorRef = useRef<HTMLDivElement>(null);
  const toInputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<PendingFile[]>(()=> isByoc ? [] :
    (restoredDraft?.files ?? []).map(f=>({...f,content:""})));
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draftHint, setDraftHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawError, setRawError] = useState<unknown>(null);
  const dirtyRef = useRef(
    !isByoc && Boolean(initialBody || initialBodyHtml || initialTo || initialCc || initialSubject),
  );

  // Never silently replace the identity of a BYOC reply or a restored draft.
  const senderUnavailable = isByoc && !sendableAliases.some((a) => a.address === from);
  useEffect(() => {
    if (isReply || (isByoc && from) || sendableAliases.length === 0) return;
    if (!from || !sendableAliases.some((a) => a.address === from)) {
      setFrom(sendableAliases[0]!.address);
    }
  }, [isReply, isByoc, sendableAliases, from]);

  // Auto-populate BYOC alias `fromName` whenever `from` changes unless manually edited.
  useEffect(() => {
    if (!isByoc || fromNameTouchedRef.current || !from) return;
    const defaultName = byocAliasFromNames?.[from.toLowerCase()];
    setFromName(defaultName ?? "");
  }, [byocAliasFromNames, from, isByoc]);

  // Notify parent (e.g. ComposeDockProvider) whenever the subject changes.
  const onSubjectChangeRef = useRef(onSubjectChange);
  onSubjectChangeRef.current = onSubjectChange;
  const didMountSubjectRef = useRef(false);
  useEffect(() => {
    if (!didMountSubjectRef.current) {
      didMountSubjectRef.current = true;
      if (restoredDraft?.subject) onSubjectChangeRef.current?.(subject);
      return;
    }
    onSubjectChangeRef.current?.(subject);
  }, [subject, restoredDraft]);

  // Populate editor DOM once on mount when opened with initialBodyHtml.
  const populatedInitialRichRef = useRef(false);
  useEffect(() => {
    if (populatedInitialRichRef.current || !initialRich || !richMode) return;
    if (editorRef.current) {
      editorRef.current.innerHTML = initialRich;
      populatedInitialRichRef.current = true;
    }
  }, [initialBodyHtml, initialRich, richMode]);

  // Auto-clear transient template save confirmation after 4s.
  useEffect(() => {
    if (!templateNotice) return;
    const timer = setTimeout(() => setTemplateNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [templateNotice]);

  const activeAliasSignature = useMemo(() => {
    const addr = isReply ? replyTo?.aliasAddress : from;
    return sendableAliases.find((a) => a.address === addr)?.signatureHtml ?? null;
  }, [sendableAliases, isReply, replyTo, from]);

  useEffect(() => {
    if (isByoc) return;
    let cancelled = false;
    void api
      .listTemplates()
      .then((res) => {
        if (!cancelled) setTemplates(res.items);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setTemplateError(
            err instanceof Error && err.message ? err.message : t("set.requestFailed"),
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isByoc]);

  const refreshFmtState = useCallback(() => {
    try {
      const block = String(document.queryCommandValue("formatBlock") ?? "")
        .replace(/[<>]/g, "")
        .toLowerCase();
      setFmtState({
        bold: Boolean(document.queryCommandState("bold")),
        italic: Boolean(document.queryCommandState("italic")),
        underline: Boolean(document.queryCommandState("underline")),
        ul: Boolean(document.queryCommandState("insertUnorderedList")),
        ol: Boolean(document.queryCommandState("insertOrderedList")),
        quote: block === "blockquote",
      });
    } catch {
      /* ignore unsupported queryCommandState in test environments */
    }
  }, []);

  function toggleRichMode(nextRich: boolean) {
    if (nextRich === richMode) return;
    if (nextRich) {
      const sanitized = plainDirtyRef.current ? "" : sanitizeEditorHtml(richHtml);
      const initial = sanitized || plainToSimpleHtml(text);
      plainDirtyRef.current = false;
      setRichHtml(initial);
      setRichMode(true);
      requestAnimationFrame(() => {
        if (editorRef.current && !editorRef.current.innerHTML) editorRef.current.innerHTML = initial;
        refreshFmtState();
      });
    } else {
      const currentHtml = editorRef.current?.innerHTML ?? richHtml;
      const plain = editorRef.current?.innerText ?? text;
      setRichHtml(sanitizeEditorHtml(currentHtml));
      setText(plain);
      plainDirtyRef.current = false;
      setLinkOpen(false);
      setLinkError(null);
      savedRangeRef.current = null;
      setRichMode(false);
    }
  }

  function execFormat(cmd: string, value?: string) {
    editorRef.current?.focus();
    try {
      document.execCommand(cmd, false, value);
      if (editorRef.current) {
        setRichHtml(editorRef.current.innerHTML);
        setText(editorRef.current.innerText);
        dirtyRef.current = true;
      }
      refreshFmtState();
    } catch {
      /* ignore unsupported execCommand in test environments */
    }
  }

  function toggleLinkPopover() {
    if (linkOpen) {
      setLinkOpen(false);
      setLinkUrl("");
      setLinkError(null);
      savedRangeRef.current = null;
      return;
    }
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
    } else {
      savedRangeRef.current = null;
    }
    setLinkUrl("");
    setLinkError(null);
    setLinkOpen(true);
    requestAnimationFrame(() => linkInputRef.current?.focus());
  }

  function closeLinkPopover() {
    setLinkOpen(false);
    setLinkUrl("");
    setLinkError(null);
    savedRangeRef.current = null;
    editorRef.current?.focus();
  }

  function confirmInsertLink() {
    const trimmed = linkUrl.trim();
    if (!isSafeLinkUrl(trimmed)) {
      setLinkError(t("composer.linkInvalid"));
      linkInputRef.current?.focus();
      return;
    }
    editorRef.current?.focus();
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    const saved = savedRangeRef.current;
    if (sel && saved) {
      try {
        sel.removeAllRanges();
        sel.addRange(saved);
      } catch {
        /* ignore if DOM changed since selection was saved */
      }
    }
    savedRangeRef.current = null;
    execFormat("createLink", trimmed);
    setLinkOpen(false);
    setLinkUrl("");
    setLinkError(null);
  }

  function applyTemplate(tpl: MailTemplate) {
    dirtyRef.current = true;
    if (tpl.subject && !subject.trim()) setSubject(tpl.subject);
    if (richMode) {
      const htmlChunk = tpl.bodyHtml ? sanitizeEditorHtml(tpl.bodyHtml) : plainToSimpleHtml(tpl.bodyText);
      const next = richHtml ? `${sanitizeEditorHtml(richHtml)}<br>${htmlChunk}` : htmlChunk;
      plainDirtyRef.current = false;
      setRichHtml(next);
      if (editorRef.current) editorRef.current.innerHTML = next;
      setText((cur) => (cur ? `${cur}\n${tpl.bodyText}` : tpl.bodyText));
    } else {
      plainDirtyRef.current = true;
      setRichHtml("");
      setText((cur) => (cur ? `${cur}\n${tpl.bodyText}` : tpl.bodyText));
    }
  }

  function toggleSaveTemplateRow() {
    if (saveTplOpen) {
      setSaveTplOpen(false);
      setSaveTplName("");
      return;
    }
    setTemplateError(null);
    setSaveTplName("");
    setSaveTplOpen(true);
    requestAnimationFrame(() => saveTplInputRef.current?.focus());
  }

  async function saveCurrentAsTemplate() {
    const name = saveTplName.trim();
    if (!name || savingTpl) return;
    setSavingTpl(true);
    setTemplateError(null);
    try {
      const created = await api.createTemplate({
        name,
        subject,
        bodyText: text,
        bodyHtml: richMode ? sanitizeEditorHtml(richHtml) : null,
      });
      setTemplates((prev) => [...prev, created]);
      setTemplateNotice(t("composer.templateSaved"));
      setSaveTplOpen(false);
      setSaveTplName("");
    } catch (err) {
      setTemplateError(err instanceof Error && err.message ? err.message : t("common.saveFail"));
    } finally {
      setSavingTpl(false);
    }
  }

  // A draft saved on another device fills this composer on open — before typing starts,
  // so it can never overwrite a word the owner has already changed here.
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (isByoc || hydratedRef.current || !draftSlot || restoredDraft) return;
    hydratedRef.current = true;
    void api.getDraft(draftSlot).then(({ draft }) => {
      if (!draft || dirtyRef.current) return;
      if (draft.fromAddress) setFrom(draft.fromAddress);
      if (draft.to !== null) setTo(draft.to);
      if (draft.cc !== null) setCc(draft.cc);
      else if (!initialCc) setCc("");
      if (draft.bcc !== null) setBcc(draft.bcc);
      if (draft.subject !== null) setSubject(draft.subject);
      if (!isReply) {
        if (draft.text !== null) {
          setText(draft.text);
          if (!richModeRef.current) plainDirtyRef.current = true;
        }
      } else if ((draft.text ?? "").trim()) {
        setText(draft.text!);
        if (!richModeRef.current) plainDirtyRef.current = true;
      }
    }).catch(() => undefined);
    // Runs once: a hydrate that raced typing would overwrite the owner's words.
  }, []);

  // Debounced autosave, twice over (B4): this browser's storage for an instant restore, the
  // vault's row for every other device. Untouched composers do not spam saves.
  useEffect(() => {
    if (!draftSlot || !dirtyRef.current) return;
    const timer = setTimeout(() => {
      const effectiveText = isReply && text === initialQuote ? "" : text;
      const effectiveSubject = isReply
        ? subject === (replyTo?.subject ?? "") ? "" : subject
        : isForward
          ? subject === defaultForwardSubject ? "" : subject
          : subject;
      const blank = !files.length && !to.trim() && !cc.trim() && !bcc.trim() && !effectiveSubject.trim() && !effectiveText.trim();
      if (blank) {
        if (!isByoc) void api.deleteDraft(draftSlot).catch(() => undefined);
        if (localDraftKey) clearDraft(localDraftKey);
        return;
      }
      // Draft persistence is best-effort; localStorage holds the local copy when available.
      if (!isByoc) {
        void api
          .saveDraft(draftSlot, {
            fromAddress: from || null,
            to: to || null,
            cc: cc || null,
            bcc: bcc || null,
            subject: subject || null,
            text: text || null,
            replyToMessageId: isReply ? replyTo!.id : null,
          })
          .then(() => setDraftHint(t("composer.draftSaved")))
          .catch(() => undefined);
      } else {
        setDraftHint(t("composer.draftSaved"));
      }
      if (localDraftKey && (files.length || !draftIsBlank({ from, to, cc, bcc, subject, text }))) {
        const staged = files.flatMap(({name,type,size,stagedId,expiresAt,inline,cidToken})=>
          stagedId && expiresAt ? [{name,type,size,stagedId,expiresAt,inline,cidToken}] : []);
        saveDraft({ from, to, cc, bcc, subject, text, sendKey: sendKey.current,
          html: richMode ? sanitizeEditorHtml(richHtml) : undefined, files: staged }, localDraftKey);
      } else if (localDraftKey) {
        clearDraft(localDraftKey);
      }
    }, 700);
    return () => clearTimeout(timer);
  }, [draftSlot, localDraftKey, isReply, isForward, initialQuote, defaultForwardSubject, replyTo, from, to, cc, bcc, subject, text, richMode, richHtml, files]);
  const body = useRef<HTMLTextAreaElement>(null);
  const sendKey = useRef(restoredDraft?.sendKey ?? crypto.randomUUID());

  useEffect(() => {
    const focusInitial = () => {
      if (!replyTo && !initialTo) {
        toInputRef.current?.focus();
      } else if (richModeRef.current) {
        editorRef.current?.focus();
      } else {
        body.current?.focus();
      }
    };
    if (docked) {
      focusInitial();
      return;
    }
    // Schedule after Modal's own requestAnimationFrame focus placement.
    const raf = requestAnimationFrame(focusInitial);
    return () => cancelAnimationFrame(raf);
  }, []);

  const otherParty = useMemo(() => {
    if (!replyTo) return "";
    if (replyTo.direction === "OUT") return replyTo.headerTo ?? "";
    return replyTo.replyTo ?? replyTo.headerFrom ?? replyTo.envelopeFrom;
  }, [replyTo]);

  const recipientCount =
    splitAddresses(to).length + splitAddresses(cc).length + splitAddresses(bcc).length;
  // The address the message really leaves under. It is the alias itself unless the domain was
  // pointed at one of its zone's sending subdomains, and the owner is told either way.
  const leavesAs = (address: string) =>
    sendableAliases.find((a) => a.address === address)?.sendingAddress ?? address;
  const leaving = leavesAs(isReply ? replyTo.aliasAddress : from);
  const throughSubdomain = leaving !== (isReply ? replyTo.aliasAddress : from);
  const total = rawPayloadBytes(text, files);
  const overBudget =
    total > SEND_LIMITS.maxTotalBytes || totalBase64Chars(files) > SEND_LIMITS.maxTotalBase64Chars;
  const hasBody =
    text.trim().length > 0 || (richMode && /<img\b[^>]*\bsrc=["']cid:/i.test(richHtml));
  const tooManyRecipients = recipientCount > SEND_LIMITS.maxRecipients;
  const expiredFile = files.some(f=>f.stagedId && !(Date.parse(f.expiresAt ?? "") > Date.now()));
  const canSend =
    !expiredFile && !tooManyRecipients &&
    (!isByoc || (subject.trim().length > 0 && subject.length <= 500)) &&
    !bindingMissing &&
    !senderUnavailable &&
    !overBudget &&
    uploadingCount === 0 &&
    // A forward's body is the message it carries; an intro is optional when the original
    // rides along, required when it does not (the checkbox covers that choice).
    (isReply
      ? hasBody
      : isForward
        ? splitAddresses(to).length > 0 && (attachOriginal || hasBody)
        : splitAddresses(to).length > 0 && hasBody);

  /** Markdown for one inline image, placed where the cursor is — the owner sees the
   * picture's place in the text as they write it, not after it leaves. */
  function insertAtCursor(snippet: string) {
    dirtyRef.current = true;
    plainDirtyRef.current = true;
    const el = body.current;
    if (!el) {
      setText((current) => current + snippet);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? start;
    setText((current) => current.slice(0, start) + snippet + current.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + snippet.length, start + snippet.length);
    });
  }

  function insertInlineImage(cidToken: string, altText: string) {
    if (richModeRef.current) {
      const html = `<img src="cid:${cidToken}" alt="${escapeAttr(altText)}" />`;
      editorRef.current?.focus();
      let inserted = false;
      try {
        inserted = Boolean(document.execCommand("insertHTML", false, html));
      } catch {
        inserted = false;
      }
      if (!inserted && editorRef.current) {
        editorRef.current.innerHTML += html;
      }
      dirtyRef.current = true;
      if (editorRef.current) {
        setRichHtml(editorRef.current.innerHTML);
        setText(editorRef.current.innerText);
      } else {
        setRichHtml((cur) => cur + html);
      }
      return;
    }
    insertAtCursor(`![](cid:${cidToken})`);
  }

  function removeInlineImage(cidToken: string) {
    if (richModeRef.current && editorRef.current) {
      let changed = false;
      for (const img of Array.from(editorRef.current.querySelectorAll("img"))) {
        if (img.getAttribute("src") === `cid:${cidToken}`) {
          img.remove();
          changed = true;
        }
      }
      if (changed) {
        setRichHtml(editorRef.current.innerHTML);
        setText(editorRef.current.innerText);
        dirtyRef.current = true;
      }
    }
    setRichHtml((cur) => {
      if (!cur.includes(`cid:${cidToken}`)) return cur;
      const escaped = cidToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return cur.replace(new RegExp(`<img\\b[^>]*\\bsrc=["']cid:${escaped}["'][^>]*>`, "gi"), "");
    });
    setText((current) => {
      const next = current.replace(`![](cid:${cidToken})`, "");
      if (next !== current && !richModeRef.current) plainDirtyRef.current = true;
      return next;
    });
  }

  async function onPickFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = [...(e.target.files ?? [])];
    // Cleared first, or choosing the same file again after removing it would be no change.
    e.target.value = "";
    if (picked.length === 0) return;
    setUploadError(null);
    const errors: string[] = [];
    const room = SEND_LIMITS.maxAttachments - files.length;
    if (picked.length > room) {
      errors.push(t("composer.tooManyFiles", { n: SEND_LIMITS.maxAttachments }));
    }
    const accepted: PendingFile[] = [];
    for (const f of picked.slice(0, Math.max(room, 0))) {
      // A file larger than a whole message can never be sent, and reading it into base64 to
      // find that out would freeze the tab. Everything else is kept and counted against the
      // budget below, which is where a message made of several near-limit files is caught.
      if (f.size > SEND_LIMITS.maxTotalBytes) {
        errors.push(
          t("composer.fileTooLarge", { name: f.name, max: formatBytes(SEND_LIMITS.maxTotalBytes) }),
        );
        continue;
      }
      const isInlineImg = SAFE_INLINE_IMAGE_RE.test(f.type);
      const cidToken = isInlineImg
        ? `cidfile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        : undefined;
      setUploadingCount((c) => c + 1);
      try {
        const staged = await api.stageAttachment(f, {
          filename: f.name,
          contentType: f.type || "application/octet-stream",
          inline: isInlineImg,
          cidToken,
        });
        accepted.push({
          name: f.name,
          type: staged.contentType,
          size: staged.size,
          content: "",
          stagedId: staged.id,
          expiresAt: staged.expiresAt,
          ...(isInlineImg && cidToken ? { inline: true, cidToken } : {}),
        });
      } catch (err) {
        const status = err instanceof ApiClientError ? err.status : undefined;
        // Only fall back to base64 when the server explicitly reports staging is unsupported.
        if (status === 404 || status === 501) {
          try {
            const base = await readAsBase64(f);
            accepted.push(
              isInlineImg && cidToken ? { ...base, inline: true, cidToken } : base,
            );
          } catch (readErr) {
            const msg =
              readErr instanceof Error && readErr.message
                ? readErr.message
                : t("send.err.badAttachment");
            errors.push(`${f.name}: ${msg}`);
          }
        } else {
          const msg =
            err instanceof Error && err.message ? err.message : t("send.err.badAttachment");
          errors.push(`${f.name}: ${msg}`);
        }
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
    if (errors.length > 0) {
      setUploadError(errors.join(" "));
    }
    if (accepted.length > 0) {
      dirtyRef.current=true;
      setFiles((current) => [...current, ...accepted]);
      const images = accepted.filter((f) => f.inline && f.cidToken);
      if (images.length) {
        if (richModeRef.current) {
          for (const img of images) {
            insertInlineImage(img.cidToken!, img.name);
          }
        } else {
          insertAtCursor(images.map((f) => `![](cid:${f.cidToken})`).join("\n"));
        }
      }
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSend || busy) return;
    setBusy(true);
    setError(null);
    setRawError(null);
    const attachments = files
      .filter((f) => !f.stagedId)
      .map((f) => ({
        filename: f.name,
        type: f.type,
        content: f.content,
        ...(f.inline && f.cidToken ? { inline: true, cidToken: f.cidToken } : {}),
      }));
    const stagedAttachmentIds = files
      .map((f) => f.stagedId)
      .filter((id): id is string => Boolean(id));
    try {
      const ccList = splitAddresses(cc);
      const bccList = splitAddresses(bcc);
      const attachmentRefs = (
        (replyTo?.attachments ?? forwardOf?.attachments ?? [])
          .filter((a) => refIds.has(a.id))
          .map((a) => ({ messageId: (replyTo ?? forwardOf)!.id, attachmentId: a.id }))
      ) as Array<{ messageId: string; attachmentId: string }>;
      const filePayload = {
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(stagedAttachmentIds.length > 0 ? { stagedAttachmentIds } : {}),
        ...(attachmentRefs.length > 0 ? { attachmentRefs } : {}),
      };
      const sigHtml = includeSignature && activeAliasSignature ? activeAliasSignature : null;
      const sigPlain = sigHtml
        ? `\n\n-- \n${sigHtml.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim()}`
        : "";
      const finalText = sigPlain ? `${text}${sigPlain}` : text;
      const sanitizedRich = richMode ? sanitizeEditorHtml(richHtml) : "";
      const baseHtml =
        richMode && sanitizedRich.trim()
          ? sanitizedRich
          : sigHtml
            ? plainToSimpleHtml(text)
            : undefined;
      const finalHtml =
        baseHtml !== undefined
          ? sigHtml
            ? `${baseHtml}<div class="mv-sig" style="margin-top:16px;padding-top:10px;border-top:1px solid #ddd">${sigHtml}</div>`
            : baseHtml
          : undefined;

      if (isByoc) {
        if (localDraftKey) saveDraft({ from, to, cc, bcc, subject, text, html:sanitizedRich, sendKey: sendKey.current }, localDraftKey);
        const res = await api.byocSendEmail({
          from,
          ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
          to: splitAddresses(to),
          ...(ccList.length > 0 ? { cc: ccList } : {}),
          ...(bccList.length > 0 ? { bcc: bccList } : {}),
          subject,
          text: finalText,
          ...(finalHtml ? { html: finalHtml } : {}),
          ...(byocReplyHeaders?.inReplyTo ? { inReplyTo: byocReplyHeaders.inReplyTo } : {}),
          ...(byocReplyHeaders?.references?.length
            ? { references: byocReplyHeaders.references }
            : {}),
        }, sendKey.current);
        dirtyRef.current = false;
        if (localDraftKey) clearDraft(localDraftKey);
        onByocSent?.(res);
        onSent({
          messageId: res.id,
          providerMessageId: res.messageId,
          status: res.sent ? "SENT" : "FAILED",
          threadRootId: res.id,
        } as unknown as SendOutcome);
        return;
      }
      if (delaySec > 0 || delaySec === -1) {
        let customIso: string | undefined;
        if (delaySec === -1) {
          const targetMs = Date.parse(customSendAt);
          if (
            !customSendAt ||
            Number.isNaN(targetMs) ||
            targetMs <= Date.now() + 5_000 ||
            targetMs > Date.now() + 365 * 86_400_000
          ) {
            setError(t("composer.scheduleAtInvalid"));
            return;
          }
          customIso = new Date(targetMs).toISOString();
        }
        const kind: "reply" | "forward" | "compose" =
          isReply && replyTo ? "reply" : isForward && forwardOf ? "forward" : "compose";
        const payload =
          isReply && replyTo
            ? {
                text: finalText,
                ...(finalHtml ? { html: finalHtml } : {}),
                ...(ccList.length > 0 ? { cc: ccList } : {}),
                ...(subject.trim() ? { subject: subject.trim() } : {}),
                ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
                ...filePayload,
                replyToMessageId: replyTo.id,
              }
            : isForward && forwardOf
              ? {
                  fromAddress: from,
                  to: splitAddresses(to),
                  ...(ccList.length > 0 ? { cc: ccList } : {}),
                  ...(bccList.length > 0 ? { bcc: bccList } : {}),
                  ...(subject.trim() ? { subject: subject.trim() } : {}),
                  intro: finalText,
                  attachOriginal,
                  ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
                  ...filePayload,
                  forwardOfMessageId: forwardOf.id,
                }
              : {
                  fromAddress: from,
                  to: splitAddresses(to),
                  ...(ccList.length > 0 ? { cc: ccList } : {}),
                  ...(bccList.length > 0 ? { bcc: bccList } : {}),
                  subject,
                  text: finalText,
                  ...(finalHtml ? { html: finalHtml } : {}),
                  ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
                  ...filePayload,
                };
        const scheduled = await api.scheduleSend(
          kind,
          payload as Record<string, unknown>,
          customIso ? undefined : delaySec,
          customIso,
        );
        dirtyRef.current = false;
        if (draftSlot) void api.deleteDraft(draftSlot).catch(() => undefined);
        if (localDraftKey) clearDraft(localDraftKey);
        if ((!docked || !onScheduled) && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("mailvault:scheduled-changed"));
        }
        onScheduled?.(scheduled);
        if (!docked || !onScheduled) onClose();
        return;
      }
      if (isForward && forwardOf) {
        const outcome = await api.forwardMessage(
          forwardOf.id,
          {
            fromAddress: from,
            to: splitAddresses(to),
            ...(ccList.length > 0 ? { cc: ccList } : {}),
            ...(bccList.length > 0 ? { bcc: bccList } : {}),
            ...(subject.trim() ? { subject: subject.trim() } : {}),
            intro: finalText,
            attachOriginal,
            ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
            ...filePayload,
          },
          sendKey.current,
        );
        dirtyRef.current = false;
        if (draftSlot) void api.deleteDraft(draftSlot).catch(() => undefined);
        if (localDraftKey) clearDraft(localDraftKey);
        onSent(outcome);
        return;
      }
      const outcome = isReply
        ? await api.reply(
            replyTo.id,
            {
              text: finalText,
              ...(finalHtml ? { html: finalHtml } : {}),
              ...(ccList.length > 0 ? { cc: ccList } : {}),
              ...(subject.trim() ? { subject: subject.trim() } : {}),
              ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
              ...filePayload,
            },
            sendKey.current,
          )
        : await api.compose(
            {
              fromAddress: from,
              to: splitAddresses(to),
              ...(ccList.length > 0 ? { cc: ccList } : {}),
              ...(bccList.length > 0 ? { bcc: bccList } : {}),
              subject,
              text: finalText,
              ...(finalHtml ? { html: finalHtml } : {}),
              ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
              ...filePayload,
            },
            sendKey.current,
          );
      dirtyRef.current = false;
      if (localDraftKey) clearDraft(localDraftKey);
      if (draftSlot) void api.deleteDraft(draftSlot).catch(() => undefined);
      onSent(outcome);
    } catch (err) {
      setRawError(err);
      const code = (err as ApiClientError).code ?? "";
      const key = ERROR_KEYS[code];
      setError(isByoc && (code === "BYOC_SEND_UNKNOWN" || err instanceof TypeError || (err as ApiClientError).status >= 500)
        ? t("composer.unconfirmed") : key ? t(key) : (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const formContent = (
      <form onSubmit={submit} className="composer">
        {isByoc && recipientMode === "verified_only" && (
          <p role="status" className="field-hint">{t("composer.verifiedOnly")}</p>
        )}
        {isReply ? (
          <>
            <div className="field">
              <label>{t("composer.answerTo")}</label>
              <div className="composer-static mono">{otherParty}</div>
              <div className="field-hint">
                {throughSubdomain
                  ? t("composer.leavesVia", { sending: leaving, alias: replyTo.aliasAddress })
                  : t("composer.fromRow", { alias: replyTo.aliasAddress })}
              </div>
            </div>
            <details className="composer-cc" open={Boolean(initialCc || restoredDraft?.cc || restoredDraft?.bcc)}>
              <summary>{t("composer.cc")}</summary>
              <RecipientField
                id={replyCcId}
                label={t("composer.cc")}
                hint="someone-else@example.com"
                value={cc}
                onPick={(next) => {
                  dirtyRef.current = true;
                  setCc(next);
                }}
              />
            </details>
            <div className="field">
              <label htmlFor={replySubjectId}>{t("composer.subject")}</label>
              <input
                id={replySubjectId}
                value={subject}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setSubject(e.target.value);
                }}
                maxLength={998}
              />
            </div>
          </>
        ) : (
          <>
            <div className="field">
              <label htmlFor={fromId}>{t("composer.from")}</label>
              {sendableAliases.length === 0 ? (
                <div className="composer-static">{t("composer.noAliases")}</div>
              ) : (
                <>
                  <select
                    id={fromId}
                    value={from}
                    onChange={(e) => {
                      dirtyRef.current = true;
                      setFrom(e.target.value);
                    }}
                  >
                    {senderUnavailable && <option value={from} disabled>{from}</option>}
                    {sendableAliases.map((a) => (
                      <option key={a.address} value={a.address}>
                        {a.label ? `${a.label} — ${a.address}` : a.address}
                      </option>
                    ))}
                  </select>
                  {senderUnavailable && <div className="field-hint" role="alert">{t("composer.senderUnavailable")}</div>}
                  {throughSubdomain ? (
                    <div className="field-hint">
                      {t("composer.leavesVia", { sending: leaving, alias: from })}
                    </div>
                  ) : null}
                </>
              )}
            </div>
            <RecipientField
              id={toId}
              inputRef={toInputRef}
              label={t("composer.to")}
              hint="someone@example.com"
              value={to}
              mode={mode}
              onPick={(next) => {
                dirtyRef.current = true;
                setTo(next);
              }}
            />
            {recipientCount > 0 ? (
              <div className="field-hint" role={tooManyRecipients ? "alert" : undefined}>
                {tooManyRecipients ? t("send.err.tooMany") : t("composer.recipients", { n: recipientCount })}
              </div>
            ) : null}
            <details className="composer-cc" open={Boolean(initialCc)}>
              <summary>{t("composer.ccBcc")}</summary>
              <RecipientField
                id={ccId}
                label={t("composer.cc")}
                hint="someone-else@example.com"
                value={cc}
                mode={mode}
                onPick={(next) => {
                  dirtyRef.current = true;
                  setCc(next);
                }}
              />
              <RecipientField
                id={bccId}
                label={t("composer.bcc")}
                hint="quiet-copy@example.com"
                value={bcc}
                mode={mode}
                onPick={(next) => {
                  dirtyRef.current = true;
                  setBcc(next);
                }}
              />
            </details>
            {isForward ? (
              <div className="field">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={attachOriginal}
                    onChange={(e) => setAttachOriginal(e.target.checked)}
                  />
                  {t("composer.attachOriginal")}
                </label>
                <div className="field-hint">{t("composer.attachOriginalHint")}</div>
              </div>
            ) : null}
            <div className="field">
              <label htmlFor={subjectId}>{t("composer.subject")}{isByoc ? " *" : ""}</label>
              <input
                id={subjectId}
                value={subject}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setSubject(e.target.value);
                }}
                required={isByoc}
                maxLength={isByoc ? 500 : SEND_LIMITS.maxSubjectChars}
              />
              {isByoc && subject.length > 500 && (
                <div className="field-hint" role="alert">{subject.length} / 500</div>
              )}
            </div>
            <div className="field">
              <label htmlFor={fromNameId}>{t("composer.fromName")}</label>
              <input
                id={fromNameId}
                value={fromName}
                onChange={(e) => {
                  dirtyRef.current = true;
                  fromNameTouchedRef.current = true;
                  setFromName(e.target.value);
                }}
                maxLength={120}
                placeholder={t("composer.fromNameHint")}
              />
            </div>
          </>
        )}

        <div className="field">
          <div className="row spread wrap" style={{ marginBottom: 4, gap: 6 }}>
            <label htmlFor={bodyId} style={{ margin: 0 }}>{t("composer.body")}</label>
            <div className="row wrap" style={{ gap: 4 }}>
              {!isByoc && templates.length > 0 ? (
                <select
                  id={templateId}
                  aria-label={t("composer.templates")}
                  defaultValue=""
                  style={{ width: "auto", padding: "2px 6px" }}
                  onChange={(e) => {
                    const tpl = templates.find((x) => x.id === e.target.value);
                    if (tpl) applyTemplate(tpl);
                    e.target.value = "";
                  }}
                >
                  <option value="">{t("composer.templates")}</option>
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name}
                    </option>
                  ))}
                </select>
              ) : null}
              {!isByoc ? (
                <button
                  type="button"
                  className="ghost small"
                  aria-expanded={saveTplOpen}
                  onClick={toggleSaveTemplateRow}
                >
                  {t("composer.saveTemplate")}
                </button>
              ) : null}
              <button
                type="button"
                className="ghost small"
                aria-pressed={richMode}
                onClick={() => toggleRichMode(!richMode)}
              >
                {t(richMode ? "composer.plainMode" : "composer.richMode")}
              </button>
            </div>
          </div>
          {saveTplOpen ? (
            <div className="row wrap" style={{ gap: 6, marginBottom: 6 }}>
              <input
                ref={saveTplInputRef}
                id={templateNameId}
                type="text"
                value={saveTplName}
                onChange={(e) => setSaveTplName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void saveCurrentAsTemplate();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setSaveTplOpen(false);
                    setSaveTplName("");
                  }
                }}
                placeholder={t("composer.templateNamePrompt")}
                aria-label={t("composer.templateNamePrompt")}
                style={{ flex: "1 1 180px", padding: "4px 8px" }}
              />
              <button
                type="button"
                className="primary small"
                disabled={!saveTplName.trim() || savingTpl}
                onClick={() => void saveCurrentAsTemplate()}
              >
                {t(savingTpl ? "common.working" : "common.save")}
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => {
                  setSaveTplOpen(false);
                  setSaveTplName("");
                }}
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : null}
          {templateError ? (
            <div className="banner error" role="alert" style={{ marginBottom: 6, fontSize: 12 }}>
              <span>{templateError}</span>
              <button
                type="button"
                className="ghost small"
                aria-label={t("common.close")}
                onClick={() => setTemplateError(null)}
              >
                ✕
              </button>
            </div>
          ) : null}
          {templateNotice ? (
            <div className="banner ok" role="status" style={{ marginBottom: 6, fontSize: 12 }}>
              <span>{templateNotice}</span>
              <button
                type="button"
                className="ghost small"
                aria-label={t("common.close")}
                onClick={() => setTemplateNotice(null)}
              >
                ✕
              </button>
            </div>
          ) : null}
          {richMode ? (
            <>
              <div className="wysiwyg-bar" role="toolbar" aria-label={t("composer.richMode")}>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.bold")}
                  title={t("composer.bold")}
                  aria-pressed={fmtState.bold}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("bold")}
                >
                  <b>B</b>
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.italic")}
                  title={t("composer.italic")}
                  aria-pressed={fmtState.italic}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("italic")}
                >
                  <i>I</i>
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.underline")}
                  title={t("composer.underline")}
                  aria-pressed={fmtState.underline}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("underline")}
                >
                  <u>U</u>
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.listUl")}
                  title={t("composer.listUl")}
                  aria-pressed={fmtState.ul}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("insertUnorderedList")}
                >
                  • List
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.listOl")}
                  title={t("composer.listOl")}
                  aria-pressed={fmtState.ol}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("insertOrderedList")}
                >
                  1. List
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.quote")}
                  title={t("composer.quote")}
                  aria-pressed={fmtState.quote}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => execFormat("formatBlock", "BLOCKQUOTE")}
                >
                  ❝
                </button>
                <button
                  type="button"
                  className="ghost small"
                  aria-label={t("composer.link")}
                  title={t("composer.link")}
                  aria-expanded={linkOpen}
                  aria-pressed={linkOpen}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={toggleLinkPopover}
                >
                  🔗
                </button>
              </div>
              {linkOpen ? (
                <div
                  className="stack"
                  style={{
                    gap: 4,
                    padding: "6px 8px",
                    borderLeft: "var(--border-w) solid var(--border)",
                    borderRight: "var(--border-w) solid var(--border)",
                    borderTop: "1px solid var(--border-soft)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="row wrap" style={{ gap: 6 }}>
                    <input
                      ref={linkInputRef}
                      id={linkUrlId}
                      type="text"
                      inputMode="url"
                      value={linkUrl}
                      onChange={(e) => {
                        setLinkUrl(e.target.value);
                        if (linkError) setLinkError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          confirmInsertLink();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          closeLinkPopover();
                        }
                      }}
                      placeholder={t("composer.linkPrompt")}
                      aria-label={t("composer.linkPrompt")}
                      aria-invalid={Boolean(linkError)}
                      style={{ flex: "1 1 180px", padding: "4px 8px" }}
                    />
                    <button
                      type="button"
                      className="primary small"
                      onClick={confirmInsertLink}
                    >
                      {t("composer.link")}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      onClick={closeLinkPopover}
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                  {linkError ? (
                    <div className="field-hint is-error" role="alert">
                      {linkError}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div
                ref={editorRef}
                id={bodyId}
                role="textbox"
                aria-multiline="true"
                aria-label={t("composer.body")}
                className="wysiwyg-editor"
                contentEditable
                suppressContentEditableWarning
                onKeyUp={refreshFmtState}
                onMouseUp={refreshFmtState}
                onFocus={refreshFmtState}
                onPaste={(e) => {
                  e.preventDefault();
                  const pastedHtml = e.clipboardData.getData("text/html");
                  const pastedText = e.clipboardData.getData("text/plain");
                  const safe = pastedHtml ? sanitizeEditorHtml(pastedHtml) : plainToSimpleHtml(pastedText);
                  try {
                    document.execCommand("insertHTML", false, safe);
                  } catch {
                    if (editorRef.current) editorRef.current.innerHTML += safe;
                  }
                  if (editorRef.current) {
                    dirtyRef.current = true;
                    setRichHtml(editorRef.current.innerHTML);
                    setText(editorRef.current.innerText);
                  }
                }}
                onInput={(e) => {
                  dirtyRef.current = true;
                  setRichHtml(e.currentTarget.innerHTML);
                  setText(e.currentTarget.innerText);
                }}
              />
            </>
          ) : (
            <textarea
              id={bodyId}
              ref={body}
              rows={isReply ? 6 : 10}
              value={text}
              onChange={(e) => {
                dirtyRef.current = true;
                plainDirtyRef.current = true;
                setRichHtml("");
                setText(e.target.value);
              }}
              placeholder={t("composer.bodyHint")}
            />
          )}
          {activeAliasSignature ? (
            <label className="check small" style={{ marginTop: 6 }}>
              <input
                type="checkbox"
                checked={includeSignature}
                onChange={(e) => setIncludeSignature(e.target.checked)}
              />
              {t("composer.signatureToggle")}
            </label>
          ) : null}
        </div>

        {!isByoc ? (
        <div className="field composer-files">
          {/* Left as the native control it is: the browser's own file picker is what brings
              "take a photo" and "browse files" on a phone, and restyling it as a button of ours
              would put an invisible input behind a visible label. */}
          <label htmlFor={filesId}>{t("composer.attach")}</label>
          <input id={filesId} type="file" multiple onChange={onPickFiles} />
          <div className="field-hint">
            {files.length > 0
              ? t("composer.attachBudget", {
                  size: formatBytes(total),
                  max: formatBytes(SEND_LIMITS.maxTotalBytes),
                })
              : t("composer.attachHint", {
                  n: SEND_LIMITS.maxAttachments,
                  max: formatBytes(SEND_LIMITS.maxTotalBytes),
                })}
          </div>
          {uploadingCount > 0 ? (
            <div className="field-hint" role="status" aria-busy="true">
              {`${t("common.working")} (${uploadingCount})`}
            </div>
          ) : null}
          {expiredFile && <p role="alert">{t("composer.expiredFile")}</p>}
          {uploadError ? (
            <div className="banner error" role="alert" style={{ fontSize: 13 }}>
              <span>{uploadError}</span>
              <button
                type="button"
                className="ghost small"
                aria-label={t("common.close")}
                onClick={() => setUploadError(null)}
              >
                ✕
              </button>
            </div>
          ) : null}
          {files.length > 0 ? (
            <ul className="file-list">
              {files.map((f, i) => (
                <li key={`${f.name}-${i}`}>
                  <span className="file-name">{f.name}</span>
                  <span className="faint">{formatBytes(f.size)}</span>
                  {f.cidToken ? (
                    <label className="check small">
                      <input
                        type="checkbox"
                        checked={!!f.inline}
                        onChange={(e) => {
                          dirtyRef.current=true;
                          const inline = e.target.checked;
                          setFiles((current) =>
                            current.map((file, j) => (j === i ? { ...file, inline } : file)),
                          );
                          if (!inline && f.cidToken) {
                            removeInlineImage(f.cidToken);
                          } else if (
                            inline &&
                            f.cidToken &&
                            (richMode ? !richHtml.includes(`cid:${f.cidToken}`) : !text.includes(`cid:${f.cidToken}`))
                          ) {
                            insertInlineImage(f.cidToken, f.name);
                          }
                        }}
                      />
                      {t("composer.inlineImage")}
                    </label>
                  ) : null}
                  <button
                    type="button"
                    className="ghost small"
                    aria-label={t("composer.removeFile", { name: f.name })}
                    onClick={() => {
                      dirtyRef.current=true;
                      if (f.stagedId) {
                        void api.deleteStagedAttachment(f.stagedId).catch((err: unknown) => {
                          if (err instanceof ApiClientError && err.status === 404) return;
                          setUploadError(
                            err instanceof Error && err.message ? err.message : t("common.deleteFail"),
                          );
                        });
                      }
                      setFiles((current) => current.filter((_, j) => j !== i));
                      if (f.cidToken) removeInlineImage(f.cidToken);
                    }}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {overBudget ? (
            <div className="field-hint is-error">{t("composer.overBudget")}</div>
          ) : null}
        </div>
        ) : null}

        {sourceAttachments.length > 0 ? (
          <div className="field">
            <label>{t("composer.fromThisMessage")}</label>
            <ul className="file-list">
              {sourceAttachments.map((a) => (
                <li key={a.id}>
                  <label className="check small">
                    <input
                      type="checkbox"
                      checked={refIds.has(a.id)}
                      onChange={(e) => {
                        setRefIds((current) => {
                          const next = new Set(current);
                          if (e.target.checked) next.add(a.id);
                          else next.delete(a.id);
                          return next;
                        });
                      }}
                    />
                    <span className="file-name">{a.filename}</span>
                  </label>
                  <span className="faint">{formatBytes(a.size)}</span>
                </li>
              ))}
            </ul>
            <div className="field-hint">{t("composer.fromThisMessageHint")}</div>
          </div>
        ) : null}

        {bindingMissing && (
          <p className="banner error" role="alert">
            {t("composer.unavailable")}
          </p>
        )}
        {rawError && isEntitlementError(rawError) ? (
          <EntitlementErrorBanner error={rawError} fallbackMessage={error ?? undefined} />
        ) : error ? (
          <p className="banner error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="row spread wrap composer-foot">
          <div className="row wrap" style={{ gap: 8 }}>
            {!isByoc ? (
              <span className="faint" style={{ fontSize: 13 }}>
                {t("composer.remaining", { n: remaining })}
              </span>
            ) : null}
            {draftHint ? <span className="pill neutral composer-draft-pill">{draftHint}</span> : null}
          </div>
          <div className="row-end">
            <button type="button" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!canSend || busy || sendableAliases.length === 0}
              aria-busy={busy}
            >
              {t(busy ? "composer.sending" : "composer.send")}
            </button>
            {!isByoc ? (
              <>
                <select
                  id={delayId}
                  className="composer-schedule-select"
                  aria-label={t("composer.sendDelay")}
                  value={delaySec}
                  style={{ width: "auto" }}
                  onChange={(e) => setDelaySec(Number(e.target.value))}
                >
                  <option value={0}>{t("composer.delayNow")}</option>
                  <option value={10}>{t("composer.delay10")}</option>
                  <option value={60}>{t("composer.delay1m")}</option>
                  <option value={600}>{t("composer.delay10m")}</option>
                  <option value={3600}>{t("composer.delay1h")}</option>
                  <option value={-1}>{t("composer.delayCustom")}</option>
                </select>
                {delaySec === -1 ? (
                  <input
                    id={scheduleId}
                    type="datetime-local"
                    aria-label={t("composer.scheduleAtLabel")}
                    value={customSendAt}
                    onChange={(e) => setCustomSendAt(e.target.value)}
                    style={{ padding: "4px 6px" }}
                  />
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </form>
  );

  if (docked) return formContent;

  const composerTitle = t(isForward ? "composer.forwardTitle" : isReply ? "composer.replyTitle" : "composer.title");
  if (isMobile) {
    return (
      <BottomSheet title={composerTitle} onClose={onClose}>
        {formContent}
      </BottomSheet>
    );
  }
  return (
    <Modal title={composerTitle} onClose={onClose}>
      {formContent}
    </Modal>
  );
}
