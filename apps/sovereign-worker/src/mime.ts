import PostalMime, { type Address, type Attachment as PmAttachment } from "postal-mime";
import {
  type AuthResults,
  type AuthResultStatus,
  type AuthVerdict,
  type ParsedAttachment,
  type ParsedInboundEmail,
} from "./types";

export const MAX_TEXT_BYTES = 512 * 1024;
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_ATTACHMENTS = 25;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const textEncoder = new TextEncoder();

export function escapeHtml(input: unknown): string {
  return String(input ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function truncateUtf8Safe(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  if (value.length * 3 <= maxBytes) return value;
  let bytes = 0;
  let i = 0;
  while (i < value.length) {
    const code = value.codePointAt(i);
    if (code === undefined) break;
    const step = code > 0xffff ? 2 : 1;
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
  }
  return value.slice(0, i);
}

export function truncateCharsSafe(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length === 0) return "";
  if (value.length <= maxChars) return value;
  let end = maxChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, Math.max(0, end));
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i] ?? "";
    }
  }
  return out;
}

export function sanitizeFilename(raw: string | null | undefined, fallback = "attachment.bin"): string {
  const base = stripControlChars(String(raw ?? ""))
    .split(/[/\\]/)
    .pop() ?? "";
  let cleaned = base
    .replace(/["<>:|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (!cleaned) return fallback;
  if (cleaned.length > 120) {
    const dot = cleaned.lastIndexOf(".");
    if (dot > 0 && cleaned.length - dot <= 16) {
      const ext = cleaned.slice(dot);
      cleaned = `${truncateCharsSafe(cleaned.slice(0, dot), 120 - ext.length)}${ext}`;
    } else {
      cleaned = truncateCharsSafe(cleaned, 120);
    }
  }
  return cleaned || fallback;
}

export function buildContentDisposition(filename: string): string {
  const safe = sanitizeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "attachment.bin";
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function htmlToPlainText(html: string): string {
  if (!html) return "";
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|br|hr|li|tr|td|th|h[1-6]|blockquote|section|article|header|footer)\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Defense-in-depth HTML sanitizer for standalone reader responses.
 * The primary execution boundary is the sandboxed `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="...">`.
 */
export function sanitizeEmailHtmlBasic(html: string): string {
  if (!html) return "";
  return html
    .replace(/<(script|iframe|object|embed|applet|base|link|form)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|iframe|object|embed|applet|base|link|meta)\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(href|src|action|formaction|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript):[\s\S]*?\2/gi, '$1=$2#$2')
    .replace(/\b(href|src|action|formaction|xlink:href)\s*=\s*(?:javascript|vbscript):[^\s>]+/gi, '$1="#"');
}

export function normalizeMessageIds(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const bracketed = [...raw.matchAll(/<\s*([^<>\s]+)\s*>/g)]
    .map((m) => (m[1] ?? "").trim())
    .filter(Boolean);
  const items =
    bracketed.length > 0
      ? bracketed
      : raw
          .split(/[\s,]+/)
          .map((token) => token.trim().replace(/^<|>$/g, ""))
          .filter(Boolean);
  if (items.length <= 24) return items;
  return [items[0] ?? "", ...items.slice(-23)].filter(Boolean);
}

export function normalizeSubjectForThread(subject: string | null | undefined): string {
  let cleaned = (subject ?? "").trim().toLowerCase();
  while (/^(?:(?:re|fwd|fw)\s*(?:\[\d+\])?\s*:\s*)+/i.test(cleaned)) {
    cleaned = cleaned.replace(/^(?:(?:re|fwd|fw)\s*(?:\[\d+\])?\s*:\s*)+/i, "").trim();
  }
  return cleaned.replace(/\s+/g, " ").slice(0, 160);
}

export function computeThreadKey(opts: {
  references?: string | null;
  inReplyTo?: string | null;
  messageId?: string | null;
  subject?: string | null;
}): string {
  const ref = normalizeMessageIds(opts.references)[0];
  if (ref) return ref.toLowerCase();
  const reply = normalizeMessageIds(opts.inReplyTo)[0];
  if (reply) return reply.toLowerCase();
  const mid = normalizeMessageIds(opts.messageId)[0];
  if (mid) return mid.toLowerCase();
  const subj = normalizeSubjectForThread(opts.subject);
  return subj ? `subj:${subj}` : "subj:untitled";
}

function normalizeAuthToken(raw: string | undefined): AuthResultStatus {
  const token = (raw ?? "").trim().toLowerCase();
  switch (token) {
    case "pass":
    case "bestguesspass":
      return "pass";
    case "fail":
    case "hardfail":
    case "policy":
      return "fail";
    case "softfail":
      return "softfail";
    case "neutral":
      return "neutral";
    case "temperror":
      return "temperror";
    case "permerror":
      return "permerror";
    case "none":
    default:
      return "none";
  }
}

export function parseAuthenticationResults(
  headers: ReadonlyArray<{ key: string; value: string }>,
): AuthResults {
  const rawValues = headers
    .filter((h) => h.key.toLowerCase() === "authentication-results")
    .map((h) => stripControlChars(h.value).replace(/\s+/g, " ").trim())
    .filter(Boolean);

  if (rawValues.length === 0) {
    return { spf: "none", dkim: "none", dmarc: "none", raw: null };
  }

  let spf: AuthResultStatus = "none";
  let dkim: AuthResultStatus = "none";
  let dmarc: AuthResultStatus = "none";

  let foundSpf = false;
  let foundDkim = false;
  let foundDmarc = false;

  const TOKEN_VALUES = "pass|fail|softfail|neutral|none|temperror|permerror|hardfail|policy|bestguesspass";
  const spfRe = new RegExp(`\\bspf\\s*=\\s*(${TOKEN_VALUES})\\b`, "i");
  const dmarcRe = new RegExp(`\\bdmarc\\s*=\\s*(${TOKEN_VALUES})\\b`, "i");
  const dkimRe = new RegExp(`\\bdkim\\s*=\\s*(${TOKEN_VALUES})\\b`, "gi");

  for (const val of rawValues) {
    if (!foundSpf) {
      const m = spfRe.exec(val);
      if (m?.[1]) {
        spf = normalizeAuthToken(m[1]);
        foundSpf = true;
      }
    }
    if (!foundDmarc) {
      const m = dmarcRe.exec(val);
      if (m?.[1]) {
        dmarc = normalizeAuthToken(m[1]);
        foundDmarc = true;
      }
    }
    if (!foundDkim) {
      const matches = [...val.matchAll(dkimRe)].map((m) => normalizeAuthToken(m[1]));
      if (matches.length > 0) {
        dkim = matches.includes("pass") ? "pass" : (matches[0] ?? "none");
        foundDkim = true;
      }
    }
  }

  return {
    spf,
    dkim,
    dmarc,
    raw: truncateCharsSafe(rawValues.join(" ; "), 2000),
  };
}

export function extractAddressAndDomain(raw: string | null | undefined): {
  address: string | null;
  domain: string | null;
} {
  const text = (raw ?? "").trim();
  if (!text) return { address: null, domain: null };
  const firstSegment = text.split(",")[0]?.trim() ?? "";
  if (!firstSegment) return { address: null, domain: null };
  const bracketMatch = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(firstSegment);
  const candidate = (bracketMatch?.[1] ?? firstSegment).trim().toLowerCase();
  const atIdx = candidate.lastIndexOf("@");
  if (atIdx <= 0 || atIdx >= candidate.length - 1) {
    return { address: candidate || null, domain: null };
  }
  const domain = candidate.slice(atIdx + 1).trim();
  return {
    address: candidate,
    domain: domain || null,
  };
}

export function extractAuthVerdict(
  headers: ReadonlyArray<{ key: string; value: string }>,
): AuthVerdict {
  const values = headers
    .filter((h) => h.key.toLowerCase() === "authentication-results")
    .map((h) => h.value)
    .join("; ");
  if (!values) return "UNVERIFIED";
  if (/\bdmarc\s*=\s*fail\b/i.test(values)) return "FAIL";
  if (/\bdmarc\s*=\s*pass\b/i.test(values)) return "PASS";
  if (/\bspf\s*=\s*pass\b/i.test(values) && /\bdkim\s*=\s*pass\b/i.test(values)) return "PASS";
  return "UNVERIFIED";
}

const STRONG_OTP_KEYWORD_RE =
  /(?:\botp\b|\bpasscode\b|\bpin\b|\b2fa\b|\bmfa\b|\bverification\s+code\b|\bsecurity\s+code\b|\blogin\s+code\b|\bsign[\s-]?in\s+code\b|\bone[\s-]?time\s+(?:code|pass(?:word|code))\b|\bauth(?:entication)?\s+code\b|\bconfirm(?:ation)?\s+code\b|mã\s*xác\s*(?:minh|thực|nhận)|mã\s*otp|mã\s*đăng\s*nhập|mã\s*bảo\s*(?:mật|vệ))/gi;
const WEAK_OTP_KEYWORD_RE = /(?:\bverification\b|\bverify\b|\bsecurity\b|\blogin\b)/gi;
const OTP_WINDOW_CHARS = 80;

function maskSameLength(input: string, pattern: RegExp): string {
  return input.replace(pattern, (m) => " ".repeat(m.length));
}

export function extractOtpCode(subject: string, text: string): string | null {
  const combined = `${subject || ""}\n${(text || "").slice(0, 4000)}`;
  // Mask dates & timestamps with equal-length spaces so keyword proximity stays exact.
  const masked = maskSameLength(
    maskSameLength(
      maskSameLength(combined, /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b/g),
      /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g,
    ),
    /\b\d{1,2}:\d{2}:\d{2}\b/g,
  );

  interface KeywordSpan {
    start: number;
    end: number;
    strong: boolean;
  }
  const keywords: KeywordSpan[] = [];
  for (const m of masked.matchAll(STRONG_OTP_KEYWORD_RE)) {
    if (m.index !== undefined) {
      keywords.push({ start: m.index, end: m.index + m[0].length, strong: true });
    }
  }
  for (const m of masked.matchAll(WEAK_OTP_KEYWORD_RE)) {
    if (m.index !== undefined) {
      keywords.push({ start: m.index, end: m.index + m[0].length, strong: false });
    }
  }
  if (keywords.length === 0) return null;

  let bestCode: string | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const m of masked.matchAll(/(?<![A-Za-z0-9/\\-])(\d{4,8})(?![A-Za-z0-9/\\-])/g)) {
    const code = m[1];
    const start = m.index;
    if (!code || start === undefined) continue;
    if (code.length === 4 && (code.startsWith("19") || code.startsWith("20"))) continue;
    const end = start + code.length;

    let candidateBest = Number.NEGATIVE_INFINITY;
    for (const kw of keywords) {
      const afterDist = start - kw.end;
      const beforeDist = kw.start - end;
      if (afterDist > OTP_WINDOW_CHARS || beforeDist > OTP_WINDOW_CHARS) continue;
      const isAfter = afterDist >= 0;
      const dist = Math.max(0, isAfter ? afterDist : beforeDist);
      const score =
        (kw.strong ? 200 : 100) +
        (isAfter ? 40 : 0) +
        (code.length === 6 ? 10 : code.length >= 5 ? 5 : 0) -
        dist;
      if (score > candidateBest) candidateBest = score;
    }

    if (candidateBest > bestScore) {
      bestScore = candidateBest;
      bestCode = code;
    }
  }

  return bestCode;
}

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export async function buildDedupeKey(
  recipient: string,
  messageIdHeader: string | null,
  rawBytes: ArrayBuffer | Uint8Array,
): Promise<string> {
  const rcpt = recipient.trim().toLowerCase();
  const bareId = normalizeMessageIds(messageIdHeader)[0]?.toLowerCase();
  if (bareId) {
    return `mid:${await sha256Hex(textEncoder.encode(`${rcpt}\0${bareId}`))}`;
  }
  const rcptBytes = textEncoder.encode(`${rcpt}\0`);
  const bodyBytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const combined = new Uint8Array(rcptBytes.byteLength + bodyBytes.byteLength);
  combined.set(rcptBytes, 0);
  combined.set(bodyBytes, rcptBytes.byteLength);
  return `raw:${await sha256Hex(combined)}`;
}

function extractSender(
  from: Address | undefined,
  fallback: string,
): { sender: string; senderName: string | null } {
  if (from && "address" in from && from.address) {
    return {
      sender: from.address.trim(),
      senderName: from.name?.trim() || null,
    };
  }
  if (from && "group" in from && from.group && from.group.length > 0) {
    const first = from.group[0];
    if (first?.address) {
      return {
        sender: first.address.trim(),
        senderName: first.name?.trim() || null,
      };
    }
  }
  return {
    sender: fallback.trim() || "unknown",
    senderName: null,
  };
}

function attachmentToBytes(content: PmAttachment["content"]): Uint8Array {
  if (content instanceof Uint8Array) return content;
  if (typeof content === "string") return textEncoder.encode(content);
  return new Uint8Array(content);
}

export async function parseInboundEmail(
  rawBuf: ArrayBuffer,
  envelopeFrom: string,
  envelopeTo: string,
): Promise<ParsedInboundEmail> {
  const parsed = await PostalMime.parse(rawBuf, {
    attachmentEncoding: "arraybuffer",
    maxNestingDepth: 20,
  });

  const { sender, senderName } = extractSender(parsed.from, envelopeFrom);
  const subject = truncateCharsSafe(
    stripControlChars(parsed.subject ?? "").replace(/\s+/g, " ").trim() || "(No subject)",
    500,
  );
  const textBody = parsed.text ? truncateUtf8Safe(parsed.text, MAX_TEXT_BYTES) : null;
  const htmlBody = parsed.html ? truncateUtf8Safe(parsed.html, MAX_HTML_BYTES) : null;
  const plainSource = parsed.text ?? (parsed.html ? htmlToPlainText(parsed.html) : "");
  const preview = truncateCharsSafe(plainSource.replace(/\s+/g, " ").trim(), 240);

  const messageIdHeader = normalizeMessageIds(parsed.messageId)[0] ?? null;
  const inReplyTo = normalizeMessageIds(parsed.inReplyTo)[0] ?? null;
  const references = normalizeMessageIds(parsed.references);
  const threadKey = computeThreadKey({
    references: parsed.references,
    inReplyTo: parsed.inReplyTo,
    messageId: parsed.messageId,
    subject,
  });
  const authVerdict = extractAuthVerdict(parsed.headers ?? []);
  const authResults = parseAuthenticationResults(parsed.headers ?? []);
  const otpCode = extractOtpCode(subject, plainSource);
  const dedupeKey = await buildDedupeKey(envelopeTo, messageIdHeader, rawBuf);

  const attachments: ParsedAttachment[] = [];
  const rawAttachments = parsed.attachments ?? [];
  for (let i = 0; i < rawAttachments.length && attachments.length < MAX_ATTACHMENTS; i += 1) {
    const att = rawAttachments[i];
    if (!att) continue;
    const bytes = attachmentToBytes(att.content);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;
    attachments.push({
      filename: sanitizeFilename(att.filename, `attachment-${attachments.length + 1}.bin`),
      contentType: stripControlChars(att.mimeType || "application/octet-stream").trim().slice(0, 120) || "application/octet-stream",
      size: bytes.byteLength,
      contentId: att.contentId ? att.contentId.replace(/^<|>$/g, "").trim() || null : null,
      isInline: att.disposition === "inline",
      bytes,
    });
  }

  return {
    sender,
    senderName,
    subject,
    preview,
    textBody,
    htmlBody,
    otpCode,
    messageIdHeader,
    inReplyTo,
    references,
    threadKey,
    authVerdict,
    authResults,
    dedupeKey,
    attachments,
  };
}
