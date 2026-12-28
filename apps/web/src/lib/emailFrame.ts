import frameSheet from "../styles/email-frame.css?raw";

/**
 * Turns the server-sanitized HTML of one message into the document its reading frame shows.
 *
 * The HTML arrives already sanitized (no scripts, no handlers, no forms, no remote fetch
 * unless the owner allowed images). This step only *arranges* it, inside an inert
 * `DOMParser` document that never runs or loads anything:
 *
 *   - 1×1 tracking pixels are dropped; each remote image the server withheld
 *     (`data-mv-blocked`) becomes a quiet placeholder of the same size, and is counted
 *     so the reader can say "N ảnh từ xa đã bị chặn" once, above the letter;
 *   - quoted history (`data-mv-quote`, or an "On … wrote:" line followed by a
 *     `<blockquote>`) folds behind a native `<details>` "•••" — no script needed to open it;
 *   - the message is classed "designed" (it paints its own backgrounds/colours) or
 *     "simple" (plain text dressed as HTML). Simple mail adopts the app's theme, dark
 *     included; designed mail always keeps the paper it was designed on, so a sender's dark
 *     text is never put on a dark background.
 */

export type EmailTheme = "light" | "dark";

export interface PreparedEmail {
  /** The full `srcdoc` for the sandboxed frame. */
  srcDoc: string;
  /** Remote images the server withheld and that now show as placeholders. */
  blockedImages: number;
  /** Whether quoted history was folded behind "•••". */
  foldedQuote: boolean;
  /** True when the mail paints its own backgrounds/colours (kept on paper in dark mode). */
  designed: boolean;
}

const WROTE_LINE =
  /(wrote|đã viết|viết|a écrit|schrieb|escribió|scrisse|escreveu|написал\(а\)?|написал|写道|寫道|のメッセージ|작성)\s*:?\s*$/i;
const FORWARD_HEAD =
  /^\s*(-{3,}\s*(forwarded message|original message|tin nhắn đã chuyển tiếp|thư chuyển tiếp)|begin forwarded message|転送されたメッセージ)/i;
const COLOUR_DECL = /(?:^|;)\s*(background(?:-color)?|color)\s*:\s*([^;]+)/gi;

function px(v: string | null | undefined): number | null {
  if (!v) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(v);
  return m ? Number(m[1]) : null;
}

