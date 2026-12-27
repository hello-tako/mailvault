import type { ByocMailboxCounts, ByocMailboxMessage } from "@mailvault/shared";
import { lang, t } from "../../lib/i18n";
import type { ByocFolder } from "../ByocMailbox";

export const ALL_FOLDERS: readonly ByocFolder[] = [
  "inbox",
  "unread",
  "starred",
  "sent",
  "archived",
  "spam",
  "trash",
];

export const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export const REMOTE_IMAGE_RE = /<img\b|\bsrc\s*=|\burl\s*\(/i;

export const RASTER_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;

export const TEXT_RE = /^(text\/|application\/json|application\/xml|message\/rfc822)/i;

export const TEXT_EXT_RE = /\.(txt|md|csv|json|xml|log|eml|ics|vcf)$/i;

export const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

export function bi(viText: string, enText: string): string {
  return lang() === "vi" ? viText : enText;
}

export function avatarColorIndex(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 6;
}

export function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  } catch {
    return iso.slice(0, 10);
  }
}

export function toHttpsUrl(raw: string): string {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function isSpoofedOrFail(verdict: string | null | undefined): boolean {
  const v = (verdict ?? "").toUpperCase();
  return v === "SPOOFED" || v === "FAIL";
}

export function isAuthenticatedVerdict(verdict: string | null | undefined): boolean {
  const v = (verdict ?? "").toUpperCase();
  return v === "PASS" || v === "TRUSTED";
}

export function hasRemoteImageMarkup(html: string): boolean {
  return REMOTE_IMAGE_RE.test(html);
}

export function extractEmail(raw: string | null | undefined): string {
  if (!raw) return "";
  const match = /<([^<>]+)>/.exec(raw);
  return (match?.[1] ?? raw).trim().toLowerCase();
}

export function parseRecipients(raw: string): { valid: string[]; invalid: string[] } {
  const parts = raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    const candidate = extractEmail(part);
    if (!EMAIL_RE.test(candidate)) {
      invalid.push(part);
    } else if (!seen.has(candidate)) {
      seen.add(candidate);
      valid.push(candidate);
    }
  }
  return { valid, invalid };
}

export function quoteBody(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export function mergeUniqueById(
  prev: ByocMailboxMessage[],
  next: ByocMailboxMessage[],
): ByocMailboxMessage[] {
  const seen = new Set(prev.map((m) => m.id));
  const out = [...prev];
  for (const item of next) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export function matchesFolder(m: ByocMailboxMessage, f: ByocFolder): boolean {
  const trashed = Boolean(m.trashed);
  const spam = Boolean(m.isSpam);
  const archived = Boolean(m.archived);
  const isOut = m.direction === "OUT";
  switch (f) {
    case "inbox":
      return !trashed && !spam && !archived && !isOut;
    case "unread":
      return !m.isRead && !trashed && !spam && !isOut;
    case "starred":
      return Boolean(m.starred) && !trashed && !spam;
    case "sent":
      return isOut && !trashed;
    case "archived":
      return archived && !trashed && !spam && !isOut;
    case "spam":
      return spam && !trashed;
    case "trash":
      return trashed;
  }
}

export function applyCountDelta(
  prev: ByocMailboxCounts,
  before: ByocMailboxMessage | null,
  after: ByocMailboxMessage | null,
): ByocMailboxCounts {
  const next: ByocMailboxCounts = { ...prev };
  for (const f of ALL_FOLDERS) {
    const wasIn = before ? (matchesFolder(before, f) ? 1 : 0) : 0;
    const isIn = after ? (matchesFolder(after, f) ? 1 : 0) : 0;
    next[f] = Math.max(0, next[f] + (isIn - wasIn));
  }
  return next;
}

export function emptyFolderCopy(folder: ByocFolder, primaryAddr: string): { title: string; desc: string } {
  switch (folder) {
    case "inbox":
      return {
        title: t("byocmail.emptyTitle"),
        desc: t("byocmail.emptyDesc", { address: primaryAddr }),
      };
    case "unread":
      return {
        title: bi("Không có thư chưa đọc", "No unread messages"),
        desc: bi("Bạn đã đọc hết thư trong hộp thư này.", "You are all caught up."),
      };
    case "starred":
      return {
        title: bi("Chưa có thư gắn sao", "No starred messages"),
        desc: bi(
          "Gắn sao các thư quan trọng để tìm lại nhanh hơn.",
          "Star important messages to find them quickly.",
        ),
      };
    case "sent":
      return {
        title: bi("Chưa có thư đã gửi", "No sent messages yet"),
        desc: bi(
          "Thư bạn gửi từ hộp thư BYOC sẽ xuất hiện tại đây.",
          "Messages you send from your BYOC mailbox will appear here.",
        ),
      };
    case "archived":
      return {
        title: bi("Chưa có thư lưu trữ", "No archived messages"),
        desc: bi(
          "Lưu trữ thư để giữ Hộp thư đến luôn gọn gàng.",
          "Archive messages to keep your Inbox tidy.",
        ),
      };
    case "spam":
      return {
        title: bi("Không có thư rác", "No spam messages"),
        desc: bi(
          "Thư bị đánh dấu rác sẽ hiển thị tại đây.",
          "Messages marked as spam will appear here.",
        ),
      };
    case "trash":
      return {
        title: bi("Thùng rác trống", "Trash is empty"),
        desc: t("trash.retentionHint"),
      };
  }
}
