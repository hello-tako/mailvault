/**
 * Unified transactional email template builder shared by SaaS auth flows and
 * operational alerts. Produces consistent HTML + plain-text parity using the
 * Sovereign Depth v4 visual palette and table-based layout compatible with
 * Gmail, Apple Mail, and Outlook.
 */
export interface TransactionalTemplateInput {
  /** Subtle badge shown beside the brand wordmark (e.g. "BYOC Sovereign Cloud" or "Ops Alert"). */
  badge?: string;
  /** Optional tone accent for operational notices. */
  tone?: "brand" | "warning" | "danger";
  /** Hidden inbox preview snippet shown beside the subject line. */
  preheader?: string;
  heading: string;
  greeting?: string;
  bodyLines: string[];
  metaRows?: Array<{ label: string; value: string }>;
  cta?: { label: string; url: string };
  ctaFallbackHint?: string;
  footnote: string;
}

const TONE_ACCENT = {
  brand: { headerBadge: "#35d6a4", buttonBg: "#087455", border: "#0f766e" },
  warning: { headerBadge: "#fbbf24", buttonBg: "#b45309", border: "#d97706" },
  danger: { headerBadge: "#f87171", buttonBg: "#b91c1c", border: "#dc2626" },
} as const;

export function escapeEmailHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      return parsed.toString();
    }
  } catch {
    /* reject non-URLs */
  }
  return "#";
}

export function renderTransactionalEmail(input: TransactionalTemplateInput): string {
  const accent = TONE_ACCENT[input.tone ?? "brand"];
  const badge = escapeEmailHtml(input.badge ?? "BYOC Sovereign Cloud");
  const preheader = input.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeEmailHtml(input.preheader)}</div>`
    : "";
  const greetingHtml = input.greeting
    ? `<p style="margin:0 0 14px;color:#0f172a;font-size:15px;font-weight:600;line-height:1.5;">${escapeEmailHtml(input.greeting)}</p>`
    : "";
  const paragraphs = input.bodyLines
    .map(
      (line) =>
        `<p style="margin:0 0 14px;color:#334155;font-size:15px;line-height:1.6;">${escapeEmailHtml(line)}</p>`,
    )
    .join("");
  const metaHtml =
    input.metaRows && input.metaRows.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;background:#f8fafc;border:1px solid #e2e8f0;border-left:3px solid ${accent.border};border-radius:8px;">
          ${input.metaRows
            .map(
              (row) =>
                `<tr>
                  <td style="padding:8px 14px;color:#475569;font-size:13px;font-weight:600;width:36%;vertical-align:top;border-bottom:1px solid #e2e8f0;">${escapeEmailHtml(row.label)}</td>
                  <td style="padding:8px 14px;color:#0f172a;font-size:13px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-word;border-bottom:1px solid #e2e8f0;">${escapeEmailHtml(row.value)}</td>
                </tr>`,
            )
            .join("")}
        </table>`
      : "";
  let ctaHtml = "";
  if (input.cta) {
    const href = escapeEmailHtml(safeHref(input.cta.url));
    const hint = escapeEmailHtml(input.ctaFallbackHint ?? "Hoặc dán liên kết sau vào trình duyệt:");
    ctaHtml = `<p style="margin:22px 0;">
        <a href="${href}" style="display:inline-block;padding:12px 22px;background:${accent.buttonBg};color:#ffffff;text-decoration:none;border-radius:9px;font-weight:700;font-size:15px;">${escapeEmailHtml(input.cta.label)}</a>
      </p>
      <p style="margin:0 0 10px;color:#64748b;font-size:12px;word-break:break-all;">${hint} ${href}</p>`;
  }

  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:24px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  ${preheader}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #cbd5e1;border-radius:14px;overflow:hidden;">
    <tr>
      <td style="padding:20px 28px;background:#0b0d12;color:#e9edf5;border-bottom:2px solid ${accent.headerBadge};">
        <strong style="font-size:18px;letter-spacing:-0.02em;color:${accent.headerBadge};">MailVault</strong>
        <span style="font-size:12px;color:#94a3b8;margin-left:10px;">${badge}</span>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;">
        <h1 style="margin:0 0 14px;font-size:20px;line-height:1.3;color:#0f172a;">${escapeEmailHtml(input.heading)}</h1>
        ${greetingHtml}
        ${paragraphs}
        ${metaHtml}
        ${ctaHtml}
        <p style="margin:18px 0 0;padding-top:14px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.5;">${escapeEmailHtml(input.footnote)}</p>
      </td>
    </tr>
  </table>
</body></html>`;
}

export function renderTransactionalText(input: TransactionalTemplateInput): string {
  const lines: string[] = [];
  if (input.greeting) {
    lines.push(input.greeting, "");
  } else {
    lines.push(input.heading, "");
  }
  lines.push(...input.bodyLines);
  if (input.metaRows && input.metaRows.length > 0) {
    lines.push("");
    for (const row of input.metaRows) {
      lines.push(`${row.label}: ${row.value}`);
    }
  }
  if (input.cta) {
    lines.push("", `${input.cta.label}: ${input.cta.url}`);
  }
  lines.push("", "---", input.footnote);
  return lines.join("\n");
}
