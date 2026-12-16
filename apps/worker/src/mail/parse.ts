import PostalMime from "postal-mime";
import type { Address, Attachment as PmAttachment } from "postal-mime";

/** Normalized, storage-ready view of a parsed email (section 16). */
export interface ParsedAttachment {
  filename: string;
  contentType: string;
  contentId: string | null;
  bytes: Uint8Array;
  size: number;
}

export interface ParsedEmail {
  subject: string | null;
  headerFrom: string | null;
  /** Single unambiguous RFC 5322 author addr-spec, or null when missing / multi-From / multi-mailbox. */
  authorAddress: string | null;
  headerTo: string | null;
  headerCc: string | null;
  date: string | null;
  messageId: string | null;
  /** Reply bookkeeping, all with angle brackets removed so they match `messageId`. */
  inReplyTo: string | null;
  references: string[];
  replyTo: string | null;
  /** Raw `List-Unsubscribe` value; `mailto:` and `https:` URIs live in angle brackets. */
  listUnsubscribe: string | null;
  oneClickUnsubscribe: boolean;
  text: string | null;
  html: string | null;
  attachments: ParsedAttachment[];
  /** Every `Authentication-Results` line, in the order they appear in the message. */
  authResults: string[];
  /** Optional `BIMI-Selector` `s=` tag value when declared by the sender. */
  bimiSelector: string | null;
  /** Content-Type of the top-level MIME message (e.g. `multipart/report; report-type=delivery-status`). */
  rootContentType: string | null;
}

/** Message IDs arrive as `<a@b> <c@d>` (sometimes with RFC 5322 prose/comments); stored bare. */
function idList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const bracketed = [...raw.matchAll(/<\s*([^<>\s]+)\s*>/g)].map((m) => m[1]!.trim()).filter(Boolean);
  const items =
    bracketed.length > 0
      ? bracketed
      : raw
          .split(/[\s,]+/)
          .map((t) => t.trim().replace(/^<|>$/g, ""))
          .filter(Boolean);
  if (items.length <= 20) return items;
  return [items[0]!, ...items.slice(-19)];
}

function quoteDisplayName(rawName: string): string {
  const clean = rawName.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return "";
  if (/[<>()[\]:;@\\,".]/.test(clean)) {
    return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return clean;
}

function displayMailbox(name: string | undefined, address: string | undefined): string | null {
  const cleanName = name ? quoteDisplayName(name) : "";
  if (cleanName && address) return `${cleanName} <${address}>`;
  return address ?? (cleanName || null);
}

function displayAddress(a: Address | undefined): string | null {
  if (!a) return null;
  if ("group" in a && a.group) {
    const parts = a.group.map((m) => displayMailbox(m.name, m.address)).filter(Boolean);
    return parts.join(", ") || displayMailbox(a.name, undefined);
  }
  return displayMailbox(a.name, a.address);
}

function firstOf(list: Address[] | undefined): string | null {
  if (!list || list.length === 0) return null;
  return list.map(displayAddress).filter(Boolean).join(", ") || null;
}

function toBytes(content: PmAttachment["content"]): Uint8Array {
  if (content instanceof Uint8Array) return content;
  if (typeof content === "string") return new TextEncoder().encode(content);
  return new Uint8Array(content);
}

function hasMultipleUnquotedMailboxes(rawFrom: string): boolean {
  let inQuotes = false;
  let commentDepth = 0;
  for (let i = 0; i < rawFrom.length; i += 1) {
    const ch = rawFrom[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (commentDepth === 0 && ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") commentDepth += 1;
      else if (ch === ")" && commentDepth > 0) commentDepth -= 1;
      else if (commentDepth === 0 && ch === ",") return true;
    }
  }
  return false;
}

export async function parseMime(raw: Uint8Array): Promise<ParsedEmail> {
  const input =
    raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? (raw.buffer as ArrayBuffer)
      : raw;
  const parsed = await PostalMime.parse(input);

  const header = (name: string): string | undefined =>
    parsed.headers?.find((h) => h.key === name)?.value;

  const fromHeaders = (parsed.headers ?? []).filter((h) => h.key === "from");
  const singleAuthor =
    fromHeaders.length === 1 &&
    !hasMultipleUnquotedMailboxes(fromHeaders[0]!.value) &&
    parsed.from &&
    !("group" in parsed.from && parsed.from.group) &&
    parsed.from.address
      ? parsed.from.address.trim()
      : null;

  let date: string | null = null;
  const rawDate = parsed.date;
  if (rawDate) {
    const d = new Date(rawDate);
    date = Number.isNaN(d.getTime()) ? String(rawDate) : d.toISOString();
  }

  const attachments: ParsedAttachment[] = (parsed.attachments ?? []).map((a) => {
    const bytes = toBytes(a.content);
    return {
      filename: a.filename ?? "attachment",
      contentType: a.mimeType || "application/octet-stream",
      contentId: a.contentId ?? null,
      bytes,
      size: bytes.byteLength,
    };
  });

  return {
    subject: parsed.subject ?? null,
    headerFrom: displayAddress(parsed.from),
    authorAddress: singleAuthor,
    headerTo: firstOf(parsed.to),
    headerCc: firstOf(parsed.cc),
    date,
    messageId: parsed.messageId ? parsed.messageId.trim().replace(/^<|>$/g, "") : null,
    inReplyTo: idList(header("in-reply-to"))[0] ?? null,
    references: [...new Set([...idList(header("references")), ...idList(header("in-reply-to"))])],
    replyTo: firstOf(parsed.replyTo),
    listUnsubscribe: header("list-unsubscribe")?.trim() ?? null,
    oneClickUnsubscribe: /list-unsubscribe\s*=\s*one-click/i.test(header("list-unsubscribe-post") ?? ""),
    text: parsed.text ?? null,
    html: parsed.html ?? null,
    attachments,
    authResults: (parsed.headers ?? [])
      .filter((h) => h.key === "authentication-results" || h.key === "authentication-results-iana")
      .map((h) => h.value),
    bimiSelector:
      /(?:^|;)\s*s\s*=\s*([a-zA-Z0-9-]+)/.exec(header("bimi-selector") ?? "")?.[1] ?? null,
    rootContentType: header("content-type")?.trim() ?? null,
  };
}
