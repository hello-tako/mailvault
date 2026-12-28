import { extractOtp } from "./otp";

/**
 * mime-lite (DESIGN.md §4): just enough MIME to show sender/subject/preview, pull an OTP,
 * up to 3 links and the auth verdict, inside a hard BYTE budget (never a time budget).
 * Full parsing + sanitising happens in the browser (postal-mime + DOMPurify).
 */
export const MIME_BUDGET = {
  headerBytes: 64 * 1024,
  scanBytes: 256 * 1024,
  decodeBytes: 32 * 1024,
  otpChars: 16 * 1024,
  maxParts: 8,
  maxDepth: 3,
} as const;

export interface AuthVerdict {
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  dkimDomain: string | null;
}

export interface MimeSummary {
  fromAddr: string | null;
  fromName: string | null;
  subject: string;
  preview: string;
  otp: { code: string; conf: number } | null;
  links: { host: string; url: string }[];
  auth: AuthVerdict;
  spoof: boolean;
  needsClientParse: boolean;
  date: string | null;
}

const latin1 = new TextDecoder("latin1");
// Header blocks: UTF-8 when the sender used raw 8-bit headers (RFC 6532), lossless for ASCII.
const hdrDecoder = new TextDecoder("utf-8");

type Headers_ = Map<string, string[]>;

function parseHeaderBlock(text: string): Headers_ {
  const map: Headers_ = new Map();
  const unfolded = text.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    const arr = map.get(name);
    if (arr) arr.push(value);
    else map.set(name, [value]);
  }
  return map;
}

function first(h: Headers_, name: string): string | null {
  return h.get(name)?.[0] ?? null;
}

/** Finds the header/body split in a byte range; returns [headerText, bodyStartOffset]. */
function splitHeaders(bytes: Uint8Array, start: number, end: number): [string, number] {
  const lim = Math.min(end, start + MIME_BUDGET.headerBytes);
  for (let i = start; i < lim - 1; i++) {
    if (bytes[i] === 10 && bytes[i + 1] === 10) return [hdrDecoder.decode(bytes.subarray(start, i)), i + 2];
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return [hdrDecoder.decode(bytes.subarray(start, i)), i + 4];
    }
  }
  return [hdrDecoder.decode(bytes.subarray(start, lim)), lim];
}

function param(value: string | null, name: string): string | null {
  if (!value) return null;
  const re = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i");
  const m = re.exec(value);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export function decodeCharset(bytes: Uint8Array, charset: string | null): { text: string; ok: boolean } {
  const cs = (charset || "utf-8").trim().toLowerCase().replace(/^"|"$/g, "");
  const alias: Record<string, string> = { "x-sjis": "shift_jis", sjis: "shift_jis", "cp932": "shift_jis", "us-ascii": "utf-8", ascii: "utf-8" };
  try {
    return { text: new TextDecoder(alias[cs] ?? cs).decode(bytes), ok: true };
  } catch {
    return { text: new TextDecoder("utf-8").decode(bytes), ok: false };
  }
}

function decodeQP(input: string, max: number): Uint8Array {
  const out = new Uint8Array(Math.min(input.length, max));
  let o = 0;
  for (let i = 0; i < input.length && o < out.length; i++) {
    const c = input.charCodeAt(i);
    if (c === 61 /* = */) {
      const h = input.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) {
        out[o++] = parseInt(h, 16);
        i += 2;
      } else if (input[i + 1] === "\r" && input[i + 2] === "\n") i += 2;
      else if (input[i + 1] === "\n") i += 1;
      else out[o++] = c;
    } else out[o++] = c & 0xff;
  }
  return out.subarray(0, o);
}

function decodeB64(input: string, max: number): Uint8Array {
  let clean = input.replace(/[^A-Za-z0-9+/]/g, "");
  const limit = Math.ceil(max / 3) * 4;
  if (clean.length > limit) clean = clean.slice(0, limit);
  if (clean.length % 4 === 1) clean = clean.slice(0, -1);
  while (clean.length % 4) clean += "=";
  try {
    const bin = atob(clean);
    const out = new Uint8Array(Math.min(bin.length, max));
    for (let i = 0; i < out.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** RFC 2047 encoded-words in headers. */
export function decodeWords(v: string): string {
  return v
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, data: string) => {
      const bytes =
        enc.toLowerCase() === "b"
          ? decodeB64(data, 4096)
          : decodeQP(data.replace(/_/g, " "), 4096);
      return decodeCharset(bytes, cs.replace(/\*.*$/, "")).text;
    });
}

function parseFrom(v: string | null): { addr: string | null; name: string | null } {
  if (!v) return { addr: null, name: null };
  const d = decodeWords(v);
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(d);
  if (m) return { addr: m[2]!.trim().toLowerCase(), name: m[1]!.trim() || null };
  const a = /([^\s<>"]+@[^\s<>"]+)/.exec(d);
  return { addr: a ? a[1]!.toLowerCase() : null, name: null };
}

/**
 * Cloudflare Email Routing writes two SPF results: the HELO identity first (often `none`), then
 * the envelope sender (`smtp.mailfrom`). The mailfrom one is the SPF verdict that matters.
 */
function pickSpf(src: string): string | null {
  const re = /\bspf=([a-z]+)([^;]*)/gi;
  let firstSeen: string | null = null;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const v = m[1]!.toLowerCase();
    if (/smtp\.mailfrom=/i.test(m[2]!)) return v;
    firstSeen ??= v;
  }
  return firstSeen;
}

