/** Safe short text preview generated once at ingestion (section 45). Never derived
 *  from a full R2 read at render time. ~150–300 chars of normalized plain text. */

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\s*(script|style|title|xml)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, " ")
    .replace(/<\s*(?:o|v|w):[a-zA-Z0-9_-]+\b[^>]*>[\s\S]*?<\s*\/\s*(?:o|v|w):[a-zA-Z0-9_-]+\s*>/gi, " ")
    .replace(/<(?:"[^"]*"|'[^']*'|[^>"'])*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&(zwnj|zwj|shy);/gi, "")
    .replace(/&apos;/gi, "'")
    .replace(/&(mdash|ndash);/gi, " - ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return cp >= 32 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : " ";
    })
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return cp >= 32 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : " ";
    })
    .replace(/(?:\u200B|\u200C|\u200D|\u200E|\u200F|\u034F|\uFEFF)+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildPreview(text: string | null, html: string | null, max = 280): string | null {
  let base = text?.trim() ?? "";
  if (!base && html) base = stripHtmlToText(html);
  if (!base) return null;
  base = base.replace(/\s+/g, " ").trim();
  if (base.length <= max) return base;
  // Trim on a word boundary near the limit.
  const slice = base.slice(0, max);
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? slice.slice(0, lastSpace) : slice) + "…";
}
