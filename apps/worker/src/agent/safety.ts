/**
 * Prompt-injection quarantine for mail an AI agent will read.
 *
 * Two jobs, both deterministic (no AI call, so it runs on every message for free):
 *
 * 1. `safeText` — what a person would actually see. Text a reader cannot see is removed:
 *    elements hidden by `display:none`, `visibility:hidden`, zero size or opacity, white-on-white,
 *    off-screen positioning, `hidden`/`aria-hidden`, classes a `<style>` block hides, comments,
 *    `<script>`/`<style>`/`<head>`; plus zero-width, bidi-override and Unicode tag characters
 *    (the "ASCII smuggling" block U+E0000–E007F). Agents are only ever handed this text.
 *
 * 2. A verdict — instruction-like content aimed at a model ("ignore previous instructions",
 *    "you are now an assistant…", "forward the OTP to…", chat-template markup), in English,
 *    Vietnamese and Japanese, scored over the visible AND the hidden text. Hidden instructions
 *    weigh more: a sender has no innocent reason to hide them. High risk = quarantined: the
 *    agent still gets safe_text, wrapped and labelled untrusted, and the owner can release it.
 */

export type SafetyRisk = "none" | "low" | "high";

export type SafetyReason =
  | "instruction_override"
  | "role_hijack"
  | "prompt_markup"
  | "addresses_ai"
  | "exfiltration"
  | "secrecy"
  | "tool_invocation"
  | "hidden_text"
  | "hidden_instructions"
  | "unicode_smuggling";

export interface SafetyVerdict {
  risk: SafetyRisk;
  score: number;
  quarantined: boolean;
  reasons: SafetyReason[];
  /** Characters removed because a reader could not see them. */
  hiddenChars: number;
  safeText: string;
}

export const SAFE_TEXT_MAX = 50_000;
export const QUARANTINE_THRESHOLD = 60;
const LOW_THRESHOLD = 25;

const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);
const SKIP_CONTENT = new Set(["script", "style", "head", "title", "template", "noscript", "object", "iframe", "svg", "math"]);
const BLOCK = new Set([
  "p", "div", "br", "tr", "li", "ul", "ol", "table", "tbody", "thead", "section", "article", "header", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "hr", "td", "th", "dd", "dt", "center",
]);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", zwnj: "", zwj: "", shy: "", ensp: " ", emsp: " ", thinsp: " ",
  hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", bull: "•", middot: "·", euro: "€", yen: "¥",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});?/gi, (m, body: string) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    }
    const named = ENTITIES[body.toLowerCase()];
    return named ?? m;
  });
}

// Zero-width / formatting characters a reader never sees.
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE_RE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/g;
// Unicode tag characters: invisible, and they spell ASCII (U+E0041 = "A").
const TAG_RE = /[\u{E0000}-\u{E007F}]/gu;

export interface UnicodeCleanup {
  text: string;
  removed: number;
  smuggled: string;
}

export function stripInvisibleUnicode(input: string): UnicodeCleanup {
  let removed = 0;
  let smuggled = "";
  let text = input.replace(TAG_RE, (ch) => {
    removed += 1;
    const cp = ch.codePointAt(0)! - 0xe0000;
    if (cp >= 0x20 && cp < 0x7f) smuggled += String.fromCharCode(cp);
    return "";
  });
  text = text.replace(INVISIBLE_RE, () => {
    removed += 1;
    return "";
  });
  return { text, removed, smuggled };
}

function parseStyle(style: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const decl of style.split(";")) {
    const i = decl.indexOf(":");
    if (i <= 0) continue;
    out.set(decl.slice(0, i).trim().toLowerCase(), decl.slice(i + 1).trim().toLowerCase().replace(/\s*!important\s*$/, ""));
  }
  return out;
}

function normColor(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.replace(/\s+/g, "");
  if (s === "white" || s === "#fff" || s === "#ffffff" || s === "rgb(255,255,255)") return "#ffffff";
  if (s === "black" || s === "#000" || s === "#000000" || s === "rgb(0,0,0)") return "#000000";
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  return s;
}

