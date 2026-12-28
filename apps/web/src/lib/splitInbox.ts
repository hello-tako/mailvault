import type { MessageSummary } from "@mailvault/shared";

export type SplitStream = "all" | "vip_action" | "otp_tx" | "newsletters" | "spoof_guard";

export interface SplitStreamCounts {
  all: number;
  vip_action: number;
  otp_tx: number;
  newsletters: number;
  spoof_guard: number;
}

const OTP_OR_TX_SUBJECT_RE =
  /\b(?:otp|code|passcode|pin|2fa|mfa|verify|verification|invoice|receipt|payment|order|bank|transfer|mã\s*xác|hóa\s*đơn|thanh\s*toán|giao\s*dịch)\b/i;

const NEWSLETTER_HINT_RE =
  /\b(?:newsletter|digest|weekly|unsubscribe|promotion|promo|sale|bản\s*tin|khuyến\s*mãi)\b/i;

/**
 * Deterministic System-1 Split Inbox classifier.
 * Runs in <1ms over cached/loaded message summaries so switching streams is instant.
 */
export function matchesSplitStream(msg: MessageSummary, stream: SplitStream): boolean {
  if (stream === "all") return true;

  const isSpoofed =
    msg.authVerdict === "SPOOFED" ||
    msg.spoofSuspicious === true ||
    (typeof msg.aiPhishingProb === "number" && msg.aiPhishingProb >= 0.65);

  if (stream === "spoof_guard") {
    return isSpoofed;
  }

  const hasOtp = Boolean(msg.primaryCode) || msg.codeCount > 0;
  const isOtpOrTx =
    hasOtp ||
    msg.aiCategory === "finance" ||
    OTP_OR_TX_SUBJECT_RE.test(`${msg.subject ?? ""} ${msg.preview ?? ""}`);

  if (stream === "otp_tx") {
    return isOtpOrTx && !isSpoofed;
  }

  const isNewsletter =
    msg.aiCategory === "promotions" ||
    NEWSLETTER_HINT_RE.test(`${msg.subject ?? ""} ${msg.preview ?? ""}`);

  if (stream === "newsletters") {
    return isNewsletter && !hasOtp && !isSpoofed;
  }

  if (stream === "vip_action") {
    return (
      !isSpoofed &&
      (msg.aiNeedsReply === true ||
        msg.starred === true ||
        (typeof msg.aiUrgency === "number" && msg.aiUrgency >= 2) ||
        (msg.aiCategory === "primary" && !isNewsletter))
    );
  }

  return true;
}

export function countSplitStreams(messages: readonly MessageSummary[]): SplitStreamCounts {
  const counts: SplitStreamCounts = {
    all: messages.length,
    vip_action: 0,
    otp_tx: 0,
    newsletters: 0,
    spoof_guard: 0,
  };
  for (const m of messages) {
    if (matchesSplitStream(m, "vip_action")) counts.vip_action += 1;
    if (matchesSplitStream(m, "otp_tx")) counts.otp_tx += 1;
    if (matchesSplitStream(m, "newsletters")) counts.newsletters += 1;
    if (matchesSplitStream(m, "spoof_guard")) counts.spoof_guard += 1;
  }
  return counts;
}

/**
 * The tabs above the list (Layout A): Important · Other · Screener · OTP.
 *
 * "Other" is what can wait — newsletters and promotions, social and update notices, and
 * anything whose sender failed the spoof check (it keeps its red chip; it just never gets
 * to sit among the mail that matters). Everything else is Important, one-time codes
 * included, because a code is wanted now. OTP is the codes and transactions on their own.
 *
 * "Screener" (Sàng lọc) is not a filter over the list: it is mail from first-time senders
 * that the server keeps out of the inbox until the owner allows or blocks the sender. Its
 * view shows one card per sender, read from `/api/screener`, so its count comes from there.
 * Held mail never counts toward the other tabs, even when it reaches the list from a cache.
 */
export type InboxTab = "important" | "other" | "screener" | "otp";

export const INBOX_TABS: InboxTab[] = ["important", "other", "screener", "otp"];

export function parseInboxTab(raw: string | null | undefined): InboxTab {
  return raw === "other" || raw === "otp" || raw === "screener" ? raw : "important";
}

export function isScreenerHeld(msg: MessageSummary): boolean {
  return msg.screenerState === "pending";
}

export function isOtherMail(msg: MessageSummary): boolean {
  if (matchesSplitStream(msg, "spoof_guard")) return true;
  const hasOtp = Boolean(msg.primaryCode) || msg.codeCount > 0;
  if (hasOtp) return false;
  if (msg.starred === true || msg.aiNeedsReply === true) return false;
  if (msg.aiCategory === "promotions" || msg.aiCategory === "social" || msg.aiCategory === "updates") {
    return true;
  }
  return matchesSplitStream(msg, "newsletters");
}

export function matchesInboxTab(msg: MessageSummary, tab: InboxTab): boolean {
  if (tab === "screener") return isScreenerHeld(msg);
  if (isScreenerHeld(msg)) return false;
  if (tab === "otp") return matchesSplitStream(msg, "otp_tx");
  return tab === "other" ? isOtherMail(msg) : !isOtherMail(msg);
}

export function countInboxTabs(messages: readonly MessageSummary[]): Record<InboxTab, { total: number; unread: number }> {
  const out: Record<InboxTab, { total: number; unread: number }> = {
    important: { total: 0, unread: 0 },
    other: { total: 0, unread: 0 },
    screener: { total: 0, unread: 0 },
    otp: { total: 0, unread: 0 },
  };
  for (const m of messages) {
    for (const tab of INBOX_TABS) {
      if (!matchesInboxTab(m, tab)) continue;
      out[tab].total += 1;
      if (!m.isRead) out[tab].unread += 1;
    }
  }
  return out;
}
