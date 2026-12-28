import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { t } from "../lib/i18n";
import { guessDir, prepareEmail, type EmailTheme, type PreparedEmail } from "../lib/emailFrame";

/** Below this the mail is unreadable when scaled; it scrolls sideways inside the frame instead. */
const MIN_SCALE = 0.42;
/** A token this long without a space can only be a URL, an ID or a hash. */
const LONG_TOKEN = /\S{36,}/;

/**
 * Estimate a first height so the page does not jump from 0 while the frame loads. The real
 * height replaces it as soon as the document is measured.
 */
function estimateFrameHeight(html: string, fontSize: number): number {
  const blocks = (html.match(/<(p|div|tr|li|h[1-6]|br|hr|blockquote|pre)\b/gi) ?? []).length;
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const lines = Math.max(Math.ceil(text.length / 60), Math.round(blocks * 0.8));
  return Math.max(80, Math.min(900, 24 + lines * Math.round(fontSize * 1.6)));
}

/** A grid of figures (≥5 columns, or header cells) scrolls sideways instead of shrinking the whole letter. */
function isDataTable(table: HTMLTableElement): boolean {
  if (table.querySelector("table")) return false;
  if (table.querySelector("th")) return true;
  const firstRow = table.rows[0];
  return (firstRow?.cells.length ?? 0) >= 5 || Number(table.getAttribute("border") ?? 0) > 0;
}

export interface MessageHtmlMeta {
  blockedImages: number;
  foldedQuote: boolean;
  designed: boolean;
}

/**
 * One message's HTML, in a sandboxed frame that is exactly as tall as the letter.
 *
 * Security (unchanged in spirit, tightened in detail):
 *   1. The HTML is sanitized on the server; nothing executable reaches the browser.
 *   2. `sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"` — still NO
 *      `allow-scripts`, NO `allow-forms`, NO top navigation. `allow-same-origin` lets *this*
 *      page measure and arrange the frame (height, fit-to-width, quote fold); with scripts
 *      disabled the frame itself can do nothing with that origin (the Proton / Close model).
 *   3. A meta CSP inside the frame: `script-src 'none'`, `form-action 'none'`, `base-uri
 *      'none'`, images only from `data:`/`blob:` until the owner allows remote ones.
 *   4. `srcDoc`, never a `blob:` URL (iOS WebKit blanks nested blob frames).
 *
 * Layout: a responsive mail fills the width; a fixed 600–640px layout is scaled down to fit
 * (Gmail's "auto-fit"); a wide data table gets its own horizontal scroller; designed mail
 * keeps its paper in dark mode while simple mail adopts the theme.
 */
