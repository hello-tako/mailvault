import type { AuthResults, AuthResultStatus, AuthVerdict } from "./types";

export function escapeHtml(input: unknown): string {
  return String(input ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function truncateCharsSafe(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length === 0) return "";
  if (value.length <= maxChars) return value;
  let end = maxChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, Math.max(0, end));
}

export function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i] ?? "";
    }
  }
  return out;
}

/**
 * Strict HTML sanitizer for Sovereign Worker V4: strips active tags, SVG/MathML,
 * inline event handlers, dangerous CSS expressions/urls, javascript:/vbscript:/data:text/html URIs,
 * and blocks remote tracking images by default unless explicitly allowed.
 */
export function sanitizeEmailHtmlStrict(
  html: string,
  opts?: { allowRemoteImages?: boolean },
): { html: string; remoteImagesBlocked: number } {
  if (!html) return { html: "", remoteImagesBlocked: 0 };
  const allowRemote = Boolean(opts?.allowRemoteImages);
  let remoteImagesBlocked = 0;

  let clean = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|iframe|object|embed|applet|base|link|form|svg|math|template|foreignobject|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi,
      "",
    )
    .replace(
      /<(script|style|iframe|object|embed|applet|base|link|meta|svg|math|template|foreignobject|input|button|textarea|select)\b[^>]*\/?>/gi,
      "",
    )
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(
      /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (_m, d: string | undefined, s: string | undefined) => {
        const val = d ?? s ?? "";
        if (/url\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding/i.test(val)) {
          return "";
        }
        return ` style="${escapeHtml(val)}"`;
      },
    )
    .replace(
      /\b(href|src|action|formaction|xlink:href|poster|background)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[\s\S]*?\2/gi,
      '$1=$2#$2',
    )
    .replace(
      /\b(href|src|action|formaction|xlink:href|poster|background)\s*=\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]+/gi,
      '$1="#"',
    );

  if (!allowRemote) {
    clean = clean.replace(
      /\b(src|srcset|poster|background)\s*=\s*(["'])\s*(https?:\/\/[^"']+|\/\/[^"']+)\2/gi,
      (_m, attr: string, q: string, url: string) => {
        remoteImagesBlocked += 1;
        return `data-blocked-${attr.toLowerCase()}=${q}${url}${q}`;
      },
    );
  }

  return { html: clean, remoteImagesBlocked };
}

export function sanitizeEmailHtmlBasic(html: string): string {
  return sanitizeEmailHtmlStrict(html, { allowRemoteImages: false }).html;
}

function normalizeAuthToken(raw: string | undefined): AuthResultStatus {
  const token = (raw ?? "").trim().toLowerCase();
  switch (token) {
    case "pass":
    case "bestguesspass":
      return "pass";
    case "fail":
    case "hardfail":
    case "policy":
      return "fail";
    case "softfail":
      return "softfail";
    case "neutral":
      return "neutral";
    case "temperror":
      return "temperror";
    case "permerror":
      return "permerror";
    case "none":
    default:
      return "none";
  }
}

const TRUSTED_AUTH_REPORTERS = [
  "mx.cloudflare.net",
  "cloudflare.net",
  "cloudflare",
];

export function isTrustedAuthReporter(headerValue: string): boolean {
  const semi = headerValue.indexOf(";");
  if (semi <= 0) return false;
  const authservId = headerValue.slice(0, semi).trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (!authservId) return false;
  return TRUSTED_AUTH_REPORTERS.some(
    (trusted) => authservId === trusted || authservId.endsWith(`.${trusted}`),
  );
}

export function parseAuthenticationResults(
  headers: ReadonlyArray<{ key: string; value: string }>,
): AuthResults {
  const rawValues = headers
    .filter((h) => h.key.toLowerCase() === "authentication-results")
    .map((h) => stripControlChars(h.value).replace(/\s+/g, " ").trim())
    .filter((v) => Boolean(v) && isTrustedAuthReporter(v));

  if (rawValues.length === 0) {
    return { spf: "none", dkim: "none", dmarc: "none", raw: null };
  }

  let spf: AuthResultStatus = "none";
  let dkim: AuthResultStatus = "none";
  let dmarc: AuthResultStatus = "none";

  let foundSpf = false;
  let foundDkim = false;
  let foundDmarc = false;

  const TOKEN_VALUES = "pass|fail|softfail|neutral|none|temperror|permerror|hardfail|policy|bestguesspass";
  const spfRe = new RegExp(`\\bspf\\s*=\\s*(${TOKEN_VALUES})\\b`, "i");
  const dmarcRe = new RegExp(`\\bdmarc\\s*=\\s*(${TOKEN_VALUES})\\b`, "i");
  const dkimRe = new RegExp(`\\bdkim\\s*=\\s*(${TOKEN_VALUES})\\b`, "gi");

  for (const val of rawValues) {
    if (!foundSpf) {
      const m = spfRe.exec(val);
      if (m?.[1]) {
        spf = normalizeAuthToken(m[1]);
        foundSpf = true;
      }
    }
    if (!foundDmarc) {
      const m = dmarcRe.exec(val);
      if (m?.[1]) {
        dmarc = normalizeAuthToken(m[1]);
        foundDmarc = true;
      }
    }
    if (!foundDkim) {
      const matches = [...val.matchAll(dkimRe)].map((m) => normalizeAuthToken(m[1]));
      if (matches.length > 0) {
        dkim = matches.includes("pass") ? "pass" : (matches[0] ?? "none");
        foundDkim = true;
      }
    }
  }

  return {
    spf,
    dkim,
    dmarc,
    raw: truncateCharsSafe(rawValues.join(" ; "), 2000),
  };
}

export function extractAuthVerdict(
  headers: ReadonlyArray<{ key: string; value: string }>,
): AuthVerdict {
  const parsed = parseAuthenticationResults(headers);
  if (!parsed.raw) return "UNVERIFIED";
  if (parsed.dmarc === "fail") return "FAIL";
  if (parsed.dmarc === "pass") return "PASS";
  if (parsed.spf === "pass" && parsed.dkim === "pass") return "PASS";
  return "UNVERIFIED";
}
