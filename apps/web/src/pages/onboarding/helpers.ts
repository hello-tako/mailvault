import type { ByocConnectionSummary, ByocProvisionStep } from "@mailvault/shared";
import { type Lang } from "../../lib/i18n";

export function pick(activeLang: Lang, enText: string, viText: string): string {
  return activeLang === "vi" ? viText : enText;
}

export function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export function resolveCfOAuthError(raw: string | null, activeLang: Lang): string | null {
  if (!raw) return null;
  const code = raw.trim().toLowerCase();
  if (!code) return null;
  if (code === "access_denied" || code === "oauth_denied" || code === "cancelled" || code === "canceled") {
    return pick(
      activeLang,
      "Cloudflare authorization was cancelled. Try again or paste an API token below.",
      "Đã hủy ủy quyền Cloudflare. Hãy thử lại hoặc dán API token bên dưới.",
    );
  }
  if (code === "invalid_state" || code === "state_mismatch" || code === "expired_state") {
    return pick(
      activeLang,
      "Cloudflare authorization expired or could not be verified. Please start again.",
      "Phiên ủy quyền Cloudflare đã hết hạn hoặc không xác minh được. Vui lòng thử lại.",
    );
  }
  if (code === "not_configured" || code === "oauth_disabled" || code === "oauth_not_configured") {
    return pick(
      activeLang,
      "Cloudflare 1-click sign-in is not configured on this server. Paste an API token instead.",
      "Đăng nhập Cloudflare 1 chạm chưa được cấu hình trên máy chủ này. Vui lòng dán API token.",
    );
  }
  if (code === "unauthorized" || code === "forbidden") {
    return pick(
      activeLang,
      "You do not have permission to connect a Cloudflare account to this workspace.",
      "Bạn không có quyền kết nối tài khoản Cloudflare cho không gian làm việc này.",
    );
  }
  if (code === "rate_limited") {
    return pick(
      activeLang,
      "Too many Cloudflare connection attempts. Please wait a moment and try again.",
      "Quá nhiều lần thử kết nối Cloudflare. Vui lòng đợi một lát rồi thử lại.",
    );
  }
  if (code === "missing_permissions" || code === "insufficient_permissions") {
    return pick(
      activeLang,
      "The authorized Cloudflare account is missing required permissions. Use the pre-filled API token template below.",
      "Tài khoản Cloudflare vừa ủy quyền thiếu quyền bắt buộc. Hãy dùng mẫu API token điền sẵn bên dưới.",
    );
  }
  if (code === "no_account" || code === "no_accounts") {
    return pick(
      activeLang,
      "No Cloudflare account was returned for that authorization.",
      "Không tìm thấy tài khoản Cloudflare nào từ phiên ủy quyền đó.",
    );
  }
  // Never echo arbitrary query parameter text verbatim.
  return pick(
    activeLang,
    "Cloudflare authorization could not be completed. Please try again or paste an API token.",
    "Không thể hoàn tất ủy quyền Cloudflare. Vui lòng thử lại hoặc dán API token.",
  );
}

export function collectMissingRequired(summary: ByocConnectionSummary | null): string[] {
  if (!summary) return [];
  const out = new Set<string>();
  for (const item of summary.missingRequired ?? []) {
    const clean = item.trim();
    if (clean) out.add(clean);
  }
  for (const cap of summary.capabilities ?? []) {
    const isReq = cap.required ?? REQUIRED_CAPS.has(cap.capability);
    if (isReq && !cap.ok) {
      out.add(cap.permission || cap.capability);
    }
  }
  return Array.from(out);
}

export function stepPillClass(status: ByocProvisionStep["status"]): string {
  if (status === "failed") return "error";
  if (status === "blocked") return "conflict";
  if (status === "running") return "accent";
  if (status === "pending" || status === "skipped") return "neutral";
  return "ready";
}

export function isStepDone(status: ByocProvisionStep["status"]): boolean {
  return status === "ok" || status === "created" || status === "existing";
}

export function isStepBad(status: ByocProvisionStep["status"]): boolean {
  return status === "failed" || status === "blocked";
}

export function isMissingPermStep(st: ByocProvisionStep): boolean {
  return (
    st.errorCode === "MISSING_PERMISSION" ||
    st.remediation?.action === "update_token" ||
    /\b403\b|permission|missing.*scope|unauthorized/i.test(st.detail)
  );
}

export function isTakeoverStep(st: ByocProvisionStep): boolean {
  return (
    st.errorCode === "MX_CONFLICT" ||
    st.errorCode === "DMARC_CONFLICT" ||
    Boolean(st.remediation?.takeoverField) ||
    /MX_CONFLICT|CATCHALL_CONFLICT|DMARC_CONFLICT|CUSTOM_DOMAIN_CONFLICT|takeover|existing MX|catch-all/i.test(
      `${st.errorCode ?? ""} ${st.detail}`,
    )
  );
}

export function authPillTone(status: string | null | undefined): string {
  const val = (status ?? "").trim().toLowerCase();
  if (val === "pass" || val === "bestguesspass" || val === "trusted") return "ready";
  if (val === "fail" || val === "permerror" || val === "spoofed") return "error";
  if (val === "softfail" || val === "temperror" || val === "warn") return "conflict";
  return "neutral";
}

export function tlsPillTone(status: string | null | undefined): { cls: string; key: string } {
  const val = (status ?? "").trim().toUpperCase();
  if (val === "ACTIVE") return { cls: "ready", key: "onboard.tlsActive" };
  if (val === "PROVISIONING") return { cls: "conflict", key: "onboard.tlsProvisioning" };
  return { cls: "neutral", key: "onboard.tlsUnconfigured" };
}

export function sanitizeSubdomain(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "")
      .replace(/^-+|-+$/g, "") || "mail"
  );
}

export function extractAccessKey(
  resultKey?: string | null,
  resources?: Record<string, unknown> | null,
): string | null {
  if (typeof resultKey === "string" && resultKey.trim().length > 0) return resultKey;
  const raw = resources?.oneTimeAccessKey;
  if (typeof raw === "string" && raw.trim().length > 0) return raw;
  return null;
}

export const REQUIRED_CAPS = new Set(["account", "zones", "d1", "workers", "dns", "email_routing"]);

/** sessionStorage key written by the register page for a verified MailVault Temp claim ticket. */
export const TEMP_CLAIM_KEY = "mailvault-temp-claim";

/**
 * Suggested primary local part from a verified MailVault Temp claim (`/register?src=temp&claim=…`).
 * Returns null when nothing is stored, the value is malformed, or the ticket expired more than a day
 * ago (the ticket itself lives 15 min, but sign-up + email verification can take longer; the name was
 * already verified server-side, so a stale value is only a stale suggestion).
 * Only a suggestion: the user can still edit the field.
 */
export function readTempClaimLocal(storage: Pick<Storage, "getItem"> | null | undefined, now = Date.now()): string | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(TEMP_CLAIM_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { local?: unknown; expiresAt?: unknown };
    if (typeof v.local !== "string") return null;
    if (typeof v.expiresAt === "number" && v.expiresAt + 86_400_000 < now) return null;
    const clean = v.local.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 64);
    return clean || null;
  } catch {
    return null;
  }
}