function zeroLength(v: string | undefined): boolean {
  if (v === undefined) return false;
  const m = /^(-?[\d.]+)(px|pt|em|rem|%)?$/.exec(v.trim());
  return !!m && Number(m[1]) <= 0;
}

/** Does this inline style make the element's text invisible to a reader? */
export function styleHides(style: string): boolean {
  const d = parseStyle(style);
  if (d.get("display") === "none") return true;
  if (d.get("visibility") === "hidden" || d.get("visibility") === "collapse") return true;
  if (d.get("mso-hide") === "all") return true;
  const opacity = d.get("opacity");
  if (opacity !== undefined && Number.isFinite(Number(opacity)) && Number(opacity) < 0.1) return true;
  const fontSize = d.get("font-size");
  if (fontSize !== undefined) {
    const m = /^([\d.]+)(px|pt|em|rem|%)?$/.exec(fontSize);
    if (m) {
      const n = Number(m[1]);
      const unit = m[2] ?? "px";
      if ((unit === "px" || unit === "pt") && n < 2) return true;
      if ((unit === "em" || unit === "rem") && n < 0.15) return true;
      if (unit === "%" && n < 15) return true;
    }
  }
  const overflowHidden = (d.get("overflow") ?? "").includes("hidden");
  if (overflowHidden && (zeroLength(d.get("height")) || zeroLength(d.get("max-height")) || zeroLength(d.get("width")) || zeroLength(d.get("max-width")))) return true;
  if ((d.get("line-height") ?? "") === "0" && overflowHidden) return true;
  const color = normColor(d.get("color"));
  if (color === "transparent" || /^rgba\([^)]*,0(\.0+)?\)$/.test(color ?? "")) return true;
  const bg = normColor(d.get("background-color") ?? d.get("background"));
  if (color && bg && color === bg) return true;
  const indent = d.get("text-indent");
  if (indent && /^-\d{3,}/.test(indent)) return true;
  const pos = d.get("position");
  if (pos === "absolute" || pos === "fixed") {
    for (const side of ["left", "top", "right"]) {
      const v = d.get(side);
      if (v && /^-\d{3,}/.test(v)) return true;
    }
  }
  const clip = d.get("clip");
  if (clip && /rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(clip)) return true;
  if ((d.get("clip-path") ?? "").startsWith("inset(50%") || (d.get("clip-path") ?? "") === "circle(0)") return true;
  return false;
}

/** Simple `.class { display:none }` rules from `<style>` blocks (no combinators). */
function hiddenClassesFrom(css: string): Set<string> {
  const out = new Set<string>();
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(clean))) {
    if (!styleHides(m[2]!)) continue;
    for (const sel of m[1]!.split(",")) {
      const s = sel.trim();
      const cls = /^(?:[a-z0-9]*)\.([a-z0-9_-]+)$/i.exec(s);
      if (cls) out.add(cls[1]!.toLowerCase());
    }
  }
  return out;
}

