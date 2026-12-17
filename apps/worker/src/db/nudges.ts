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
  const candidateLimit = limit * 3;
  const visibleSql = visibleMessageSql();

  const [inboundRes, outboundRes] = await db.batch([
    db
      .prepare(
        `SELECT m.*, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
           FROM messages m
           LEFT JOIN aliases a ON a.id = m.alias_id
           LEFT JOIN domains d ON d.id = m.domain_id
          WHERE ${visibleSql}
            AND m.direction = 'IN'
            AND m.archived = 0
            AND m.trashed_at IS NULL
            AND m.is_spam = 0
            AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?1)
            AND m.ai_needs_reply = 1
            AND m.nudge_dismissed_at IS NULL
            AND m.received_at <= ?2
          ORDER BY COALESCE(m.ai_urgency, 0.5) DESC, m.received_at DESC
          LIMIT ?3`,
      )
      .bind(now, inboundCutoff, candidateLimit),
    db
      .prepare(
        `SELECT m.*, a.label AS alias_label, a.address AS alias_address, d.name AS domain_name
           FROM messages m
           LEFT JOIN aliases a ON a.id = m.alias_id
           LEFT JOIN domains d ON d.id = m.domain_id
          WHERE ${visibleSql}
            AND m.direction = 'OUT'
            AND m.trashed_at IS NULL
            AND m.nudge_dismissed_at IS NULL
            AND m.received_at <= ?1
          ORDER BY m.received_at DESC
          LIMIT ?2`,
      )
      .bind(outboundCutoff, candidateLimit),
  ]);

  const inboundCandidates = (inboundRes as { results?: MessageRow[] } | undefined)?.results ?? [];
  const outboundCandidates = (outboundRes as { results?: MessageRow[] } | undefined)?.results ?? [];
  if (inboundCandidates.length === 0 && outboundCandidates.length === 0) return [];

  const rootIds = [
    ...new Set(
      [...inboundCandidates, ...outboundCandidates].map((row) => row.thread_root_id ?? row.id),
    ),
  ];
  const latestOutByRoot = new Map<string, string>();
  const latestInByRoot = new Map<string, string>();

  const ROOT_CHUNK = 50;
  const replyStmts: D1PreparedStatement[] = [];
  for (let start = 0; start < rootIds.length; start += ROOT_CHUNK) {
    const slice = rootIds.slice(start, start + ROOT_CHUNK);
    const slots = slice.map((_, i) => `?${i + 1}`).join(", ");
    replyStmts.push(
      db
        .prepare(
          `SELECT thread_root_id, id, direction, received_at, is_spam
             FROM messages
            WHERE (thread_root_id IN (${slots}) OR (thread_root_id IS NULL AND id IN (${slots})))
              AND trashed_at IS NULL
              AND deletion_pending = 0`,
        )
        .bind(...slice),
    );
  }
  const replyBatches = await db.batch<{
    thread_root_id: string | null;
    id: string;
    direction: string;
    received_at: string;
    is_spam: number;
  }>(replyStmts);
  for (const batch of replyBatches) {
    for (const row of batch.results ?? []) {
      const rootId = row.thread_root_id ?? row.id;
      if (row.direction === "OUT") {
        const prev = latestOutByRoot.get(rootId);
        if (!prev || row.received_at > prev) latestOutByRoot.set(rootId, row.received_at);
      } else if (row.direction === "IN" && row.is_spam === 0) {
        const prev = latestInByRoot.get(rootId);
        if (!prev || row.received_at > prev) latestInByRoot.set(rootId, row.received_at);
      }
    }
  }

  const inboundRows = inboundCandidates
    .filter((row) => {
      const latestOut = latestOutByRoot.get(row.thread_root_id ?? row.id);
      return !latestOut || latestOut <= row.received_at;
    })
    .slice(0, limit);
  const outboundRows = outboundCandidates
    .filter((row) => {
      const latestIn = latestInByRoot.get(row.thread_root_id ?? row.id);
      return !latestIn || latestIn <= row.received_at;
    })
    .slice(0, Math.max(0, limit - inboundRows.length));
  const allRows = [...inboundRows, ...outboundRows];
  if (allRows.length === 0) return [];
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