export function parseAuth(h: Headers_): AuthVerdict {
  const src = [...(h.get("authentication-results") ?? []), ...(h.get("arc-authentication-results") ?? [])].join("; ");
  const pick = (k: string) => {
    const m = new RegExp(`\\b${k}=([a-z]+)`, "i").exec(src);
    return m ? m[1]!.toLowerCase() : null;
  };
  const d = /\bheader\.d=([a-z0-9.-]+)/i.exec(src);
  return { spf: pickSpf(src) ?? pick("spf"), dkim: pick("dkim"), dmarc: pick("dmarc"), dkimDomain: d ? d[1]!.toLowerCase() : null };
}

interface TextPart {
  type: "plain" | "html";
  text: string;
  ok: boolean;
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number, end: number): number {
  outer: for (let i = from; i <= end - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function findTextPart(bytes: Uint8Array, start: number, end: number, headers: Headers_, depth: number, budget: { parts: number }): TextPart | null {
  const ctype = (first(headers, "content-type") || "text/plain").toLowerCase();
  const cte = (first(headers, "content-transfer-encoding") || "7bit").toLowerCase().trim();
  if (ctype.startsWith("multipart/")) {
    const boundary = param(first(headers, "content-type"), "boundary");
    if (!boundary || depth >= MIME_BUDGET.maxDepth) return null;
    const delim = new TextEncoder().encode("--" + boundary);
    const scanEnd = Math.min(end, MIME_BUDGET.scanBytes);
    let pos = indexOfBytes(bytes, delim, start, scanEnd);
    let plain: TextPart | null = null;
    let html: TextPart | null = null;
    while (pos >= 0 && budget.parts < MIME_BUDGET.maxParts) {
      const partStart = pos + delim.length;
      if (bytes[partStart] === 45 && bytes[partStart + 1] === 45) break; // closing --
      const next = indexOfBytes(bytes, delim, partStart, scanEnd);
      const partEnd = next < 0 ? scanEnd : next;
      budget.parts++;
      const [ph, bodyStart] = splitHeaders(bytes, partStart, partEnd);
      const sub = findTextPart(bytes, bodyStart, partEnd, parseHeaderBlock(ph.replace(/^\s*\r?\n/, "")), depth + 1, budget);
      if (sub?.type === "plain" && !plain) plain = sub;
      if (sub?.type === "html" && !html) html = sub;
      if (plain) break;
      if (next < 0) break;
      pos = next;
    }
    return plain ?? html;
  }
  const isPlain = ctype.startsWith("text/plain");
  const isHtml = ctype.startsWith("text/html");
  if (!isPlain && !isHtml) return null;
  const disp = (first(headers, "content-disposition") || "").toLowerCase();
  if (disp.startsWith("attachment")) return null;
  const rawEnd = Math.min(end, start + MIME_BUDGET.decodeBytes * 2);
  const rawText = latin1.decode(bytes.subarray(start, rawEnd));
  let body: Uint8Array;
  if (cte === "base64") body = decodeB64(rawText, MIME_BUDGET.decodeBytes);
  else if (cte === "quoted-printable") body = decodeQP(rawText, MIME_BUDGET.decodeBytes);
  else body = bytes.subarray(start, Math.min(end, start + MIME_BUDGET.decodeBytes));
  const { text, ok } = decodeCharset(body, param(first(headers, "content-type"), "charset"));
  return { type: isPlain ? "plain" : "html", text, ok };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

function extractLinks(source: string): { host: string; url: string }[] {
  const out: { host: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const m of source.matchAll(/https?:\/\/[^\s"'<>()]+/gi)) {
    if (out.length >= 3) break;
    const url = m[0].replace(/[.,;:!?]+$/, "");
    try {
      const u = new URL(url);
      if (/\.(png|jpe?g|gif|svg|webp|css)(\?|$)/i.test(u.pathname)) continue;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ host: u.hostname.toLowerCase(), url: url.slice(0, 2048) });
    } catch {
      /* ignore */
    }
  }
  return out;
}

function bestOtp(text: string): { code: string; conf: number } | null {
  const c = extractOtp(text)[0];
  if (!c || c.confidence < 0.6) return null;
  return { code: c.value, conf: c.confidence };
}

export function mimeLite(raw: Uint8Array): MimeSummary {
  const [headerText, bodyStart] = splitHeaders(raw, 0, raw.length);
  const h = parseHeaderBlock(headerText);
  const from = parseFrom(first(h, "from"));
  const subject = decodeWords(first(h, "subject") || "").slice(0, 300);
  const auth = parseAuth(h);
  const spoof = auth.dmarc === "fail" || (auth.spf === "fail" && auth.dkim === "fail");

  let needsClientParse = false;
  const part = findTextPart(raw, bodyStart, raw.length, h, 0, { parts: 0 });
  let text = "";
  let linkSource = "";
  if (part) {
    if (!part.ok) needsClientParse = true;
    if (part.type === "html") {
      linkSource = part.text.match(/href\s*=\s*["']?(https?:[^"'\s>]+)/gi)?.map((s) => s.replace(/^href\s*=\s*["']?/i, "")).join(" ") ?? "";
      text = htmlToText(part.text);
    } else {
      text = part.text;
      linkSource = text;
    }
  } else needsClientParse = true;

  const collapsed = text.replace(/\s+/g, " ").trim();
  let otp = bestOtp(subject) ?? bestOtp(collapsed.slice(0, MIME_BUDGET.otpChars));
  if (spoof) otp = null;
  return {
    fromAddr: from.addr,
    fromName: from.name,
    subject,
    preview: collapsed.slice(0, 160),
    otp,
    links: extractLinks(linkSource.slice(0, MIME_BUDGET.decodeBytes)),
    auth,
    spoof,
    needsClientParse,
    date: first(h, "date"),
  };
}
