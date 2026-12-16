/**
 * The tiny markdown a compose box needs (B2): paragraphs, line breaks, quotes, lists,
 * inline code, emphasis, strong, and https links. Nothing else — no headings, no tables,
 * no images, no raw HTML. The output goes straight through the same sanitizer every other
 * outbound HTML body passes, so even a bug here cannot smuggle a tag the reader would
 * render.
 *
 * Deliberately line-based: mail is written line by line, and a paragraph that keeps the
 * writer's line breaks reads closer to what they typed than one reflowed by a paragraph
 * re-flow algorithm that guesses.
 */

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Emphasis, links and the composer's inline-image syntax inside one line. Escaped first,
 * so a tag typed as text stays text; only cid: images render, never a hotlinked https one. */
function inlineMarkdown(raw: string): string {
  const tokens: string[] = [];
  const hold = (rendered: string): string => {
    const idx = tokens.length;
    tokens.push(rendered);
    return `\u0000MD${idx}\u0000`;
  };
  const step1 = escapeHtml(raw)
    .replace(/`([^`]+)`/g, (_m, code: string) => hold(`<code>${code}</code>`))
    .replace(
      /!\[([^\]\n]*)\]\((cid:[A-Za-z0-9][A-Za-z0-9._-]{0,60})\)/g,
      (_m, alt: string, cid: string) => hold(`<img src="${cid}" alt="${alt}">`),
    )
    .replace(
      /\[([^\]\n]+)\]\((https:\/\/[^)\s]+)\)/g,
      (_m, label: string, url: string) => hold(`<a href="${url}">${inlineMarkdown(label)}</a>`),
    );
  const step2 = step1
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // eslint-disable-next-line no-control-regex
  return step2.replace(/\u0000MD(\d+)\u0000/g, (_m, i: string) => tokens[Number(i)] ?? "");
}

export function markdownToHtml(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let quote: string[] = [];
  let list: string[] = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inlineMarkdown).join("<br>")}</p>`);
    para = [];
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote><p>${quote.map(inlineMarkdown).join("<br>")}</p></blockquote>`);
    quote = [];
  };
  const flushList = () => {
    if (list.length) out.push(`<ul>${list.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ul>`);
    list = [];
  };

  for (const raw of lines) {
    if (/^\s*$/.test(raw)) {
      flushPara();
      flushQuote();
      flushList();
      continue;
    }
    const quoted = raw.match(/^>\s?(.*)$/);
    if (quoted) {
      flushPara();
      flushList();
      quote.push(quoted[1] ?? "");
      continue;
    }
    const item = raw.match(/^[-*]\s+(.*)$/);
    if (item) {
      flushPara();
      flushQuote();
      list.push(item[1] ?? "");
      continue;
    }
    flushQuote();
    flushList();
    para.push(raw);
  }
  flushPara();
  flushQuote();
  flushList();
  return out.join("\n");
}