function styleDim(el: Element, prop: "width" | "height"): number | null {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`, "i").exec(
    el.getAttribute("style") ?? "",
  );
  return m ? Number(m[1]) : null;
}

function isNeutral(colour: string): boolean {
  const c = colour
    .trim()
    .toLowerCase()
    .replace(/\s*!important$/, "");
  if (
    /^(transparent|inherit|initial|unset|currentcolor|none|white|black|#fff|#ffffff|#000|#000000)$/.test(
      c,
    )
  )
    return true;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  let r: number, g: number, b: number;
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((ch) => ch + ch).join("") : hex[1]!;
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
  } else {
    const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(c);
    if (!rgb) return false;
    r = +rgb[1]!;
    g = +rgb[2]!;
    b = +rgb[3]!;
  }
  // A grey of any lightness is "no colour of its own"; a tint or a hue is design.
  return Math.max(r, g, b) - Math.min(r, g, b) <= 14;
}

/** Does the mail paint its own surfaces or brand colours? */
export function isDesigned(root: ParentNode): boolean {
  for (const el of root.querySelectorAll("[bgcolor],[background]")) {
    const v = el.getAttribute("bgcolor");
    if (v === null || !/^(#fff(fff)?|white|transparent)$/i.test(v.trim())) return true;
  }
  for (const el of root.querySelectorAll("[style]")) {
    const style = el.getAttribute("style") ?? "";
    COLOUR_DECL.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = COLOUR_DECL.exec(style))) {
      const prop = m[1]!.toLowerCase();
      const val = m[2]!;
      if (prop === "color" && isNeutral(val)) continue;
      if (prop !== "color" && /^\s*(none|transparent|inherit|initial|unset)\b/i.test(val)) continue;
      return true;
    }
  }
  return false;
}

function placeholderFor(doc: Document, img: Element, label: string): Element | null {
  const w = px(img.getAttribute("width")) ?? styleDim(img, "width");
  const h = px(img.getAttribute("height")) ?? styleDim(img, "height");
  if ((w !== null && w <= 2) || (h !== null && h <= 2)) return null; // tracker
  const ph = doc.createElement("span");
  ph.classList.add("mv-ph");
  ph.setAttribute("role", "img");
  const alt = (img.getAttribute("alt") ?? "").trim();
  ph.setAttribute("aria-label", alt || label);
  const parts: string[] = [];
  // Small icons keep their exact box; anything larger is "up to its width", so a 640px
  // hero never forces a phone-width table wider than the screen.
  if (w && w <= 120) parts.push(`width:${w}px`);
  else if (w) parts.push(`width:100%`, `max-width:${w}px`);
  if (w && h) parts.push(`aspect-ratio:${w} / ${h}`);
  else if (h) parts.push(`height:${h}px`);
  if (parts.length) ph.setAttribute("style", parts.join(";"));
  if (alt && (w ?? 200) >= 64 && (h ?? 40) >= 22) {
    const t = doc.createElement("span");
    t.classList.add("mv-ph-alt");
    t.textContent = alt;
    ph.appendChild(t);
  }
  return ph;
}

function foldInto(doc: Document, nodes: Node[], label: string): HTMLDetailsElement | null {
  const first = nodes[0];
  if (!first?.parentNode) return null;
  const details = doc.createElement("details");
  details.className = "mv-quote";
  const summary = doc.createElement("summary");
  summary.setAttribute("aria-label", label);
  summary.setAttribute("title", label);
  summary.textContent = "•••";
  details.appendChild(summary);
  first.parentNode.insertBefore(details, first);
  for (const n of nodes) details.appendChild(n);
  return details;
}

function meaningfulTextOutside(root: Element, inside: Element): number {
  let n = 0;
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (inside.contains(node)) continue;
    n += (node.textContent ?? "").replace(/\s+/g, "").length;
  }
  return n;
}

/** Fold quoted history; returns whether anything was folded. */
export function foldQuotes(doc: Document, root: Element, label = "Show quoted text"): boolean {
  let folded = false;
  const tryFold = (nodes: Node[], probe: Element) => {
    if (FORWARD_HEAD.test(probe.textContent ?? "")) return; // a forward IS the message
    if (meaningfulTextOutside(root, probe) < 2) return; // nothing new: show the quote
    if (foldInto(doc, nodes, label)) folded = true;
  };

  // Outlook: the reply header and everything after it.
  const after = root.querySelector('[data-mv-quote="after"]');
  if (after?.parentNode) {
    const nodes: Node[] = [];
    for (let n: ChildNode | null = after; n; n = n.nextSibling) nodes.push(n);
    const wrap = doc.createElement("div");
    after.parentNode.insertBefore(wrap, after);
    for (const n of nodes) wrap.appendChild(n);
    tryFold([wrap], wrap);
    if (!folded) wrap.replaceWith(...Array.from(wrap.childNodes));
  }

  // Marked quote wrappers, outermost only.
  for (const el of Array.from(root.querySelectorAll('[data-mv-quote="1"]'))) {
    if (!el.isConnected || el.parentElement?.closest("[data-mv-quote], details.mv-quote")) continue;
    tryFold([el], el);
  }

  // Unmarked: "On … wrote:" right before a <blockquote>.
  for (const bq of Array.from(root.querySelectorAll("blockquote"))) {
    if (
      !bq.isConnected ||
      bq.closest("details.mv-quote") ||
      bq.parentElement?.closest("blockquote")
    )
      continue;
    const prev = bq.previousElementSibling;
    const prevText = (prev?.textContent ?? "").trim();
    if (prev && WROTE_LINE.test(prevText) && prevText.length < 300) tryFold([prev, bq], bq);
  }
  return folded;
}

/** Theme values the frame stylesheet reads, as custom properties on the frame's <html>. */
export function frameVars(opts: {
  theme: EmailTheme;
  designed: boolean;
  fontSize: number;
}): string {
  const adapt = opts.theme === "dark" && !opts.designed;
  const v = adapt
    ? { ink: "#f3ecdf", paper: "#221f18", muted: "#c9bfad", rule: "#3a352a", link: "#f2e7b8" }
    : { ink: "#1b1b1b", paper: "#ffffff", muted: "#6b6459", rule: "#e6e0d4", link: "#1a4fa0" };
  return `--mv-ink:${v.ink};--mv-paper:${v.paper};--mv-muted:${v.muted};--mv-rule:${v.rule};--mv-link:${v.link};--mv-size:${opts.fontSize}px`;
}

export function frameCsp(allowRemoteImages: boolean): string {
  const img = allowRemoteImages ? "data: blob: https:" : "data: blob:";
  return `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:; script-src 'none'; form-action 'none'; base-uri 'none'`;
}

/** Build the frame document for one sanitized message. */
export function prepareEmail(
  html: string,
  opts: {
    theme: EmailTheme;
    fontSize: number;
    allowRemoteImages: boolean;
    dir?: "rtl" | "ltr" | null;
    labels?: { blockedImage: string; quoted: string };
  },
): PreparedEmail {
  const doc = new DOMParser().parseFromString(
    `<!doctype html><html><body><div id="mv-root">${html}</div></body></html>`,
    "text/html",
  );
  const root = doc.getElementById("mv-root")!;

  const labels = opts.labels ?? {
    blockedImage: "Remote image blocked",
    quoted: "Show quoted text",
  };
  let blockedImages = 0;
  for (const img of Array.from(root.querySelectorAll("img"))) {
    const w = px(img.getAttribute("width")) ?? styleDim(img, "width");
    const h = px(img.getAttribute("height")) ?? styleDim(img, "height");
    const tracker = (w !== null && w <= 2) || (h !== null && h <= 2);
    if (img.hasAttribute("data-mv-blocked")) {
      if (tracker) {
        img.remove();
        continue;
      }
      blockedImages += 1;
      const ph = placeholderFor(doc, img, labels.blockedImage);
      if (ph) img.replaceWith(ph);
      else img.remove();
    } else if (tracker || !img.getAttribute("src")) {
      img.remove();
    }
  }

  const foldedQuote = foldQuotes(doc, root, labels.quoted);
  const designed = isDesigned(root);
  const textDir = opts.dir ?? null;

  if (!designed) root.classList.add("is-simple");
  const htmlEl = doc.documentElement;
  if (textDir) htmlEl.setAttribute("dir", textDir);
  if (opts.theme === "dark" && !designed) htmlEl.classList.add("mv-adapt");
  htmlEl.setAttribute("style", frameVars({ theme: opts.theme, designed, fontSize: opts.fontSize }));
  const head = doc.head;
  const meta = (attrs: Record<string, string>) => {
    const m = doc.createElement("meta");
    for (const [k, v] of Object.entries(attrs)) m.setAttribute(k, v);
    head.appendChild(m);
  };
  meta({ charset: "utf-8" });
  meta({ name: "viewport", content: "width=device-width,initial-scale=1" });
  meta({ "http-equiv": "Content-Security-Policy", content: frameCsp(opts.allowRemoteImages) });
  meta({ name: "referrer", content: "no-referrer" });
  const style = doc.createElement("style");
  style.textContent = frameSheet;
  head.appendChild(style);
  const srcDoc = `<!doctype html>${htmlEl.outerHTML}`;
  return { srcDoc, blockedImages, foldedQuote, designed };
}

/** Pick the base direction from the text itself when the mail does not declare one. */
export function guessDir(html: string): "rtl" | null {
  const text = html.replace(/<[^>]+>/g, " ").slice(0, 2000);
  const rtl = (text.match(/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/g) ?? []).length;
  const ltr = (text.match(/[A-Za-z\u00c0-\u024f\u1e00-\u1eff\u3040-\u30ff\u4e00-\u9fff]/g) ?? [])
    .length;
  return rtl > ltr ? "rtl" : null;
}
