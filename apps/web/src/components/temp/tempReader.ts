/**
 * Tempmail card reader (moved from the retired temp site): full MIME parse + sanitising in
 * the browser, loaded lazily only when a message is opened so the landing stays small. For a
 * sealed inbox the raw bytes arrive here already decrypted with the browser-held key.
 * HTML is sanitised with DOMPurify and rendered in <iframe sandbox srcdoc> with no
 * allow-scripts / allow-same-origin, under a CSP that blocks remote images by default.
 */
import PostalMime from "postal-mime";
import DOMPurify from "dompurify";

export interface Parsed {
  srcdoc: string;
  blockedImages: number;
  attachments: { name: string; size: number; mime: string; blocked: boolean; url: string | null }[];
  otp: string | null;
  links: { host: string; url: string }[];
}

const EXEC = /\.(exe|scr|js|vbs|bat|cmd|iso|msi|apk|jar|ps1|com|hta|lnk|dmg|pkg)$/i;
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function bytesToDataUrl(mime: string, content: ArrayBuffer | Uint8Array | string): string {
  if (typeof content === "string") return `data:${mime};base64,${btoa(unescape(encodeURIComponent(content)))}`;
  const b = content instanceof Uint8Array ? content : new Uint8Array(content);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
}

export async function parseMessage(raw: Uint8Array, showImages: boolean): Promise<Parsed> {
  const email = await PostalMime.parse(raw);
  const cid = new Map<string, string>();
  const attachments: Parsed["attachments"] = [];
  for (const a of email.attachments ?? []) {
    const name = a.filename || "attachment";
    const size = typeof a.content === "string" ? a.content.length : (a.content as ArrayBuffer).byteLength;
    const mime = a.mimeType || "application/octet-stream";
    if (a.contentId && /^image\//.test(mime) && a.disposition !== "attachment") {
      cid.set(a.contentId.replace(/^<|>$/g, ""), bytesToDataUrl(mime, a.content as ArrayBuffer));
      continue;
    }
    const blocked = EXEC.test(name);
    const url = blocked ? null : URL.createObjectURL(new Blob([a.content as BlobPart], { type: "application/octet-stream" }));
    attachments.push({ name, size, mime, blocked, url });
  }

  let blockedImages = 0;
  let body: string;
  if (email.html) {
    DOMPurify.removeAllHooks();
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      const el = node as Element;
      if ((el.tagName === "A" || el.tagName === "AREA") && el.getAttribute("href")) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }
      if (el.tagName === "IMG") {
        const src = el.getAttribute("src") || "";
        if (src.startsWith("cid:")) {
          el.setAttribute("src", cid.get(src.slice(4)) ?? PIXEL);
        } else if (/^https?:/i.test(src)) {
          if (!showImages) {
            el.setAttribute("src", PIXEL);
            el.setAttribute("alt", `[${el.getAttribute("alt") || "image"}]`);
            blockedImages++;
          }
        } else if (!src.startsWith("data:image/")) el.removeAttribute("src");
        el.removeAttribute("srcset");
      }
      // drop CSS background images pointing at remote hosts (tracking)
      const style = el.getAttribute("style");
      if (style && /url\(/i.test(style) && !showImages) el.setAttribute("style", style.replace(/url\([^)]*\)/gi, "none"));
    });
    body = DOMPurify.sanitize(email.html, {
      FORBID_TAGS: ["form", "input", "button", "textarea", "select", "object", "embed", "iframe", "frame", "link", "meta", "base"],
      FORBID_ATTR: ["srcset", "action", "formaction", "ping"],
      ALLOW_DATA_ATTR: false,
    });
    DOMPurify.removeAllHooks();
  } else {
    const text = (email.text || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
    body = `<pre style="white-space:pre-wrap;font:inherit">${text.replace(/https?:\/\/[^\s<>"']+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)}</pre>`;
  }

  const csp = `default-src 'none'; img-src data:${showImages ? " https:" : ""}; style-src 'unsafe-inline'; font-src data:`;
  const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>body{font:14px/1.6 -apple-system,system-ui,'Segoe UI',sans-serif;color:#141414;margin:16px;word-break:break-word}img{max-width:100%;height:auto}table{max-width:100%}</style></head><body>${body}</body></html>`;

  const plain = email.text || (email.html ? email.html.replace(/<[^>]+>/g, " ") : "");
  const links: Parsed["links"] = [];
  for (const m of plain.matchAll(/https?:\/\/[^\s"'<>()]+/g)) {
    if (links.length >= 3) break;
    try {
      const u = new URL(m[0]);
      if (!/\.(png|jpe?g|gif|svg|webp|css)$/i.test(u.pathname)) links.push({ host: u.hostname, url: m[0] });
    } catch {
      /* skip */
    }
  }
  return { srcdoc, blockedImages, attachments, otp: fallbackOtp(`${email.subject || ""}\n${plain.slice(0, 16_000)}`), links };
}

/** Last-resort code when the server summary had none: a lone 4–8 digit group near a code word. */
export function fallbackOtp(text: string): string | null {
  const m = /(?:code|mã|otp|pin|コード|認証|verification)[^0-9]{0,40}(\d{4,8})\b/i.exec(text.replace(/\s+/g, " "));
  return m ? m[1]! : null;
}
