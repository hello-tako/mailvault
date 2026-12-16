/**
 * Rendering an outbound message into RFC 5322 bytes.
 *
 * Email Sending composes the wire copy itself (it assigns the final Message-ID and its own
 * MIME boundary), so this is *not* a transcript of what left the account. It is the record
 * the owner keeps: what was said, to whom, under which thread headers — enough to read the
 * message back months later or download it as `.eml`, which is what `raw_r2_key` is for on
 * received mail too.
 *
 * Bodies are always base64 so non-ASCII text needs no line-length or charset gymnastics,
 * and a composed message can never break the transport by containing a bare `--`.
 */

/**
 * A file riding along with the message. `contentBase64` is the file exactly as the compose
 * request carried it: re-folding it rather than decoding and encoding again keeps the wire copy
 * and the request agreeing byte for byte, and folding is what makes it safe — no line of a
 * re-folded base64 body can begin a MIME boundary. `filename` is the *stored safe* name rather
 * than the owner's original, because the same string is written into this record and handed to
 * the sending binding for the copy that actually leaves.
 */
export interface OutboundAttachment {
  filename: string;
  originalFilename?: string;
  contentType: string;
  contentBase64: string;
  inline?: boolean;
  contentId?: string | null;
}

export interface OutboundRfc822 {
  /** Envelope + header From, the owner's alias address. */
  from: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  /** Our own id for this message, so the stored copy is self-identifying. */
  messageId: string;
  date: Date;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: OutboundAttachment[];
  extraHeaders?: Record<string, string>;
}

const NEWLINE = "\r\n";

/** Base64 of raw bytes, chunked so a large body cannot blow the argument list. */
function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64Utf8(value: string): string {
  return base64Bytes(new TextEncoder().encode(value));
}

/** 76-char lines, as the MIME transfer-encoding rules ask for. */
function foldBase64(encoded: string): string {
  const clean = encoded.replace(/[\r\n]/g, "");
  if (clean.length <= 76) return clean;
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += 76) lines.push(clean.slice(i, i + 76));
  return lines.join(NEWLINE);
}

function stripCrlf(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

/**
 * RFC 2047 encoded-words, chunked strictly on whole UTF-8 codepoint boundaries (<= 45 UTF-8 bytes
 * per encoded-word = 60 base64 chars + 12 wrapper chars = 72 <= 75 RFC 2047 limit) so multi-byte
 * Vietnamese / CJK characters are never split across adjacent encoded-words.
 */
function encodeHeaderValue(rawValue: string): string {
  const value = stripCrlf(rawValue);
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7F]/.test(value)) return value;
  const encoder = new TextEncoder();
  const words: string[] = [];
  let chunkChars = "";
  let chunkBytes = 0;
  for (const cp of value) {
    const len = encoder.encode(cp).byteLength;
    if (chunkBytes + len > 45 && chunkChars.length > 0) {
      words.push(`=?UTF-8?B?${base64Utf8(chunkChars)}?=`);
      chunkChars = cp;
      chunkBytes = len;
    } else {
      chunkChars += cp;
      chunkBytes += len;
    }
  }
  if (chunkChars.length > 0) {
    words.push(`=?UTF-8?B?${base64Utf8(chunkChars)}?=`);
  }
  return words.join(NEWLINE + " ");
}

