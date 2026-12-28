/**
 * Email HTML is hostile input (section 19). We never inject it into the app DOM; the
 * only place it is rendered is a `sandbox=""` iframe (see web/MessageHtml).
 *
 * Phase 2 upgrade:
 * 1. Streaming `HTMLRewriter` execution (`sanitizeEmailHtmlAsync` / `sanitizeEmailHtmlResponse`)
 *    on Cloudflare Workers (`workerd`), avoiding whole-DOM regex backtracking and 128 MB RAM spikes
 *    on multi-megabyte HTML newsletters, with an identical deterministic fallback in Node tests.
 * 2. Hardened CSS Property & Value Allowlist (`sanitizeStyle`) supporting modern flexbox, grid,
 *    and table email layouts while defeating CSS comment/backslash smuggling (`u/*x*\/rl(...)`,
 *    `\75\72\6c`), `image-set()`, `expression()`, negative-margin overlays, and external fetches.
 */

const ALLOWED_TAGS = new Set([
  "a", "p", "br", "div", "span", "strong", "b", "em", "i", "u", "s", "del", "ins", "mark", "small", "sub", "sup",
  "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "code",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
  "hr", "img", "figure", "figcaption", "center", "section", "article", "header", "footer", "main",
  "details", "summary", "abbr", "time", "wbr",
]);

const NEVER_RENDER_LIST = [
  "title", "script", "style", "iframe", "object", "embed", "form", "input", "button",
  "textarea", "select", "option", "svg", "math", "link", "meta", "base", "noscript",
  "template", "applet", "marquee", "frame", "frameset", "xmp", "noembed", "noframes",
  "plaintext", "xml",
] as const;

const NEVER_RENDER = NEVER_RENDER_LIST.join("|");
const NEVER_RENDER_SET = new Set<string>(NEVER_RENDER_LIST);
const NEVER_RENDER_SELECTOR = NEVER_RENDER_LIST.join(",");

const DROP_WITH_CONTENT = new RegExp(`<\\s*(${NEVER_RENDER})(?:\\b[^>]*)?>[\\s\\S]*?<\\/\\s*\\1\\s*>`, "gi");
const DROP_MSO_XML_BLOCKS = /<\s*(?:o|v|w):[a-zA-Z0-9_-]+(?:\b[^>]*)?>[\s\S]*?<\s*\/\s*(?:o|v|w):[a-zA-Z0-9_-]+\s*>/gi;
const DROP_UNCLOSED_RAW = /<\s*(?:script|style|title)\b[^>]*>[\s\S]*$/gi;

const SAFE_HREF = /^(?:https?:|mailto:|tel:)/i;

const GLOBAL_ATTRS = new Set([
  "alt", "title", "colspan", "rowspan", "align", "valign", "width", "height",
  "bgcolor", "cellpadding", "cellspacing", "border", "dir", "lang",
]);

export const SAFE_CSS_PROPS = new Set([
  // Typography
  "color", "background-color", "background", "font", "font-size", "font-weight", "font-style",
  "font-family", "font-variant", "line-height", "text-align", "text-decoration",
  "text-decoration-line", "text-decoration-style", "text-decoration-color", "text-transform",
  "text-indent", "text-overflow", "letter-spacing", "word-spacing", "white-space",
  "word-break", "word-wrap", "overflow-wrap",
  // Box model & borders
  "display", "box-sizing",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-width", "border-style", "border-radius",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-left-radius", "border-bottom-right-radius",
  "border-collapse", "border-spacing", "table-layout",
  "list-style", "list-style-type", "list-style-position",
  // Sizing, Flexbox & Grid
  "width", "max-width", "min-width", "height", "max-height", "min-height", "vertical-align",
  "flex", "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis",
  "justify-content", "align-items", "align-self", "gap", "row-gap", "column-gap",
  "grid-template-columns",
  "overflow", "overflow-x", "overflow-y", "opacity", "visibility",
]);

const SAFE_DISPLAY_VALUES =
  /^(?:none|block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-row|table-cell|table-header-group|table-row-group|list-item)$/i;

function decodeNumericAndBasicEntities(s: string): string {
  let cur = s;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cur
      .replace(/&amp;/gi, "&")
      .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : "";
      })
      .replace(/&#([0-9]{1,7});?/g, (_m, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : "";
      })
      .replace(/&colon;/gi, ":")
      .replace(/&tab;/gi, "\t")
      .replace(/&newline;/gi, "\n");
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Filter inline CSS declarations against an explicit property and value allowlist.
 * Strips CSS comments first and rejects CSS hex/backslash escapes (`\75\72\6c`) so
 * obfuscated `url()` / `expression()` fetches can never bypass inspection.
 */
