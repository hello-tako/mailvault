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