function displayAddress(address: string, rawName?: string): string {
  const name = rawName ? stripCrlf(rawName).trim() : "";
  if (!name) return stripCrlf(address);
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7F]/.test(name)) {
    return `${encodeHeaderValue(name)} <${stripCrlf(address)}>`;
  }
  if (/[<>()[\]:;@\\,".]/.test(name)) {
    const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${stripCrlf(address)}>`;
  }
  return `${name} <${stripCrlf(address)}>`;
}

function addressList(addresses: string[] | undefined): string | null {
  return addresses && addresses.length > 0 ? addresses.map(stripCrlf).join(", ") : null;
}

/** `<a@b>` form the reply headers require; ids are stored bare, so wrap on the way out. */
function angle(id: string): string {
  return id.startsWith("<") ? id : `<${id}>`;
}

/** A boundary token from the message id: unique per message, and only characters a boundary may hold. */
function boundaryToken(messageId: string): string {
  return `_mv_${messageId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
}

function textEntity(contentType: string, value: string): string[] {
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    foldBase64(base64Utf8(value)),
  ];
}

/**
 * A file. Its name is already the safe form from `lib/filename`, so the quoted value cannot be
 * closed early or carry a second header line, and its content is re-folded rather than copied
 * verbatim, so no line of it can begin the delimiter.
 */
function encodeRfc2231(name: string): string {
  const clean = stripCrlf(name).replace(/[/\\]/g, "_");
  return encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function attachmentEntity(a: OutboundAttachment): string[] {
  const disposition = a.inline && a.contentId ? "inline" : "attachment";
  const orig = a.originalFilename ? stripCrlf(a.originalFilename).trim() : "";
  // eslint-disable-next-line no-control-regex
  const hasUnicodeName = orig && /[^\x00-\x7F]/.test(orig);
  const dispFilename = hasUnicodeName
    ? `filename="${a.filename}"; filename*=UTF-8''${encodeRfc2231(orig)}`
    : `filename="${a.filename}"`;
  const headers = [
    `Content-Type: ${stripCrlf(a.contentType)}; name="${a.filename}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: ${disposition}; ${dispFilename}`,
  ];
  if (a.inline && a.contentId) {
    headers.push(`Content-ID: <${stripCrlf(a.contentId).replace(/^<|>$/g, "")}>`);
  }
  return [...headers, "", foldBase64(a.contentBase64)];
}

/** Entities laid out under one delimiter, closed the way a multipart body is closed. */
function multipart(header: string, token: string, entities: string[][]): string[] {
  const delim = `--${token}`;
  return [header, "", ...entities.flatMap((e) => [delim, ...e]), `${delim}--`];
}

export function buildOutboundMime(m: OutboundRfc822): string {
  const token = boundaryToken(m.messageId);
  const headers: (string | null)[] = [
    `From: ${displayAddress(m.from, m.fromName)}`,
    `To: ${addressList(m.to) ?? ""}`,
    m.cc && m.cc.length > 0 ? `Cc: ${addressList(m.cc)}` : null,
    m.replyTo ? `Reply-To: ${stripCrlf(m.replyTo)}` : null,
    `Subject: ${encodeHeaderValue(m.subject)}`,
    `Date: ${m.date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${angle(stripCrlf(m.messageId))}`,
    m.inReplyTo ? `In-Reply-To: ${angle(stripCrlf(m.inReplyTo))}` : null,
    m.references && m.references.length > 0
      ? `References: ${m.references.map((r) => angle(stripCrlf(r))).join(" ")}`
      : null,
    "MIME-Version: 1.0",
    ...Object.entries(m.extraHeaders ?? {}).map(
      ([k, v]) => `${stripCrlf(k).replace(/:\s*/g, "")}: ${encodeHeaderValue(v)}`,
    ),
  ];

  const allFiles = m.attachments ?? [];
  const inlineFiles = m.html ? allFiles.filter((f) => f.inline && f.contentId) : [];
  const regularFiles = m.html ? allFiles.filter((f) => !(f.inline && f.contentId)) : allFiles;

  const altToken = `${token}_alt`;
  const relToken = `${token}_rel`;
  const text = textEntity("text/plain", m.text);
  const htmlPart = m.html
    ? inlineFiles.length > 0
      ? multipart(
          `Content-Type: multipart/related; boundary="${relToken}"`,
          relToken,
          [textEntity("text/html", m.html), ...inlineFiles.map(attachmentEntity)],
        )
      : textEntity("text/html", m.html)
    : null;
  const content = htmlPart
    ? multipart(
        `Content-Type: multipart/alternative; boundary="${regularFiles.length > 0 ? altToken : token}"`,
        regularFiles.length > 0 ? altToken : token,
        [text, htmlPart],
      )
    : text;
  const body =
    regularFiles.length === 0
      ? content
      : multipart(`Content-Type: multipart/mixed; boundary="${token}"`, token, [
          content,
          ...regularFiles.map(attachmentEntity),
        ]);

  const head = headers.filter((h): h is string => !!h).join(NEWLINE);
  // Bcc is deliberately absent: it is an envelope-only recipient and must not be written
  // into a record that is stored, downloaded and possibly forwarded later.
  return `${head}${NEWLINE}${NEWLINE}${body.join(NEWLINE)}${NEWLINE}`;
}
