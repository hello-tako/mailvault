import { fullTime } from "../../lib/format";
import type { MessageDetail } from "@mailvault/shared";
import { t } from "../../lib/i18n";

export function splitAddresses(raw: string): string[] {
  return raw
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * What this compose will weigh once it is a message.
 *
 * Base64 writes four characters for every three bytes, so a file is always a third bigger on
 * the wire than on disk. This is deliberately the rough figure the compose screen can update on
 * every keystroke; the Worker measures the assembled bytes and has the last word.
 */
export const SAFE_INLINE_IMAGE_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;

export const SAFE_CID_SRC_RE = /^cid:[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/i;

export function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function plainToSimpleHtml(plain: string): string {
  return plain
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
}

export function htmlToPlain(rawHtml: string): string {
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

export function isSafeLinkUrl(raw: string): boolean {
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

export function sanitizeEditorHtml(rawHtml: string): string {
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

/** A chosen file, read into memory and waiting for the send button. */
export interface PendingFile {
  name: string;
  type: string;
  /** Bytes on disk, which is what the owner reads in the chip. */
  size: number;
  /** Base64 fallback payload when not binary-staged to R2. */
  content: string;
  /** Server-side binary R2 staged attachment ID (`PUT /api/attachments/stage`). */
  stagedId?: string;
  /** An image may live inside the text rather than under it (B3): the cid name the body
   * references and the wire part will both carry. */
  inline?: boolean;
  cidToken?: string;
}

export function rawPayloadBytes(text: string, files: PendingFile[]): number {
  return new TextEncoder().encode(text).byteLength + files.reduce((n, f) => n + f.size, 0);
}

export function totalBase64Chars(files: PendingFile[]): number {
  return files.reduce((n, f) => n + f.content.length, 0);
}

/**
 * The original, folded into the reply the way any mail client does it.
 *
 * The quote is built from the body the owner is looking at, so it cannot be pointed at
 * somebody else's message, and it is capped: quoting a 400 kB log dump into a reply would
 * push the answer past the size a single message may be.
 */
export function quoteOf(m: MessageDetail, max = 6000): string {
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
