import { useMemo } from "react";
import { t } from "../lib/i18n";
import { useTheme } from "../lib/theme";

/**
 * Renders sanitized email HTML inside a sandboxed `srcDoc` iframe.
 *
 * Why `srcDoc` instead of `blob:` URLs:
 * iOS Safari / WKWebView blocks parent-origin `blob:` URLs inside opaque-origin sandboxed
 * iframes (`sandbox` without `allow-same-origin`), painting a blank white box. `srcDoc`
 * keeps the exact same opaque-origin isolation (`allow-popups allow-popups-to-escape-sandbox`,
 * zero scripts, zero same-origin DOM/cookie access) while rendering reliably on iOS Safari,
 * iOS PWA, Android Chrome, and every desktop browser with zero async flicker.
 *
 * Why no `html { filter: invert(1) }` hack in dark mode:
 * On iOS WebKit, root-level CSS `filter: invert(1)` on a composited scrolling iframe triggers
 * blank GPU tiles and breaks dark-logo / inline-color emails. Rendering on soft neutral paper
 * (`#f8fafc` in graphite mode, `#ffffff` in paper mode) keeps every email crisp and readable.
 */
export function MessageHtml({
  html,
  fontSize = 14,
  allowRemoteImages = false,
}: {
  html: string;
  fontSize?: number;
  allowRemoteImages?: boolean;
}) {
  const { choice } = useTheme();
  const dark =
    choice === "graphite" ||
    (choice === "system" &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      !window.matchMedia("(prefers-color-scheme: light)").matches);

  const doc = useMemo(() => {
    const csp = [
      "default-src 'none'",
      `img-src ${allowRemoteImages ? "data: blob: https:" : "data: blob:"}`,
      "style-src 'unsafe-inline'",
      "font-src data:",
    ].join("; ");
    const paperBg = dark ? "#f4f6f9" : "#ffffff";
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:light;max-width:100%;overflow-x:hidden;-webkit-text-size-adjust:100%}
body{margin:0;padding:14px;max-width:100%;overflow-x:hidden;font:${fontSize}px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;color:#111827;background:${paperBg};overflow-wrap:break-word;word-wrap:break-word}
img,table,pre,video,figure,div,section,center,header,footer,article,main{max-width:100%!important}
img{height:auto!important}
table{border-collapse:collapse;max-width:100%!important;min-width:0!important}
/* Legacy mail layout uses width="600" attributes and inline min-width/width styles that push
   commercial newsletters off a 360px-390px phone viewport unless reset to fluid width. */
table[width],td[width],th[width]{width:auto!important;min-width:0!important}
td,th{min-width:0!important;max-width:100%!important;overflow-wrap:anywhere;word-break:break-word}
pre,code{white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%}
blockquote{margin:8px 0;padding-left:10px;border-left:3px solid #cbd5e1;color:#475569}
a{color:#0a58ca;overflow-wrap:anywhere}
@media (max-width:520px){
  body{padding:12px}
  table[style*="width"],td[style*="width"],th[style*="width"],div[style*="width"]{width:auto!important;min-width:0!important;max-width:100%!important}
}
</style>
</head><body>${html}</body></html>`;
  }, [html, dark, fontSize, allowRemoteImages]);

  // sandbox="allow-popups allow-popups-to-escape-sandbox" keeps scripts, same-origin, and forms
  // completely disabled while letting sanitized <a target="_blank"> links open in a new tab.
  return (
    <iframe
      className="email-frame"
      title={t("msg.frameTitle")}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      srcDoc={doc}
      referrerPolicy="no-referrer"
    />
  );
}
