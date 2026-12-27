import { SendStatus } from "@mailvault/shared/constants";
import { lang, t } from "./i18n";

/** Presentation-only formatting helpers. */

/**
 * How far a delivery outcome has travelled, as a pill class.
 *
 * Only a refusal is red. `deferred` is amber because it is the one state that says "the
 * other server is still trying", which is the difference between a warning and an alarm.
 */
export function sendPill(status: SendStatus): string {
  if (status === SendStatus.Delivered) return "ok";
  if (status === SendStatus.Deferred || status === SendStatus.Complained) return "warn";
  if (status === SendStatus.Queued) return "muted";
  return "error";
}

export function formatVnd(amount: number): string {
  return `${amount.toLocaleString("vi-VN")}₫`;
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const t0 = new Date(iso).getTime();
  if (Number.isNaN(t0)) return "";
  const diff = Date.now() - t0;
  const s = Math.round(diff / 1000);
  if (s < 0) {
    const fm = Math.max(1, Math.round(-s / 60));
    if (fm < 60) return t("time.inMin", { n: fm });
    const fh = Math.round(fm / 60);
    if (fh < 24) return t("time.inHour", { n: fh });
    const fd = Math.round(fh / 24);
    if (fd < 7) return t("time.inDay", { n: fd });
  } else {
    if (s < 60) return t("time.justNow");
    const m = Math.round(s / 60);
    if (m < 60) return t("time.mAgo", { n: m });
    const h = Math.round(m / 60);
    if (h < 24) return t("time.hAgo", { n: h });
    const d = Math.round(h / 24);
    if (d < 7) return t("time.dAgo", { n: d });
  }
  const locale = lang() === "vi" ? "vi-VN" : "en-GB";
  return new Date(t0).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * The compact time a list row shows: 08:30 today, "Yesterday", a weekday this week,
 * then a short date (19/9, or 19/9/25 for another year).
 */
export function listTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const vi = lang() === "vi";
  const locale = vi ? "vi-VN" : "en-GB";
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (days <= 0) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  if (days === 1) return t("inbox.yesterday");
  if (days < 7) {
    if (vi) return d.getDay() === 0 ? "CN" : `T${d.getDay() + 1}`;
    return d.toLocaleDateString(locale, { weekday: "short" });
  }
  const sameYear = d.getFullYear() === now.getFullYear();
  if (vi) return sameYear ? `${d.getDate()}/${d.getMonth() + 1}` : `${d.getDate()}/${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`;
  return d.toLocaleDateString(locale, { day: "numeric", month: "short", year: sameYear ? undefined : "2-digit" });
}

export function fullTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = lang() === "vi" ? "vi-VN" : "en-GB";
  return date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

export function formatBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Best-effort friendly sender name from "GitHub <noreply@github.com>". */
export function senderName(headerFrom: string | null | undefined, fallback: string): string {
  const src = headerFrom || fallback || "";
  const m = src.match(/^\s*"?([^"]*)"?\s*<([^>]+)>/);
  if (m) return m[1]?.trim() || m[2] || src;
  return src;
}
