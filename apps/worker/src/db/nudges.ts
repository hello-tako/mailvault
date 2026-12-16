import type { FollowUpNudgeReason, MessageSummary } from "@mailvault/shared";
import { nowIso } from "../lib/util";
import { listLabelsByMessageIds } from "./labels";
import { toMessageSummary } from "./mappers";
import type { MessageRow } from "./rows";
import { bumpMessagesSync } from "./sync";
import { visibleMessageSql } from "./visibility";

export interface FollowUpNudgeItem {
  message: MessageSummary;
  reason: FollowUpNudgeReason;
  confidence: number;
  ageHours: number;
}

/**
 * Compute Follow-up Nudges (Gmail-style):
 * 1. `needs_reply`: Inbound Inbox emails flagged `ai_needs_reply = 1` by TypeSafe AI `Jev`
 *    with no outbound reply in the same thread since arrival.
 * 2. `awaiting_reply`: Sent emails older than `minOutboundDays` with no inbound response in the thread.
 */
export async function listFollowUpNudges(
  db: D1Database,
  opts: { minInboundHours?: number; minOutboundDays?: number; limit?: number } = {},
): Promise<FollowUpNudgeItem[]> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const minInboundHours = Math.max(opts.minInboundHours ?? 0, 0);
  const minOutboundDays = Math.max(opts.minOutboundDays ?? 3, 0);
  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 50);

  const inboundCutoff = new Date(nowMs - minInboundHours * 3_600_000).toISOString();
  const outboundCutoff = new Date(nowMs - minOutboundDays * 86_400_000).toISOString();

  const [inboundRes, outboundRes] = await db.batch([
    db
      .prepare(
        `SELECT m.*, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
           FROM messages m
           LEFT JOIN aliases a ON a.id = m.alias_id
           LEFT JOIN domains d ON d.id = m.domain_id
          WHERE ${visibleMessageSql()}
            AND m.direction = 'IN'
            AND m.archived = 0
            AND m.trashed_at IS NULL
            AND m.is_spam = 0
            AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?1)
            AND m.ai_needs_reply = 1
            AND m.nudge_dismissed_at IS NULL
            AND m.received_at <= ?2
            AND NOT EXISTS (
              SELECT 1 FROM messages r
               WHERE r.direction = 'OUT'
                 AND r.trashed_at IS NULL
                 AND COALESCE(r.thread_root_id, r.id) = COALESCE(m.thread_root_id, m.id)
                 AND r.received_at > m.received_at
            )
          ORDER BY COALESCE(m.ai_urgency, 0.5) DESC, m.received_at DESC
          LIMIT ?3`,
      )
      .bind(now, inboundCutoff, limit),
    db
      .prepare(
        `SELECT m.*, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
           FROM messages m
           LEFT JOIN aliases a ON a.id = m.alias_id
           LEFT JOIN domains d ON d.id = m.domain_id
          WHERE ${visibleMessageSql()}
            AND m.direction = 'OUT'
            AND m.trashed_at IS NULL
            AND m.nudge_dismissed_at IS NULL
            AND m.received_at <= ?1
            AND NOT EXISTS (
              SELECT 1 FROM messages r
               WHERE r.direction = 'IN'
                 AND r.trashed_at IS NULL
                 AND r.is_spam = 0
                 AND COALESCE(r.thread_root_id, r.id) = COALESCE(m.thread_root_id, m.id)
                 AND r.received_at > m.received_at
            )
          ORDER BY m.received_at DESC
          LIMIT ?2`,
      )
      .bind(outboundCutoff, limit),
  ]);

  const inboundRows = ((inboundRes as { results?: MessageRow[] } | undefined)?.results ?? []);
  const outboundRows = ((outboundRes as { results?: MessageRow[] } | undefined)?.results ?? []);
  const allRows = [...inboundRows, ...outboundRows];
  const labelMap = await listLabelsByMessageIds(
    db,
    allRows.map((r) => r.id),
  );

  const hydrate = (row: MessageRow): MessageSummary => {
    const base = toMessageSummary(row);
    const labels = labelMap.get(row.id);
    return labels && labels.length > 0 ? { ...base, labels } : base;
  };

  const ageOf = (iso: string): number => {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return 0;
    return Math.max(0, Math.round(((nowMs - ms) / 3_600_000) * 10) / 10);
  };

  const items: FollowUpNudgeItem[] = [
    ...inboundRows.map((row) => ({
      message: hydrate(row),
      reason: "needs_reply" as const,
      confidence:
        typeof row.ai_urgency === "number" ? Math.max(0.5, row.ai_urgency) : 0.8,
      ageHours: ageOf(row.received_at),
    })),
    ...outboundRows.map((row) => ({
      message: hydrate(row),
      reason: "awaiting_reply" as const,
      confidence: 0.75,
      ageHours: ageOf(row.received_at),
    })),
  ];

  return items.slice(0, limit);
}

/** Permanently dismiss a follow-up nudge for one message. */
export async function dismissNudge(db: D1Database, messageId: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages
          SET nudge_dismissed_at = ?2
        WHERE id = ?1 AND ${visibleMessageSql("messages")}`,
    )
    .bind(messageId, nowIso())
    .run();
  const changed = Number(res.meta.changes ?? 0) > 0;
  if (changed) {
    await bumpMessagesSync(db, [messageId], "upsert").catch(() => undefined);
  }
  return changed;
}