export function MessageHtml({
  html,
  allowRemoteImages = false,
  fontSize = 15,
  theme = "light",
  onMeta,
}: {
  html: string;
  allowRemoteImages?: boolean;
  fontSize?: number;
  theme?: EmailTheme;
  onMeta?: (meta: MessageHtmlMeta) => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const dir = useMemo(() => guessDir(html), [html]);
  const prepared: PreparedEmail = useMemo(
    () =>
      prepareEmail(html, {
        theme,
        fontSize,
        allowRemoteImages,
        dir,
        labels: { blockedImage: t("reader.imageBlocked"), quoted: t("reader.showQuoted") },
      }),
    [allowRemoteImages, dir, fontSize, html, theme],
  );
  const estimated = useMemo(() => estimateFrameHeight(html, fontSize), [fontSize, html]);

  useEffect(() => {
    onMeta?.({ blockedImages: prepared.blockedImages, foldedQuote: prepared.foldedQuote, designed: prepared.designed });
  }, [onMeta, prepared]);

  const fit = useCallback(() => {
    const frame = frameRef.current;
    let doc: Document | null = null;
    try {
      doc = frame?.contentDocument ?? null;
    } catch {
      doc = null;
    }
    const root = doc?.getElementById("mv-root") as HTMLElement | null;
    if (!frame || !doc || !root) return;
    const avail = frame.clientWidth;
    if (avail <= 0) return;

    // Measure the letter at its natural size.
    root.classList.remove("is-scaled");
    root.style.width = "";
    root.style.transform = "";
    doc.body.style.height = "";
    doc.body.style.overflowX = "";
    doc.documentElement.style.overflowY = "hidden";

    // Soft reflow first, like Gmail's auto-fit: a fixed width wider than the pane (the
    // classic 600px newsletter table) becomes "at most the pane". Only what still overflows
    // after that is scaled.
    if (!root.dataset.soft) {
      root.dataset.soft = "1";
      // A long unbroken token (a URL, a hash) in a cell sets that cell's min-content width
      // and drags the whole table wider than the pane. Only such cells may break anywhere;
      // a grid of short figures keeps whole words (and scrolls sideways if it must).
      for (const cell of Array.from(root.querySelectorAll<HTMLElement>("td,th"))) {
        if (!cell.querySelector("table") && LONG_TOKEN.test(cell.textContent ?? "")) cell.style.setProperty("overflow-wrap", "anywhere");
      }
      for (const el of Array.from(root.querySelectorAll<HTMLElement>("table,td,th,div,center,p,img"))) {
        const attrW = Number(el.getAttribute("width") ?? NaN);
        const styleW = Number(/(?:^|;)\s*(?:min-)?width\s*:\s*(\d+)px/i.exec(el.getAttribute("style") ?? "")?.[1] ?? NaN);
        const w = Math.max(Number.isFinite(attrW) ? attrW : 0, Number.isFinite(styleW) ? styleW : 0);
        if (w <= avail) continue;
        if (el.tagName === "TD" || el.tagName === "TH") {
          el.style.setProperty("width", "auto", "important");
        } else if (el.tagName === "TABLE") {
          el.style.setProperty("width", "100%", "important");
        } else {
          el.style.setProperty("width", "auto", "important");
          el.style.setProperty("max-width", "100%", "important");
        }
        el.style.setProperty("min-width", "0", "important");
      }
    }

    for (const table of Array.from(doc.querySelectorAll("table"))) {
      if (table.closest(".mv-scroll") || table.parentElement?.closest("table")) continue;
      if (table.scrollWidth > avail + 1 && isDataTable(table)) {
        const wrap = doc.createElement("div");
        wrap.className = "mv-scroll";
        table.replaceWith(wrap);
        wrap.appendChild(table);
      }
    }

    const natural = Math.max(root.scrollWidth, doc.documentElement.scrollWidth);
    let height: number;
    if (natural > avail + 1) {
      const scale = Math.max(MIN_SCALE, avail / natural);
      root.style.width = `${natural}px`;
      root.classList.add("is-scaled");
      root.style.transform = `scale(${scale})`;
      height = Math.ceil(root.offsetHeight * scale);
      doc.body.style.height = `${height}px`;
      if (natural * scale > avail + 1) doc.body.style.overflowX = "auto";
      frame.dataset.scale = scale.toFixed(3);
    } else {
      height = Math.ceil(root.getBoundingClientRect().height);
      delete frame.dataset.scale;
    }
    frame.style.height = `${Math.max(24, height)}px`;
    frame.dataset.fitted = "1";
  }, []);

  // Re-fit when the letter or the pane changes size: images arriving, a quote opened,
  // the phone rotated, the reading pane resized.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    };
    let ro: ResizeObserver | null = null;
    const timers: number[] = [];
    const onLoad = () => {
      fit();
      ro?.disconnect();
      const root = frame.contentDocument?.getElementById("mv-root");
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(schedule);
        ro.observe(frame);
        if (root) ro.observe(root);
      }
      // Belt and braces for engines that do not report sizes across documents.
      for (const ms of [120, 400, 1200, 3000]) timers.push(window.setTimeout(fit, ms));
      frame.contentDocument?.addEventListener("toggle", schedule, true);
      frame.contentDocument?.addEventListener("load", schedule, true);
    };
    frame.addEventListener("load", onLoad);
    if (frame.contentDocument?.readyState === "complete" && frame.contentDocument.getElementById("mv-root")) onLoad();
    return () => {
      frame.removeEventListener("load", onLoad);
      ro?.disconnect();
      cancelAnimationFrame(raf);
      for (const id of timers) clearTimeout(id);
    };
  }, [fit, prepared.srcDoc]);

  return (
    <iframe
      ref={frameRef}
      className="email-frame"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      srcDoc={prepared.srcDoc}
      style={{ height: `${estimated}px` }}
      title={t("msg.frameTitle")}
    />
  );
}
