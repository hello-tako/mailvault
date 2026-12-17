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

function sanitize(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? "[redacted]" : sanitize(v);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(sanitize);
  return value;
}

function emit(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line = { level, event, time: new Date().toISOString(), ...(sanitize(fields) as Record<string, unknown>) };
  const payload = JSON.stringify(line);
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

/** Never leak an arbitrary error's message if it might embed a URL/secret context. */
export function safeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/([?&](?:token|key|secret|code|password|api_key|access_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\b(mv_(?:sess|jmap)_)[A-Za-z0-9_-]{8,}/g, "$1[redacted]")
    .slice(0, 500);
}
