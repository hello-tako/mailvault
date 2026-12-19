import { useMemo } from "react";
import { t } from "../lib/i18n";

/**
 * Estimate a sensible initial height for a sandboxed email iframe so short 1-line alerts do
 * not sit inside a 560px blank white void while long newsletters still open generously.
 * Because `sandbox` intentionally omits `allow-scripts` and `allow-same-origin`, the parent
 * cannot measure `contentDocument.scrollHeight` directly; this deterministic heuristic keeps
 * zero scripts and zero same-origin privilege intact.
 */
function estimateFrameHeight(html: string, fontSize: number, allowRemoteImages: boolean): number {
  const blocks = (html.match(/<(p|div|tr|li|h[1-6]|br|hr|blockquote|pre)\b/gi) ?? []).length;
  // Broken or blocked images are hidden by the iframe CSS. Count only images with a
  // non-empty `src` so they do not reserve a 140px gap in short messages.
  const images = [...html.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
    .map(([, doubleQuoted, singleQuoted, unquoted]) =>
      (doubleQuoted ?? singleQuoted ?? unquoted ?? "").trim().toLowerCase(),
    )
    .filter((src) => src.startsWith("data:") || src.startsWith("blob:") || (allowRemoteImages && src.startsWith("https:")))
    .length;
  const tables = (html.match(/<table\b/gi) ?? []).length;
  const plainText = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const textLines = Math.ceil(plainText.length / 72);
  const lineH = Math.round(fontSize * 1.65);
  const estimated =
    96 +
    Math.max(textLines, Math.round(blocks * 0.85)) * lineH +
    images * 140 +
    tables * 48;
  return Math.min(720, estimated);
}

/**
 * Renders sanitized HTML inside a strict, script-less, origin-less sandboxed iframe.
 *
 * Security & iOS WebKit Compatibility guarantees:
 *   1. `sandbox="allow-popups allow-popups-to-escape-sandbox"` (NO `allow-scripts`, NO `allow-same-origin`).
 *   2. Uses `srcDoc` instead of `blob:` URL (iOS Safari WebKit aggressively drops or blanks
 *      nested `blob:` iframes inside sandboxed documents).
 *   3. No `filter: invert()` on `html` (breaks WebKit GPU rasterization on tall tables);
 *      when `darkCanvas` is enabled, paints an accessible dark email canvas via native colors.
 *   4. Forces responsive table/image/media containment (`max-width: 100%`) so 600px HTML
 *      newsletters never overflow a 360px phone viewport horizontally.
 */
export function MessageHtml({
  html,
  allowRemoteImages = false,
  fontSize = 15,
  darkCanvas = false,
}: {
  html: string;
  allowRemoteImages?: boolean;
  fontSize?: number;
  darkCanvas?: boolean;
}) {
  const srcDoc = useMemo(() => {
    const imgSrc = allowRemoteImages ? "data: blob: https:;" : "data: blob:;";
    const csp = `default-src 'none'; img-src ${imgSrc} style-src 'unsafe-inline'; font-src data:;`;
    const canvasCss = darkCanvas
      ? `html,body{background:#14171c !important;color:#e6ebf2 !important;}
a{color:#6cb6ff !important;}
table,td,th,div,p,span{border-color:#2c333f !important;}
blockquote{border-left-color:#3a4354 !important;color:#b4bfd0 !important;}
pre,code{background:#1d222a !important;color:#e6ebf2 !important;}`
      : `html,body{background:#ffffff;color:#1b1f24;}
a{color:#0b66c3;}`;

    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
*,*::before,*::after{box-sizing:border-box;}
html{margin:0;padding:0;overflow-x:hidden;}
body{margin:0;padding:16px 18px;font:400 ${fontSize}px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif;overflow-wrap:anywhere;word-break:break-word;overflow-x:hidden;-webkit-text-size-adjust:100%;}
${canvasCss}
img{max-width:100%!important;height:auto!important;}
img:not([src]),img[src=""]{display:none!important;}
table{max-width:100%!important;border-collapse:collapse;}
table[width],td[width],th[width],div[style*="width"]{max-width:100%!important;}
td,th{overflow-wrap:anywhere;word-break:break-word;}
pre,code{white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}
blockquote{margin:10px 0;padding-left:12px;border-left:3px solid #d0d7de;color:#57606a;}
@media (max-width: 520px){
  body{padding:12px;}
  table,table[width]{width:100%!important;max-width:100%!important;table-layout:fixed!important;}
  tbody,tr,td,th{width:auto!important;min-width:0!important;max-width:100%!important;}
}
</style>
</head>
<body>${html}</body>
</html>`;
  }, [allowRemoteImages, darkCanvas, fontSize, html]);

  const estimatedHeight = useMemo(() => estimateFrameHeight(html, fontSize, allowRemoteImages), [allowRemoteImages, fontSize, html]);

  return (
    <iframe
      className={`email-frame${darkCanvas ? " is-dark" : ""}`}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      style={{ height: `${estimatedHeight}px` }}
      title={t("msg.frameTitle")}
    />
  );
}
