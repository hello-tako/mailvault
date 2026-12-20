import type { Rule, RuleExtractMode } from "@mailvault/shared";
import { badRequest } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso } from "../lib/util";
import { extractOtp } from "./otp";
import { extractLinks } from "./links";

export interface ProgrammableExtractInput {
  subject: string | null;
  text: string;
  from: string | null;
  receivedAt?: string;
}

export interface MessageExtractionRecord {
  id: string;
  messageId: string;
  ruleId: string | null;
  mode: RuleExtractMode;
  payload: Record<string, unknown>;
  webhookUrl: string | null;
  webhookStatus: number | null;
  createdAt: string;
}

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((p) => Number.isNaN(p) || p > 255)) return true;
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedHostname(hostnameRaw: string): boolean {
  const host = hostnameRaw.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  // Block integer/hex/octal IP shorthand (e.g. http://2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  // Block IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), and IPv4-mapped (::ffff:)
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * SSRF guard for user-configured Programmable Mail webhook URLs.
 * Only public HTTPS endpoints without embedded credentials are permitted.
 */
export function assertSafeWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw badRequest("Webhook URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw badRequest("Webhook URL must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw badRequest("Webhook URL must not include embedded credentials");
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw badRequest("Webhook URL points to a private, loopback, or metadata address");
  }
  return parsed;
}