export function sanitizeStyle(raw: string): string | null {
  const decoded = decodeNumericAndBasicEntities(raw).replace(/\/\*[\s\S]*?\*\//g, "");
  if (decoded.includes("\\") || decoded.includes("/*")) return null;

  const kept: string[] = [];
  for (const decl of decoded.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    // eslint-disable-next-line no-control-regex
    const val = decl.slice(colon + 1).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!SAFE_CSS_PROPS.has(prop) || !val || val.length > 240 || val.includes("&")) continue;

    // Block external fetches, IE expressions, @imports, data: URIs, and script bindings.
    if (
      /(?:url\s*\(|expression\s*\(|image-set\s*\(|src\s*\(|@|-moz-binding|javascript:|vbscript:|data:|behavior\s*:)/i.test(
        val,
      )
    ) {
      continue;
    }
    // Prevent UI redressing / negative-margin overlays escaping flow boxes.
    if (prop.startsWith("margin") && /(?:^|[\s(])-\d/.test(val)) continue;
    if (prop === "display" && !SAFE_DISPLAY_VALUES.test(val)) continue;

    kept.push(`${prop}:${val}`);
  }
  return kept.length > 0 ? kept.join(";") : null;
}

interface AttrPair {
  name: string;
  value: string | null;
}

function parseAttributes(raw: string): AttrPair[] {
  const out: AttrPair[] = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of raw.matchAll(re)) {
    const name = (m[1] ?? "").toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? (m[1] ? null : null);
    out.push({ name, value: value === null ? null : value });
  }
  return out;
}

function sanitizeHref(value: string): string | null {
  const decoded = decodeNumericAndBasicEntities(value);
  // eslint-disable-next-line no-control-regex
  const v = decoded.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (v.startsWith("#") && /^#[A-Za-z0-9_.:-]+$/.test(v)) return v;
  if (!SAFE_HREF.test(v)) return null;
  return v;
}

function sanitizeImgSrc(value: string, allowRemote: boolean, keepCid = false): string | null {
  const decoded = decodeNumericAndBasicEntities(value);
  // eslint-disable-next-line no-control-regex
  const v = decoded.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (keepCid && /^cid:/i.test(v)) return v;
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]{1,350000}$/i.test(v)) {
    return v.replace(/\s+/g, "");
  }
  if (!allowRemote) return null;
  return /^https:\/\//i.test(v) ? v : null;
}

function sanitizeImgSrcset(value: string, allowRemote: boolean): string | null {
  if (!allowRemote) return null;
  const decoded = decodeNumericAndBasicEntities(value);
  const candidates: string[] = [];
  for (const part of decoded.split(",")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const url = tokens[0];
    if (!url || !/^https:\/\//i.test(url)) continue;
    const descriptor = tokens[1] && /^\d+(?:\.\d+)?[wx]$/.test(tokens[1]) ? ` ${tokens[1]}` : "";
    candidates.push(`${url}${descriptor}`);
  }
  return candidates.length > 0 ? candidates.join(", ") : null;
}


/**
 * Reader hints. Two constant attributes the sanitizer itself writes (the email can never
 * supply them: every other `data-*` is dropped), so the web reader can fold quoted history
 * and show a placeholder where a remote image was blocked, without trusting any class name
 * or attribute from the message.
 *
 * - `data-mv-quote="1"`: quoted history (Gmail/Yahoo/Thunderbird/Proton quote wrappers,
 *   Apple Mail `<blockquote type="cite">`); `"after"`: Outlook's reply header — it and every
 *   sibling after it are the quoted original.
 * - `data-mv-blocked="1"`: an `<img>` whose remote source was withheld.
 */
const QUOTE_CLASS = /(?:^|\s)(?:x_)?(?:gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote|gmail_extra)(?:\s|$)/i;
const QUOTE_AFTER_ID = /^(?:x_)?(?:divRplyFwdMsg|appendonsend|OLK_SRC_BODY_SECTION)$/i;
const REMOTE_SRC = /^\s*(?:https?:)?\/\//i;

function readerHints(
  tag: string,
  attrs: Iterable<{ name: string; value: string | null }>,
  srcKept: boolean,
): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let blocked = false;
  for (const { name, value } of attrs) {
    const v = value ?? "";
    if (name === "class" && QUOTE_CLASS.test(v)) quote ??= "1";
    else if (name === "type" && tag === "blockquote" && v.trim().toLowerCase() === "cite") quote ??= "1";
    else if (name === "id" && QUOTE_AFTER_ID.test(v.trim())) quote = "after";
    else if (name === "src" && tag === "img" && !srcKept && REMOTE_SRC.test(decodeNumericAndBasicEntities(v))) blocked = true;
  }
  if (quote) out.push(`data-mv-quote=${quote}`);
  if (blocked) out.push("data-mv-blocked=1");
  return out;
}

function filterAttributes(
  tag: string,
  raw: string,
  allowRemoteImages: boolean,
  keepCidImages: boolean,
): string {
  const attrs = parseAttributes(raw);
  const kept: string[] = [];
  const isAnchor = tag === "a";
  let isFragmentHref = false;
  let srcKept = false;
  for (const { name, value } of attrs) {
    if (name.startsWith("on")) continue;
    if (name === "style") {
      const safeStyle = value ? sanitizeStyle(value) : null;
      if (safeStyle) kept.push(`style="${escapeAttr(safeStyle)}"`);
      continue;
    }
    if (
      name === "srcdoc" ||
      name === "formaction" ||
      name === "xlink:href" ||
      name === "dynsrc" ||
      name === "lowsrc"
    ) {
      continue;
    }

    if (name === "href" && isAnchor) {
      const href = value ? sanitizeHref(value) : null;
      if (href) {
        isFragmentHref = href.startsWith("#");
        kept.push(`href="${escapeAttr(href)}"`);
      }
      continue;
    }
    if (name === "src" && tag === "img") {
      const src = value ? sanitizeImgSrc(value, allowRemoteImages, keepCidImages) : null;
      if (src) {
        srcKept = true;
        kept.push(`src="${escapeAttr(src)}"`);
      }
      continue;
    }
    if (name === "srcset" && tag === "img") {
      const srcset = value ? sanitizeImgSrcset(value, allowRemoteImages) : null;
      if (srcset) kept.push(`srcset="${escapeAttr(srcset)}"`);
      continue;
    }
    if (name === "target" || name === "rel") continue;

    if (GLOBAL_ATTRS.has(name) && value != null) {
      kept.push(`${name}="${escapeAttr(value)}"`);
    }
  }
  if (isAnchor && !isFragmentHref) {
    kept.push('target="_blank"', 'rel="noopener noreferrer nofollow"');
  }
  for (const hint of readerHints(tag, attrs, srcKept)) {
    const [n, v] = hint.split("=");
    kept.push(`${n}="${v}"`);
  }
  return kept.length ? " " + kept.join(" ") : "";
}

function escapeAttr(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface SanitizeOptions {
  allowRemoteImages?: boolean;
  /** Keep `src="cid:…"` references (the message's own attachments) instead of dropping them. */
  keepCidImages?: boolean;
  maxChars?: number;
}

export function sanitizeEmailHtml(input: string, opts: SanitizeOptions = {}): string {
  const allowRemote = opts.allowRemoteImages ?? false;
  const keepCid = opts.keepCidImages ?? false;
  const maxChars = opts.maxChars ?? 500_000;
  if (!input) return "";

  let html = input.replace(/<!--[\s\S]*?-->/g, "").replace(/<![a-z][^>]*>|<\?[^>]*\?>/gi, "");
  html = html
    .replace(DROP_MSO_XML_BLOCKS, "")
    .replace(DROP_WITH_CONTENT, "")
    .replace(DROP_UNCLOSED_RAW, "");

  let out = "";
  let last = 0;
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  for (const m of html.matchAll(tagRe)) {
    const full = m[0];
    const tag = (m[1] ?? "").toLowerCase();
    const attrRaw = m[2] ?? "";
    const isClosing = full.startsWith("</");
    const index = m.index ?? 0;

    out += escapeText(html.slice(last, index));
    last = index + full.length;

    if (!ALLOWED_TAGS.has(tag)) continue;
    if (isClosing) {
      out += `</${tag}>`;
    } else {
      const selfClose = full.trimEnd().endsWith("/>");
      const allowed = filterAttributes(tag, attrRaw, allowRemote, keepCid);
      out += `<${tag}${allowed}${selfClose ? " /" : ""}>`;
    }
  }
  out += escapeText(html.slice(last));

  if (out.length > maxChars) out = out.slice(0, maxChars);
  return out;
}

interface RuntimeHtmlRewriterElement {
  tagName: string;
  attributes: Iterable<[string, string]>;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  remove(): void;
  removeAndKeepContent(): void;
}

interface RuntimeHtmlRewriter {
  on(
    selector: string,
    handlers: {
      element?: (el: RuntimeHtmlRewriterElement) => void;
    },
  ): RuntimeHtmlRewriter;
  onDocument(handlers: {
    comments?: (c: { remove(): void }) => void;
  }): RuntimeHtmlRewriter;
  transform(response: Response): Response;
}

/**
 * Streaming HTMLRewriter sanitizer for Cloudflare Workers (`workerd`).
 * Processes multi-megabyte HTML streams in C++ without building a JS DOM or regex-scanning
 * large buffers, falling back seamlessly to `sanitizeEmailHtml` in Node unit test environments.
 */
export async function sanitizeEmailHtmlAsync(
  input: string | ReadableStream<Uint8Array>,
  opts: SanitizeOptions = {},
): Promise<string> {
  const allowRemote = opts.allowRemoteImages ?? false;
  const keepCid = opts.keepCidImages ?? false;
  const maxChars = opts.maxChars ?? 500_000;

  const RewriterCtor = (
    globalThis as unknown as { HTMLRewriter?: new () => RuntimeHtmlRewriter }
  ).HTMLRewriter;

  if (!RewriterCtor) {
    const raw =
      typeof input === "string"
        ? input
        : await new Response(input).text();
    return sanitizeEmailHtml(raw, opts);
  }

  const sourceResponse =
    typeof input === "string"
      ? new Response(input.replace(DROP_MSO_XML_BLOCKS, ""), {
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      : new Response(input, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });

  const rewriter = new RewriterCtor()
    .onDocument({
      comments(comment) {
        comment.remove();
      },
    })
    .on(NEVER_RENDER_SELECTOR, {
      element(el) {
        el.remove();
      },
    })
    .on("*", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (NEVER_RENDER_SET.has(tag) || tag.includes(":")) {
          el.remove();
          return;
        }
        if (!ALLOWED_TAGS.has(tag)) {
          el.removeAndKeepContent();
          return;
        }

        const snapshot = [...el.attributes];
        const isAnchor = tag === "a";
        let isFragmentHref = false;
        let srcKept = false;

        for (const [rawName, value] of snapshot) {
          const name = rawName.toLowerCase();
          if (name.startsWith("on")) {
            el.removeAttribute(rawName);
            continue;
          }
          if (name === "style") {
            const safeStyle = sanitizeStyle(value);
            if (safeStyle) el.setAttribute("style", safeStyle);
            else el.removeAttribute(rawName);
            continue;
          }
          if (name === "href" && isAnchor) {
            const href = sanitizeHref(value);
            if (href) {
              isFragmentHref = href.startsWith("#");
              el.setAttribute("href", href);
            } else {
              el.removeAttribute(rawName);
            }
            continue;
          }
          if (name === "src" && tag === "img") {
            const src = sanitizeImgSrc(value, allowRemote, keepCid);
            if (src) {
              srcKept = true;
              el.setAttribute("src", src);
            } else el.removeAttribute(rawName);
            continue;
          }
          if (name === "srcset" && tag === "img") {
            const srcset = sanitizeImgSrcset(value, allowRemote);
            if (srcset) el.setAttribute("srcset", srcset);
            else el.removeAttribute(rawName);
            continue;
          }
          if (name === "target" || name === "rel") {
            el.removeAttribute(rawName);
            continue;
          }
          if (!GLOBAL_ATTRS.has(name)) {
            el.removeAttribute(rawName);
          }
        }

        if (isAnchor && !isFragmentHref) {
          el.setAttribute("target", "_blank");
          el.setAttribute("rel", "noopener noreferrer nofollow");
        }
        const hints = readerHints(
          tag,
          snapshot.map(([n, v]) => ({ name: n.toLowerCase(), value: v })),
          srcKept,
        );
        for (const hint of hints) {
          const [n, v] = hint.split("=");
          if (n && v) el.setAttribute(n, v);
        }
      },
    });

  const transformed = rewriter.transform(sourceResponse);
  const out = await transformed.text();
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

const BARE_AMP = /&(?!#x[0-9a-f]{1,8};|#[0-9]{1,8};|[a-zA-Z][a-zA-Z0-9]{1,31};)/gi;

function escapeText(text: string): string {
  return text.replace(BARE_AMP, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