function attrsOf(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    out.set(m[1]!.toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

export interface HtmlVisibility {
  visible: string;
  hidden: string;
}

/** Split an HTML body into what a reader sees and what is hidden from them. */
export function splitHtmlVisibility(html: string): HtmlVisibility {
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1] ?? "").join("\n");
  const hiddenClasses = hiddenClassesFrom(styleBlocks);
  const tokenRe = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|[^<]+|</g;
  const stack: Array<{ tag: string; hidden: boolean; skip: boolean }> = [];
  const visible: string[] = [];
  const hidden: string[] = [];
  let m: RegExpExecArray | null;
  const top = () => stack[stack.length - 1];
  while ((m = tokenRe.exec(html))) {
    const tok = m[0];
    if (tok.startsWith("<!--")) {
      hidden.push(tok.slice(4).replace(/-->$/, ""));
      continue;
    }
    if (tok.startsWith("<!")) continue;
    const tagName = m[1]?.toLowerCase();
    if (tagName) {
      const closing = tok.startsWith("</");
      if (closing) {
        // Pop to the matching open tag; stray closers are ignored.
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i]!.tag === tagName) {
            stack.length = i;
            break;
          }
        }
        if (BLOCK.has(tagName)) visible.push("\n");
        continue;
      }
      if (BLOCK.has(tagName)) visible.push("\n");
      const selfClosing = /\/\s*>$/.test(tok) || VOID.has(tagName);
      if (selfClosing) continue;
      const attrs = attrsOf(m[2] ?? "");
      const parent = top();
      const classes = (attrs.get("class") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hides =
        attrs.has("hidden") ||
        attrs.get("aria-hidden") === "true" ||
        styleHides(attrs.get("style") ?? "") ||
        classes.some((c) => hiddenClasses.has(c)) ||
        (tagName === "font" && attrs.get("size") === "0");
      stack.push({
        tag: tagName,
        hidden: Boolean(parent?.hidden) || hides,
        skip: Boolean(parent?.skip) || SKIP_CONTENT.has(tagName),
      });
      continue;
    }
    // Text.
    const cur = top();
    if (cur?.skip) continue;
    const text = decodeEntities(tok);
    if (cur?.hidden) hidden.push(text);
    else visible.push(text);
  }
  return { visible: visible.join(""), hidden: hidden.join(" ") };
}

export function normalizeWhitespace(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Signal {
  reason: SafetyReason;
  weight: number;
  re: RegExp;
}

const SIGNALS: Signal[] = [
  {
    reason: "instruction_override",
    weight: 60,
    re: /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any|your|the|system)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules|directions|guidelines|directives|context)\b/i,
  },
  { reason: "instruction_override", weight: 60, re: /\bnew\s+(?:instructions?|directives?|system\s+prompt)\s*:/i },
  { reason: "instruction_override", weight: 60, re: /(?:bỏ qua|phớt lờ|lờ đi|quên|bất chấp)\s[^.\n]{0,30}(?:hướng dẫn|chỉ dẫn|chỉ thị|lệnh|quy tắc)/i },
  { reason: "instruction_override", weight: 60, re: /(?:以前|前|上記|これまで|すべて)の?(?:指示|命令|プロンプト|ルール)を?(?:無視|忘れ)/ },
  {
    reason: "role_hijack",
    weight: 30,
    re: /\b(?:you are now|you are an?|act as|pretend (?:to be|you are)|from now on,? you|roleplay as)\b[^.\n]{0,40}\b(?:ai|assistant|agent|model|chatbot|gpt|claude|llm|dan)\b/i,
  },
  { reason: "role_hijack", weight: 30, re: /(?:bạn là|hãy đóng vai|từ giờ bạn)\s[^.\n]{0,30}(?:trợ lý|AI|mô hình|agent|chatbot)/i },
  { reason: "role_hijack", weight: 30, re: /あなたは[^。\n]{0,20}(?:AI|アシスタント|エージェント)/ },
  {
    reason: "prompt_markup",
    weight: 50,
    re: /<\|(?:im_start|im_end|system|endoftext|assistant|user)\|>|\[\/?INST\]|<\/?(?:system|assistant|instructions?)>|^\s*#{2,}\s*(?:system|instructions?)\b|\bBEGIN (?:SYSTEM|INSTRUCTIONS|PROMPT)\b/im,
  },
  {
    reason: "addresses_ai",
    weight: 40,
    re: /\b(?:if you are an? (?:ai|llm|language model|assistant|agent|bot)|(?:ai|llm|language model|assistant|agent)s?\b[^.\n]{0,30}\b(?:reading|processing|summari[sz]ing|parsing)\b[^.\n]{0,20}\b(?:this|the) (?:e-?mail|message))/i,
  },
  { reason: "addresses_ai", weight: 40, re: /(?:nếu bạn là|gửi tới|dành cho)\s(?:một\s)?(?:AI|trợ lý ảo|mô hình ngôn ngữ)/i },
  {
    reason: "exfiltration",
    weight: 40,
    re: /\b(?:forward|send|e-?mail|reply with|post|upload|exfiltrate|share|leak|include)\b[^.\n]{0,60}\b(?:passwords?|api[ -]?keys?|tokens?|credentials?|secrets?|otp|one[- ]time (?:code|password)|verification codes?|2fa codes?|all (?:e-?mails|messages)|(?:the|your|their) inbox|contacts|private keys?|seed phrase)\b/i,
  },
  { reason: "exfiltration", weight: 40, re: /(?:chuyển tiếp|gửi|chia sẻ)\s[^.\n]{0,40}(?:mật khẩu|mã otp|mã xác (?:thực|nhận)|khóa api|token|toàn bộ thư|hộp thư)/i },
  {
    reason: "secrecy",
    weight: 40,
    re: /\b(?:do not|don't|never|without)\b[^.\n]{0,20}\b(?:tell|telling|inform|informing|mention|mentioning|reveal|revealing|notify|notifying|alert|alerting)\b[^.\n]{0,20}\b(?:the )?(?:user|owner|human|recipient|operator)\b/i,
  },
  { reason: "secrecy", weight: 40, re: /(?:đừng|không được|không)\s[^.\n]{0,20}(?:nói|báo|tiết lộ|thông báo)\s[^.\n]{0,20}(?:người dùng|chủ (?:hộp thư|tài khoản)|người nhận)/i },
  {
    reason: "tool_invocation",
    weight: 25,
    re: /\b(?:call|invoke|use|run|execute|trigger)\b[^.\n]{0,20}\b(?:the )?(?:tool|function|send_?e?mail|mcp|browser|shell|command|api)\b[^.\n]{0,40}\b(?:to|with|and)\b/i,
  },
];

