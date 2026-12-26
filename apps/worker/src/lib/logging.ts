/**
 * Structured operational logging (section 34). Emits JSON lines with safe fields only.
 * Never log: API tokens, Access JWTs, raw email bodies, OTPs, password-reset links,
 * attachment contents. Field names below are allow-listed by construction — callers
 * pass primitives, not whole objects.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

const REDACTED_KEYS = new Set([
  "token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "session_token",
  "sessiontoken",
  "session_id",
  "sessionid",
  "authorization",
  "jwt",
  "cookie",
  "set-cookie",
  "cf_authorization",
  "apikey",
  "api_key",
  "apitoken",
  "api_token",
  "x-api-key",
  "cloudflare_api_token",
  "secret",
  "client_secret",
  "webhook_secret",
  "x-webhook-secret",
  "x-mailvault-signature",
  "x-mailvault-stepup",
  "x-portal-view",
  "private_key",
  "privatekey",
  "master_key",
  "encryption_master_key",
  "owneraccesskey",
  "owner_access_key",
  "passphrase",
  "password",
  "password_hash",
  "passwordhash",
  "password_salt",
  "newpassword",
  "currentpassword",
  "fptapikey",
  "typesafeapikey",
  "reseturl",
  "reset_url",
  "verifyurl",
  "verify_url",
  "mailboxurl",
  "raw",
  "body",
  "html",
  "text",
  "otp",
  "otp_code",
  "otpcode",
  "verification_code",
  "verificationcode",
  "auth_code",
  "authcode",
]);

const EMAIL_KEYS = new Set([
  "actor",
  "email",
  "address",
  "assignee",
  "from",
  "to",
  "recipient",
  "sender",
  "owneremail",
  "owner_email",
  "replyto",
  "reply_to",
  "inviteremail",
  "useremail",
  "authoremail",
]);

const IP_KEYS = new Set([
  "ip",
  "ip_hint",
  "iphint",
  "cf-connecting-ip",
  "clientip",
  "remoteip",
  "x-forwarded-for",
]);

const ERROR_KEYS = new Set(["error", "err", "reason", "message"]);

const MAX_LOG_DEPTH = 8;

function sanitize(value: unknown, seen: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (value instanceof Error) return { name: value.name, message: safeErrorMessage(value) };
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (seen.has(value)) return "[circular]";
  if (depth > MAX_LOG_DEPTH) return "[max-depth]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitize(item, seen, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (REDACTED_KEYS.has(lower)) {
        out[k] = "[redacted]";
      } else if (IP_KEYS.has(lower)) {
        out[k] = v === null || v === undefined ? v : "[redacted-ip]";
      } else if (EMAIL_KEYS.has(lower)) {
        if (typeof v === "string") {
          out[k] = v.includes("@") ? redactEmailForLog(v) : v;
        } else if (Array.isArray(v)) {
          if (seen.has(v)) out[k] = "[circular]";
          else if (depth + 1 > MAX_LOG_DEPTH) out[k] = "[max-depth]";
          else {
            seen.add(v);
            try {
              out[k] = v.map((item) =>
                typeof item === "string"
                  ? item.includes("@")
                    ? redactEmailForLog(item)
                    : item
                  : sanitize(item, seen, depth + 2),
              );
            } finally {
              seen.delete(v);
            }
          }
        } else {
          out[k] = sanitize(v, seen, depth + 1);
        }
      } else if (ERROR_KEYS.has(lower) && typeof v === "string") {
        out[k] = safeErrorMessage(v);
      } else {
        out[k] = sanitize(v, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function emit(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const time = new Date().toISOString();
  let payload: string;
  try {
    const sanitized = sanitize(fields, new WeakSet<object>(), 0);
    const extra =
      sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as Record<string, unknown>)
        : {};
    const line = { level, event, time, ...extra };
    payload = JSON.stringify(line);
  } catch {
    payload = JSON.stringify({ level, event, time, error: "log_serialization_failed" });
  }
  // Workers has no levelled logger; console maps to Logpush observability.
  if (level === "error") console.error(payload);
  else if (level === "warn") console.warn(payload);
  else console.log(payload);
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit("error", event, fields),
};

/** Return only `*@domain` for operational logs so personal local-parts stay out of log sinks. */
export function redactEmailForLog(address: string | null | undefined): string {
  if (!address) return "unknown";
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return "redacted";
  return `*@${address.slice(at + 1).trim().toLowerCase()}`;
}

/** Replace private-mail resource IDs in request paths before they reach an operational log. */
export function redactPrivateMailPathForLog(path: string): string {
  if (!path.toLowerCase().startsWith("/api/private-mail/v1/")) return path;
  return path
    .replace(/^(\/api\/private-mail\/v1\/inboxes\/)[^/?]+/i, "$1:id")
    .replace(/(\/messages\/)[^/?]+$/i, "$1:messageId");
}

/** Never leak an arbitrary error's message if it might embed a URL/secret context. */
export function safeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/([?&](?:token|key|secret|code|password|api_key|access_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\b(mv_(?:sess|jmap)_)[A-Za-z0-9_-]{8,}/g, "$1[redacted]")
    .slice(0, 500);
}
