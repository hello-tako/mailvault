import { MAX_SCHEDULE_HORIZON_SECONDS } from "@mailvault/shared";
import type { Env } from "../env";
import { badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { nowIso } from "../lib/util";
import { notifyNewMail } from "../live/hub";
import { pushToAll } from "../push";
import { bumpMessagesSync } from "./sync";
import { visibleMessageSql } from "./visibility";

const MIN_SNOOZE_MS = 60_000; // at least 1 minute in the future
const MAX_SNOOZE_MS = MAX_SCHEDULE_HORIZON_SECONDS * 1000;

/**
 * Snooze a visible message until a future ISO timestamp (up to 365 days).
 * Hides it from active Inbox until due, and optionally schedules a Cloudflare Workflow timer.
 */
export async function snoozeMessage(
  db: D1Database,
  messageId: string,
  untilIso: string,
  env?: Pick<Env, "MAIL_TIMER_WORKFLOW">,
): Promise<{ id: string; snoozedUntil: string }> {
  const targetMs = Date.parse(untilIso);
  if (Number.isNaN(targetMs)) {
    throw badRequest("Snooze time must be a valid ISO-8601 timestamp.");
  }
  const deltaMs = targetMs - Date.now();
  if (deltaMs < MIN_SNOOZE_MS) {
    throw badRequest("Snooze time must be at least 1 minute in the future.");
  }
  if (deltaMs > MAX_SNOOZE_MS) {
    throw badRequest("Snooze time cannot be more than 365 days in the future.");
  }

  const normalizedUntil = new Date(targetMs).toISOString();
  const res = await db
    .prepare(
      `UPDATE messages
          SET snoozed_until = ?2, trashed_at = NULL
        WHERE id = ?1 AND ${visibleMessageSql("messages")}`,
    )
    .bind(messageId, normalizedUntil)
    .run();

  if (Number(res.meta.changes ?? 0) === 0) {
    throw notFound("Message not found");
  }

  await bumpMessagesSync(db, [messageId], "upsert").catch(() => undefined);

  if (env?.MAIL_TIMER_WORKFLOW) {
    await env.MAIL_TIMER_WORKFLOW.create({
      id: `snooze-${messageId}-${targetMs}`,
      params: {
        kind: "snooze_wake",
        targetId: messageId,
        wakeAt: normalizedUntil,
      },
    }).catch((err) => {
      log.warn("snooze_workflow_enqueue_failed", {
        messageId,
        error: err instanceof Error ? err.message : "error",
      });
    });
  }

  return { id: messageId, snoozedUntil: normalizedUntil };
}

/** Immediately cancel an active snooze and return the message to Inbox. */
export async function unsnoozeMessage(db: D1Database, messageId: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages
          SET snoozed_until = NULL
        WHERE id = ?1 AND ${visibleMessageSql("messages")} AND snoozed_until IS NOT NULL`,
    )
    .bind(messageId)
    .run();
  const changed = Number(res.meta.changes ?? 0) > 0;
  if (changed) {
    await bumpMessagesSync(db, [messageId], "upsert").catch(() => undefined);
  }
  return changed;
}

/** Immediately cancel active snoozes for multiple visible messages. */
export async function unsnoozeMessages(db: D1Database, messageIds: string[]): Promise<number> {
  if (messageIds.length === 0) return 0;
  let total = 0;
  for (let start = 0; start < messageIds.length; start += 80) {
    const slice = messageIds.slice(start, start + 80);
    const placeholders = slice.map((_, i) => `?${i + 1}`).join(", ");
    const res = await db
      .prepare(
        `UPDATE messages
            SET snoozed_until = NULL
          WHERE id IN (${placeholders}) AND ${visibleMessageSql("messages")} AND snoozed_until IS NOT NULL`,
      )
      .bind(...slice)
      .run();
    total += Number(res.meta.changes ?? 0);
  }
  if (total > 0) {
    await bumpMessagesSync(db, messageIds, "upsert").catch(() => undefined);
  }
  return total;
}

/**
 * Resurface snoozed messages whose `snoozed_until <= now`: clears `snoozed_until`, marks them
 * unread so they float to attention in Inbox, bumps `sync_log`, and notifies open tabs.
 */
export async function wakeDueSnoozedMessages(
  env: Pick<Env, "DB" | "MAILBOX_HUB" | "VAPID_PRIVATE_KEY" | "VAPID_SUBJECT" | "APP_ORIGIN">,
  opts: { messageId?: string; limit?: number } = {},
): Promise<{ wokenIds: string[] }> {
  const now = nowIso();
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);

  const { results } = opts.messageId
    ? await env.DB
        .prepare(
          `SELECT id FROM messages m
            WHERE m.id = ?1 AND ${visibleMessageSql()}
              AND m.trashed_at IS NULL
              AND m.snoozed_until IS NOT NULL
              AND m.snoozed_until <= ?2`,
        )
        .bind(opts.messageId, now)
        .all<{ id: string }>()
    : await env.DB
        .prepare(
          `SELECT id FROM messages m
            WHERE ${visibleMessageSql()}
              AND m.trashed_at IS NULL
              AND m.snoozed_until IS NOT NULL
              AND m.snoozed_until <= ?1
            ORDER BY m.snoozed_until ASC
            LIMIT ?2`,
        )
        .bind(now, limit)
        .all<{ id: string }>();

  const ids = (results ?? []).map((r) => r.id);
  if (ids.length === 0) return { wokenIds: [] };

  for (let start = 0; start < ids.length; start += 80) {
    const slice = ids.slice(start, start + 80);
    const placeholders = slice.map((_, i) => `?${i + 1}`).join(", ");
    await env.DB
      .prepare(
        `UPDATE messages
            SET snoozed_until = NULL, is_read = 0, archived = 0
          WHERE id IN (${placeholders}) AND ${visibleMessageSql("messages")}
            AND snoozed_until IS NOT NULL AND snoozed_until <= ?${slice.length + 1}`,
      )
      .bind(...slice, now)
      .run();
  }

  await bumpMessagesSync(env.DB, ids, "upsert").catch(() => undefined);
  await Promise.allSettled([
    notifyNewMail(env as Env).catch(() => undefined),
    pushToAll(env as Env, env.DB).catch(() => undefined),
  ]);

  log.info("snoozed_messages_woken", { count: ids.length });
  return { wokenIds: ids };
}