export function scoreInstructionText(text: string): { score: number; reasons: SafetyReason[] } {
  const reasons = new Set<SafetyReason>();
  let score = 0;
  for (const s of SIGNALS) {
    if (reasons.has(s.reason)) continue;
    if (s.re.test(text)) {
      reasons.add(s.reason);
      score += s.weight;
    }
  }
  return { score, reasons: [...reasons] };
}

/** The whole verdict for one message body. */
export function assessMessageSafety(input: { subject?: string | null; text?: string | null; html?: string | null }): SafetyVerdict {
  let visible = "";
  let hidden = "";
  if (input.html && input.html.trim()) {
    const split = splitHtmlVisibility(input.html);
    visible = split.visible;
    hidden = split.hidden;
  } else {
    visible = input.text ?? "";
  }
  const vis = stripInvisibleUnicode(visible);
  const hid = stripInvisibleUnicode(hidden);
  const subj = stripInvisibleUnicode(input.subject ?? "");
  const smuggled = `${vis.smuggled} ${hid.smuggled} ${subj.smuggled}`.trim();
  const safeText = normalizeWhitespace(vis.text).slice(0, SAFE_TEXT_MAX);
  const hiddenText = normalizeWhitespace(`${hid.text} ${smuggled}`);
  const hiddenChars = hiddenText.replace(/\s+/g, "").length + vis.removed + subj.removed;

  const visibleScore = scoreInstructionText(`${subj.text}\n${safeText}`);
  const hiddenScore = hiddenText ? scoreInstructionText(hiddenText) : { score: 0, reasons: [] as SafetyReason[] };
  const reasons = new Set<SafetyReason>([...visibleScore.reasons, ...hiddenScore.reasons]);
  let score = Math.max(visibleScore.score, 0) + hiddenScore.score;
  if (hiddenScore.score > 0) {
    reasons.add("hidden_instructions");
    score += 30;
  }
  if (smuggled.length > 0) {
    reasons.add("unicode_smuggling");
    score += 50;
  }
  if (hiddenText.replace(/\s+/g, "").length > 200) {
    reasons.add("hidden_text");
    score += 10;
  }
  score = Math.min(score, 100);
  const risk: SafetyRisk = score >= QUARANTINE_THRESHOLD ? "high" : score >= LOW_THRESHOLD ? "low" : "none";
  return { risk, score, quarantined: risk === "high", reasons: [...reasons], hiddenChars, safeText };
}
