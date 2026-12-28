import { useState } from "react";
import type { MessageAiDecision } from "@mailvault/shared";
import { t } from "../../lib/i18n";
import { IconShieldAlert, IconSparkles } from "../Icons";

/** Thresholds below which the model has nothing worth interrupting the letter for. */
export const AI_RISK_AT = 0.45;
export const AI_REPLY_AT = 0.6;

export function aiSignals(dec: MessageAiDecision): {
  risk: boolean;
  reply: boolean;
  urgent: boolean;
} {
  return {
    risk: dec.phishingProb >= AI_RISK_AT,
    reply: dec.needsReply && dec.needsReplyProb >= AI_REPLY_AT,
    urgent: dec.urgencyLabel === "high" || dec.urgencyLabel === "critical",
  };
}

/**
 * The model's read of a message, in the owner's words and only when it matters.
 *
 * Nothing at all for ordinary mail. One quiet line when the message probably needs a reply
 * or looks urgent; a clear warning when it looks like impersonation. The numbers (category,
 * urgency, reply, risk) sit behind "Chi tiết"; the engine name never reaches the screen.
 * `explicit` is the owner pressing "Phân tích AI": then the line always answers, even if
 * the answer is "nothing to see".
 */
export function ReaderAiLine({
  decision,
  explicit = false,
}: {
  decision: MessageAiDecision;
  explicit?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const s = aiSignals(decision);
  if (!s.risk && !s.reply && !s.urgent && !explicit) return null;
  const parts: string[] = [];
  if (s.reply) parts.push(t("reader.aiNeedsReply"));
  if (s.urgent) parts.push(t("reader.aiUrgent"));
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  return (
    <div className={`rd-ai${s.risk ? " is-risk" : ""}`} role={s.risk ? "alert" : "note"}>
      <div className="rd-ai-line">
        {s.risk ? <IconShieldAlert size={15} /> : <IconSparkles size={13} />}
        <span className="rd-ai-text">
          {s.risk ? t("reader.aiRisk") : parts.length ? parts.join(" · ") : t("reader.aiNothing")}
        </span>
        <button
          type="button"
          className="rd-ai-more"
          aria-expanded={open}
          title={`${decision.engine === "typesafe-jev" ? "TypeSafe" : "Fallback"} ${decision.model}`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t("reader.aiHide") : t("reader.aiDetails")}
        </button>
      </div>
      {open ? (
        <dl className="rd-ai-details">
          <dt>{t("reader.aiCategory")}</dt>
          <dd>{decision.category}</dd>
          <dt>{t("reader.aiUrgency")}</dt>
          <dd>{t(`reader.urgency.${decision.urgencyLabel}`)}</dd>
          <dt>{t("reader.aiReply")}</dt>
          <dd>{pct(decision.needsReplyProb)}</dd>
          <dt>{t("reader.aiRiskLabel")}</dt>
          <dd>{pct(decision.phishingProb)}</dd>
        </dl>
      ) : null}
    </div>
  );
}
