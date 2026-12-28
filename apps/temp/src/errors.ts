/** Error envelope `{"error":{"code","message","retryAfter?","resetAt?"}}` with VI/EN/JA messages. */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "network_blocked"
  | "turnstile_failed"
  | "not_found"
  | "extend_cap"
  | "inbox_expired"
  | "too_large"
  | "bad_email"
  | "rate_limited"
  | "busy"
  | "readonly"
  | "internal";

export const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  bad_email: 400,
  unauthorized: 401,
  forbidden: 403,
  network_blocked: 403,
  turnstile_failed: 403,
  not_found: 404,
  extend_cap: 409,
  inbox_expired: 410,
  too_large: 413,
  rate_limited: 429,
  busy: 503,
  readonly: 503,
  internal: 500,
};

type Lang = "vi" | "en" | "ja";
const MSG: Record<ErrorCode, Record<Lang, string>> = {
  bad_request: { vi: "Yêu cầu không hợp lệ.", en: "Bad request.", ja: "リクエストが正しくありません。" },
  bad_email: { vi: "Email không hợp lệ.", en: "That email address looks wrong.", ja: "メールアドレスが正しくありません。" },
  unauthorized: { vi: "Khoá hộp thư không đúng.", en: "Inbox key is missing or wrong.", ja: "受信箱のキーが正しくありません。" },
  forbidden: { vi: "Không được phép.", en: "Not allowed.", ja: "許可されていません。" },
  network_blocked: {
    vi: "Mạng này (máy chủ, VPN trung tâm dữ liệu) tạm thời không tạo được hộp thư. Tắt VPN hoặc dùng mạng di động nhé.",
    en: "New inboxes can't be created from this network (servers, datacenter VPNs) right now. Turn off the VPN or use mobile data.",
    ja: "このネットワーク（サーバー・データセンターVPN）からは現在作成できません。VPNを切るかモバイル回線をお使いください。",
  },
  turnstile_failed: { vi: "Không xác minh được bạn là người. Thử lại nhé.", en: "We couldn't verify you're human. Please retry.", ja: "人間であることを確認できませんでした。" },
  not_found: { vi: "Không tìm thấy.", en: "Not found.", ja: "見つかりません。" },
  extend_cap: { vi: "Đã gia hạn tối đa.", en: "This inbox can't be extended further.", ja: "これ以上延長できません。" },
  inbox_expired: { vi: "Hộp thư đã hết hạn và bị xoá.", en: "This inbox expired and was deleted.", ja: "この受信箱は期限切れで削除されました。" },
  too_large: { vi: "Dữ liệu quá lớn.", en: "Too large.", ja: "サイズが大きすぎます。" },
  rate_limited: { vi: "Bạn thao tác hơi nhanh, đợi chút nhé.", en: "Slow down a little and try again.", ja: "少し待ってから再試行してください。" },
  busy: { vi: "Hôm nay đông quá, tạm dừng tạo hộp mới.", en: "We're at capacity today; new inboxes are paused.", ja: "本日は混雑のため新規作成を停止中です。" },
  readonly: { vi: "Dịch vụ đang ở chế độ chỉ đọc.", en: "Service is read-only right now.", ja: "現在読み取り専用です。" },
  internal: { vi: "Lỗi máy chủ.", en: "Server error.", ja: "サーバーエラー。" },
};

export function pickLang(v: string | null | undefined): Lang {
  return v === "en" || v === "ja" ? v : "vi";
}

export function errorJson(code: ErrorCode, lang?: string | null, extra: { retryAfter?: number; resetAt?: number } = {}): Response {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (extra.retryAfter) headers["retry-after"] = String(extra.retryAfter);
  return new Response(JSON.stringify({ error: { code, message: MSG[code][pickLang(lang)], ...extra } }), {
    status: STATUS[code],
    headers,
  });
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export class HttpError extends Error {
  constructor(
    public code: ErrorCode,
    public extra: { retryAfter?: number; resetAt?: number } = {},
  ) {
    super(code);
  }
}
