/**
 * MIME structure for IMAP FETCH: byte ranges of every part (so BODY[1.2] is a slice of the
 * original message, never a re-encoding), ENVELOPE and BODYSTRUCTURE.
 *
 * Header values are returned raw (encoded-words intact): IMAP clients decode RFC 2047 themselves.
 */
import { quote } from "./parser.js";

export interface Header {
  key: string; // lower-case
  raw: string; // full header line(s) including folding, without the final CRLF
  value: string; // unfolded value
}

export interface ContentType {
  type: string;
  subtype: string;
  params: Array<[string, string]>;
}

export interface Part {
  start: number; // offset of the part's header block
  headerEnd: number; // offset just past the blank line ending the headers
  bodyEnd: number;
  headers: Header[];
  contentType: ContentType;
  children: Part[];
  /** message/rfc822: the encapsulated message. */
  message: Part | null;
}

function findHeaderEnd(buf: Buffer, start: number, end: number): number {
  // A part with no headers starts with its blank line.
  if (buf[start] === 0x0d && buf[start + 1] === 0x0a) return start + 2;
  if (buf[start] === 0x0a) return start + 1;
  for (let i = start; i < end; i += 1) {
    if (buf[i] !== 0x0a) continue;
    if (buf[i + 1] === 0x0a) return i + 2;
    if (buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) return i + 3;
  }
  return end;
}