function extractInvoiceFields(input: ProgrammableExtractInput): Record<string, unknown> {
  const combined = `${input.subject ?? ""}\n${input.text}`;
  const invoiceNoMatch =
    combined.match(/(?:invoice|inv|bill|receipt|hóa đơn|mã đơn)[\s#:.-]*([A-Z0-9][A-Z0-9-]{2,24})/i) ??
    combined.match(/#([A-Z0-9-]{4,20})/);
  const amountMatch =
    combined.match(/(?:\$|USD\s?)([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?|[0-9]+(?:\.[0-9]{2})?)/i) ??
    combined.match(/([0-9]{1,3}(?:[.,][0-9]{3})+)\s*(VND|₫|EUR|€|GBP|£|USD)/i) ??
    combined.match(/(?:total|amount|due|tổng cộng|số tiền)[\s:]*([0-9,.]+)\s*(USD|VND|EUR|GBP|₫|\$|€)?/i);

  let currency: string | null = null;
  let amount: string | null = null;
  if (amountMatch) {
    if (amountMatch[0].includes("$") || /USD/i.test(amountMatch[0])) currency = "USD";
    else if (/VND|₫/i.test(amountMatch[0])) currency = "VND";
    else if (/EUR|€/i.test(amountMatch[0])) currency = "EUR";
    else if (/GBP|£/i.test(amountMatch[0])) currency = "GBP";
    amount = amountMatch[1] ?? null;
  }

  const dueMatch = combined.match(
    /(?:due(?:\s+date)?|hạn thanh toán|pay by)[\s:]*([A-Za-z0-9,./ -]{4,28})/i,
  );
  const vendorFrom = (input.from ?? "").replace(/<[^>]+>/g, "").replace(/"/g, "").trim();

  return {
    type: "invoice_json",
    vendor: vendorFrom || null,
    invoiceNumber: invoiceNoMatch?.[1] ?? null,
    amount,
    currency,
    dueDate: dueMatch?.[1]?.trim() ?? null,
    subject: input.subject ?? "",
    receivedAt: input.receivedAt ?? nowIso(),
  };
}

/**
 * Deterministic structured JSON extraction (System-1, zero LLM latency/cost).
 */
export function extractStructuredEmailData(
  mode: RuleExtractMode,
  input: ProgrammableExtractInput,
): Record<string, unknown> {
  const subject = input.subject ?? "";
  const text = input.text ?? "";

  if (mode === "otp_and_links") {
    const codes = extractOtp(`${subject}\n${text}`);
    const links = extractLinks(text, null);
    return {
      type: "otp_and_links",
      from: input.from,
      subject,
      codes: codes.map((c) => ({ code: c.value, kind: c.kind })),
      verificationLinks: links.slice(0, 5).map((l) => ({ url: l.url, label: l.label })),
      receivedAt: input.receivedAt ?? nowIso(),
    };
  }

  if (mode === "invoice_json") {
    return extractInvoiceFields(input);
  }

  // summary_json
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const actionItems = lines
    .filter((l) => /\b(please|action required|verify|confirm|approve|reply|due|deadline|xác nhận|vui lòng)\b/i.test(l))
    .slice(0, 3);
  const urgent = /\b(urgent|asap|immediately|expired|overdue|khẩn|ngay lập tức)\b/i.test(`${subject} ${text}`);

  return {
    type: "summary_json",
    from: input.from,
    subject,
    urgency: urgent ? "HIGH" : "NORMAL",
    actionItems,
    preview: lines.slice(0, 3).join(" ").slice(0, 280),
    receivedAt: input.receivedAt ?? nowIso(),
  };
}

/**
 * Compute Stripe-style HMAC-SHA256 webhook signature header: `t=<unix_sec>,v1=<hex>`.
 */
export async function signWebhookPayload(
  secret: string,
  timestampSec: number,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestampSec}.${body}`),
  );
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestampSec},v1=${hex}`;
}

export async function listMessageExtractions(
  db: D1Database,
  limit = 30,
): Promise<MessageExtractionRecord[]> {
  const res = await db
    .prepare(
      `SELECT id, message_id, rule_id, mode, payload_json, webhook_url, webhook_status, created_at
         FROM message_extractions
        ORDER BY created_at DESC
        LIMIT ?1`,
    )
    .bind(Math.min(Math.max(1, limit), 100))
    .all<{
      id: string;
      message_id: string;
      rule_id: string | null;
      mode: RuleExtractMode;
      payload_json: string;
      webhook_url: string | null;
      webhook_status: number | null;
      created_at: string;
    }>();

  return (res.results ?? []).map((r) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(r.payload_json) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    return {
      id: r.id,
      messageId: r.message_id,
      ruleId: r.rule_id,
      mode: r.mode,
      payload,
      webhookUrl: r.webhook_url,
      webhookStatus: r.webhook_status,
      createdAt: r.created_at,
    };
  });
}

/**
 * Execute matched Programmable Mail rules (structured extraction + optional signed HMAC webhook).
 * Never throws so ingest stays durable even if an external webhook endpoint is slow or offline.
 */
export async function dispatchProgrammableRules(
  db: D1Database,
  messageId: string,
  matchedRules: Rule[],
  input: ProgrammableExtractInput,
  webhookSecret: string,
): Promise<void> {
  const programmable = matchedRules.filter((r) => r.action.extractMode || r.action.webhookUrl);
  if (programmable.length === 0) return;

  for (const rule of programmable) {
    const mode: RuleExtractMode = rule.action.extractMode ?? "summary_json";
    const payload = extractStructuredEmailData(mode, input);
    let webhookUrl: string | null = null;
    let webhookStatus: number | null = null;

    if (rule.action.webhookUrl) {
      if (!webhookSecret.trim()) {
        webhookStatus = 0;
        log.warn("programmable_webhook_disabled", {
          messageId,
          ruleId: rule.id,
          reason: "ENCRYPTION_MASTER_KEY is not configured",
        });
      } else {
        try {
          const safeUrl = assertSafeWebhookUrl(rule.action.webhookUrl);
          webhookUrl = safeUrl.toString();
          const body = JSON.stringify({
            event: "mail.extracted",
            messageId,
            ruleId: rule.id,
            mode,
            data: payload,
          });
          const ts = Math.floor(Date.now() / 1000);
          const signature = await signWebhookPayload(webhookSecret, ts, body);
          const res = await fetch(webhookUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-mailvault-signature": signature,
              "x-mailvault-event": "mail.extracted",
            },
            body,
            signal: AbortSignal.timeout(5000),
          });
          webhookStatus = res.status;
        } catch (err) {
          webhookStatus = 0;
          log.warn("programmable_webhook_failed", {
            messageId,
            ruleId: rule.id,
            error: err instanceof Error ? err.message : "webhook_error",
          });
        }
      }
    }

    try {
      await db
        .prepare(
          `INSERT INTO message_extractions
            (id, message_id, rule_id, mode, payload_json, webhook_url, webhook_status, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        )
        .bind(
          newId(),
          messageId,
          rule.id,
          mode,
          JSON.stringify(payload),
          webhookUrl,
          webhookStatus,
          nowIso(),
        )
        .run();
    } catch (err) {
      log.warn("programmable_extraction_store_failed", {
        messageId,
        ruleId: rule.id,
        error: err instanceof Error ? err.message : "db_error",
      });
    }
  }
}