export function parseHeaders(text: string): Header[] {
  const lines = text.split(/\r?\n/);
  const out: Header[] = [];
  for (const line of lines) {
    if (line === "") continue;
    if (/^[ \t]/.test(line) && out.length) {
      const last = out[out.length - 1]!;
      last.raw += `\r\n${line}`;
      last.value += ` ${line.trim()}`;
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    out.push({ key: line.slice(0, idx).trim().toLowerCase(), raw: line, value: line.slice(idx + 1).trim() });
  }
  return out;
}

export function headerValue(headers: Header[], key: string): string | null {
  return headers.find((h) => h.key === key)?.value ?? null;
}

/** Parse "type/subtype; a=b; c="d"" (RFC 2045/2231-lite: continuations are joined). */
export function parseParams(value: string): { main: string; params: Array<[string, string]> } {
  const parts: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i]!;
    if (c === '"' && value[i - 1] !== "\\") inQuote = !inQuote;
    if (c === ";" && !inQuote) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  const main = (parts.shift() ?? "").trim();
  const params: Array<[string, string]> = [];
  const continued = new Map<string, string[]>();
  for (const p of parts) {
    const idx = p.indexOf("=");
    if (idx <= 0) continue;
    let k = p.slice(0, idx).trim().toLowerCase();
    let v = p.slice(idx + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    const cm = /^(.+?)\*(\d+)\*?$/.exec(k);
    if (cm) {
      const list = continued.get(cm[1]!) ?? [];
      list[Number(cm[2])] = v;
      continued.set(cm[1]!, list);
      continue;
    }
    if (k.endsWith("*")) k = k.slice(0, -1);
    params.push([k, v]);
  }
  for (const [k, list] of continued) params.push([k, list.join("")]);
  return { main, params };
}

function contentTypeOf(headers: Header[], parentDefault: ContentType): ContentType {
  const raw = headerValue(headers, "content-type");
  if (!raw) return parentDefault;
  const { main, params } = parseParams(raw);
  const [type, subtype] = main.toLowerCase().split("/");
  if (!type || !subtype) return { type: "text", subtype: "plain", params: [["charset", "us-ascii"]] };
  return { type, subtype, params };
}

const TEXT_PLAIN: ContentType = { type: "text", subtype: "plain", params: [["charset", "us-ascii"]] };
const MESSAGE_RFC822: ContentType = { type: "message", subtype: "rfc822", params: [] };

export function parsePart(buf: Buffer, start = 0, end = buf.length, def: ContentType = TEXT_PLAIN, depth = 0): Part {
  const headerEnd = findHeaderEnd(buf, start, end);
  const headers = parseHeaders(buf.subarray(start, headerEnd).toString("latin1"));
  const contentType = contentTypeOf(headers, def);
  const part: Part = { start, headerEnd, bodyEnd: end, headers, contentType, children: [], message: null };
  if (depth > 20) return part;
  if (contentType.type === "multipart") {
    const boundary = contentType.params.find(([k]) => k === "boundary")?.[1];
    if (boundary) part.children = splitMultipart(buf, headerEnd, end, boundary, contentType.subtype === "digest" ? MESSAGE_RFC822 : TEXT_PLAIN, depth);
  } else if (contentType.type === "message" && (contentType.subtype === "rfc822" || contentType.subtype === "global")) {
    part.message = parsePart(buf, headerEnd, end, TEXT_PLAIN, depth + 1);
  }
  return part;
}

function splitMultipart(buf: Buffer, start: number, end: number, boundary: string, def: ContentType, depth: number): Part[] {
  const delim = Buffer.from(`--${boundary}`, "latin1");
  const positions: Array<{ lineStart: number; afterLine: number; close: boolean }> = [];
  let i = start;
  while (i < end) {
    const idx = buf.indexOf(delim, i);
    if (idx === -1 || idx >= end) break;
    const atLineStart = idx === start || buf[idx - 1] === 0x0a;
    let after = idx + delim.length;
    const close = buf[after] === 0x2d && buf[after + 1] === 0x2d;
    if (atLineStart) {
      if (close) after += 2;
      // Skip transport padding and the line ending after the delimiter.
      while (after < end && (buf[after] === 0x20 || buf[after] === 0x09)) after += 1;
      if (buf[after] === 0x0d) after += 1;
      if (buf[after] === 0x0a) after += 1;
      positions.push({ lineStart: idx, afterLine: after, close });
      if (close) break;
    }
    i = idx + delim.length;
  }
  const parts: Part[] = [];
  for (let k = 0; k < positions.length; k += 1) {
    const cur = positions[k]!;
    if (cur.close) break;
    const next = positions[k + 1];
    let partEnd = next ? next.lineStart : end;
    // The line break before a delimiter belongs to the delimiter.
    if (next) {
      if (buf[partEnd - 1] === 0x0a) partEnd -= 1;
      if (buf[partEnd - 1] === 0x0d) partEnd -= 1;
    }
    if (partEnd < cur.afterLine) partEnd = cur.afterLine;
    parts.push(parsePart(buf, cur.afterLine, partEnd, def, depth + 1));
  }
  return parts;
}

// --- ENVELOPE ---------------------------------------------------------------------------------

export interface Address {
  name: string | null;
  mailbox: string | null;
  host: string | null;
  group?: { name: string; members: Address[] };
}

/** RFC 5322 address-list parser, forgiving: quoted names, comments, groups, bare addresses. */
export function parseAddressList(value: string): Address[] {
  const tokens: Array<{ t: "word" | "quoted" | "special" | "comment"; v: string }> = [];
  let i = 0;
  while (i < value.length) {
    const c = value[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '"') {
      let s = "";
      i += 1;
      while (i < value.length && value[i] !== '"') {
        if (value[i] === "\\" && i + 1 < value.length) i += 1;
        s += value[i];
        i += 1;
      }
      i += 1;
      tokens.push({ t: "quoted", v: s });
      continue;
    }
    if (c === "(") {
      let depth = 1;
      let s = "";
      i += 1;
      while (i < value.length && depth > 0) {
        if (value[i] === "(") depth += 1;
        else if (value[i] === ")") depth -= 1;
        if (depth > 0) s += value[i];
        i += 1;
      }
      tokens.push({ t: "comment", v: s });
      continue;
    }
    if ("<>,:;@".includes(c)) {
      tokens.push({ t: "special", v: c });
      i += 1;
      continue;
    }
    let s = "";
    while (i < value.length && !/[\s"(<>,:;@]/.test(value[i]!)) {
      s += value[i];
      i += 1;
    }
    tokens.push({ t: "word", v: s });
  }

  const out: Address[] = [];
  let p = 0;
  const parseMailbox = (stop: string[]): Address | null => {
    const phrase: string[] = [];
    let comment: string | null = null;
    let addr: string | null = null;
    const bare: string[] = [];
    while (p < tokens.length) {
      const tk = tokens[p]!;
      if (tk.t === "special" && stop.includes(tk.v)) break;
      if (tk.t === "special" && tk.v === "<") {
        p += 1;
        let inner = "";
        while (p < tokens.length && !(tokens[p]!.t === "special" && tokens[p]!.v === ">")) {
          inner += tokens[p]!.t === "quoted" ? `"${tokens[p]!.v}"` : tokens[p]!.v;
          p += 1;
        }
        p += 1;
        addr = inner;
        continue;
      }
      if (tk.t === "comment") comment = tk.v;
      else if (tk.t === "special" && tk.v === "@") bare.push("@");
      else {
        phrase.push(tk.v);
        bare.push(tk.t === "quoted" ? `"${tk.v}"` : tk.v);
      }
      p += 1;
    }
    let full = addr;
    let name: string | null = phrase.length ? phrase.join(" ") : null;
    if (full === null) {
      full = bare.join("");
      name = comment;
      if (!full) return null;
    }
    const at = full.lastIndexOf("@");
    return {
      name: name && name.length ? name : null,
      mailbox: at === -1 ? full || null : full.slice(0, at),
      host: at === -1 ? null : full.slice(at + 1),
    };
  };

  while (p < tokens.length) {
    // Group: phrase ":" mailbox-list ";"
    const colon = tokens.findIndex((t, idx) => idx >= p && t.t === "special" && (t.v === ":" || t.v === "," || t.v === "<"));
    if (colon !== -1 && tokens[colon]!.v === ":") {
      const name = tokens.slice(p, colon).map((t) => t.v).join(" ");
      p = colon + 1;
      const members: Address[] = [];
      while (p < tokens.length && !(tokens[p]!.t === "special" && tokens[p]!.v === ";")) {
        const m = parseMailbox([",", ";"]);
        if (m) members.push(m);
        if (tokens[p]?.t === "special" && tokens[p]!.v === ",") p += 1;
      }
      p += 1;
      out.push({ name: null, mailbox: null, host: null, group: { name, members } });
    } else {
      const m = parseMailbox([","]);
      if (m) out.push(m);
    }
    if (tokens[p]?.t === "special" && tokens[p]!.v === ",") p += 1;
  }
  return out;
}

function addressListSexp(list: Address[]): Array<string | Buffer> {
  if (list.length === 0) return ["NIL"];
  const parts: Array<string | Buffer> = ["("];
  for (const a of list) {
    if (a.group) {
      parts.push("(NIL NIL ", quote(a.group.name), " NIL)");
      for (const m of a.group.members) parts.push("(", quote(m.name), " NIL ", quote(m.mailbox), " ", quote(m.host), ")");
      parts.push("(NIL NIL NIL NIL)");
    } else {
      parts.push("(", quote(a.name), " NIL ", quote(a.mailbox), " ", quote(a.host), ")");
    }
  }
  parts.push(")");
  return parts;
}

function headerBytes(raw: string | null): Buffer | null {
  return raw === null ? null : Buffer.from(raw, "latin1");
}

export function envelopeSexp(headers: Header[]): Array<string | Buffer> {
  const get = (k: string) => headerValue(headers, k);
  const addrs = (k: string) => {
    const v = get(k);
    return v ? parseAddressList(Buffer.from(v, "latin1").toString("utf8")) : [];
  };
  const from = addrs("from");
  const sender = addrs("sender");
  const replyTo = addrs("reply-to");
  const parts: Array<string | Buffer> = ["("];
  parts.push(quote(headerBytes(get("date"))), " ");
  parts.push(quote(headerBytes(get("subject"))), " ");
  parts.push(...addressListSexp(from), " ");
  parts.push(...addressListSexp(sender.length ? sender : from), " ");
  parts.push(...addressListSexp(replyTo.length ? replyTo : from), " ");
  parts.push(...addressListSexp(addrs("to")), " ");
  parts.push(...addressListSexp(addrs("cc")), " ");
  parts.push(...addressListSexp(addrs("bcc")), " ");
  parts.push(quote(headerBytes(get("in-reply-to"))), " ");
  parts.push(quote(headerBytes(get("message-id"))));
  parts.push(")");
  return parts;
}

// --- BODYSTRUCTURE ---------------------------------------------------------------------------

function paramsSexp(params: Array<[string, string]>): Array<string | Buffer> {
  if (params.length === 0) return ["NIL"];
  const out: Array<string | Buffer> = ["("];
  params.forEach(([k, v], i) => {
    if (i) out.push(" ");
    out.push(quote(k.toUpperCase()), " ", quote(Buffer.from(v, "latin1")));
  });
  out.push(")");
  return out;
}

function dispositionSexp(headers: Header[]): Array<string | Buffer> {
  const raw = headerValue(headers, "content-disposition");
  if (!raw) return ["NIL"];
  const { main, params } = parseParams(raw);
  return ["(", quote(main.toUpperCase() || "ATTACHMENT"), " ", ...paramsSexp(params), ")"];
}

function countLines(buf: Buffer, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i += 1) if (buf[i] === 0x0a) n += 1;
  if (end > start && buf[end - 1] !== 0x0a) n += 1;
  return n;
}

export function bodyStructureSexp(buf: Buffer, part: Part, extended: boolean): Array<string | Buffer> {
  const ct = part.contentType;
  const lang = headerValue(part.headers, "content-language");
  const loc = headerValue(part.headers, "content-location");
  if (ct.type === "multipart") {
    const out: Array<string | Buffer> = ["("];
    if (part.children.length === 0) {
      // A multipart with no readable parts still has to describe something.
      out.push('("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 0 0)');
    }
    for (const child of part.children) out.push(...bodyStructureSexp(buf, child, extended));
    out.push(" ", quote(ct.subtype.toUpperCase()));
    if (extended) {
      out.push(" ", ...paramsSexp(ct.params), " ", ...dispositionSexp(part.headers));
      out.push(" ", quote(lang), " ", quote(loc));
    }
    out.push(")");
    return out;
  }
  const size = Math.max(0, part.bodyEnd - part.headerEnd);
  const encoding = (headerValue(part.headers, "content-transfer-encoding") ?? "7BIT").toUpperCase();
  const out: Array<string | Buffer> = ["("];
  out.push(quote(ct.type.toUpperCase()), " ", quote(ct.subtype.toUpperCase()), " ");
  out.push(...paramsSexp(ct.params), " ");
  out.push(quote(headerValue(part.headers, "content-id")), " ");
  out.push(quote(headerBytes(headerValue(part.headers, "content-description"))), " ");
  out.push(quote(encoding), " ", String(size));
  if (ct.type === "message" && part.message) {
    out.push(" ", ...envelopeSexp(part.message.headers), " ", ...bodyStructureSexp(buf, part.message, extended));
    out.push(" ", String(countLines(buf, part.headerEnd, part.bodyEnd)));
  } else if (ct.type === "text") {
    out.push(" ", String(countLines(buf, part.headerEnd, part.bodyEnd)));
  }
  if (extended) {
    out.push(" ", quote(headerValue(part.headers, "content-md5")), " ", ...dispositionSexp(part.headers));
    out.push(" ", quote(lang), " ", quote(loc));
  }
  out.push(")");
  return out;
}

// --- BODY[section] -----------------------------------------------------------------------------

export class SectionError extends Error {}

/** Locate a numbered part: "1.2" in IMAP numbering. */
function findPart(root: Part, path: number[]): Part | null {
  let cur: Part = root;
  for (const n of path) {
    // Numbering descends into an encapsulated message's body transparently.
    if (cur.message) cur = cur.message;
    if (cur.contentType.type === "multipart") {
      const next = cur.children[n - 1];
      if (!next) return null;
      cur = next;
    } else if (n === 1) {
      // A non-multipart message has exactly one part, "1": its body.
    } else {
      return null;
    }
  }
  return cur;
}

function filterHeaders(headers: Header[], names: string[], not: boolean): Buffer {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const lines = headers.filter((h) => (wanted.has(h.key) ? !not : not)).map((h) => `${h.raw}\r\n`);
  return Buffer.from(`${lines.join("")}\r\n`, "latin1");
}

/**
 * The bytes of one section. `spec` is the text between the brackets, e.g. "", "HEADER", "TEXT",
 * "1.2", "2.HEADER.FIELDS (FROM TO)", "1.MIME".
 */
export function sectionBytes(buf: Buffer, root: Part, spec: string): Buffer {
  const m = /^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\((.*)\))?$/i.exec(spec.trim());
  if (!m) throw new SectionError("Bad section");
  const path = m[1] ? m[1].split(".").map(Number) : [];
  const kind = (m[2] ?? "").toUpperCase();
  const fields = m[3] ? m[3].split(/\s+/).filter(Boolean).map((f) => f.replace(/^"|"$/g, "")) : [];
  let part: Part | null = root;
  if (path.length) part = findPart(root, path);
  if (!part) return Buffer.alloc(0);

  if (kind === "MIME") {
    if (!path.length) throw new SectionError("MIME needs a part number");
    return buf.subarray(part.start, part.headerEnd);
  }
  // HEADER/TEXT on a numbered part refer to the message encapsulated by it.
  const msg = path.length && kind ? part.message : part;
  if (kind === "HEADER") return msg ? buf.subarray(msg.start, msg.headerEnd) : Buffer.alloc(0);
  if (kind === "HEADER.FIELDS") return msg ? filterHeaders(msg.headers, fields, false) : Buffer.alloc(0);
  if (kind === "HEADER.FIELDS.NOT") return msg ? filterHeaders(msg.headers, fields, true) : Buffer.alloc(0);
  if (kind === "TEXT") return msg ? buf.subarray(msg.headerEnd, msg.bodyEnd) : Buffer.alloc(0);
  if (!path.length) return buf;
  // A bare part number: its body (for message/rfc822, the whole encapsulated message).
  return buf.subarray(part.headerEnd, part.bodyEnd);
}
