import type { CalendarRsvpRecord, CalendarRsvpStatus } from "@mailvault/shared";
import { newId, nowIso } from "../lib/util";

interface RsvpRow {
  id: string;
  message_id: string;
  event_uid: string;
  organizer: string | null;
  summary: string | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  status: CalendarRsvpStatus;
  reply_message_id: string | null;
  responded_at: string;
}

function toRsvp(row: RsvpRow): CalendarRsvpRecord {
  return {
    id: row.id,
    messageId: row.message_id,
    eventUid: row.event_uid,
    organizer: row.organizer,
    summary: row.summary,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    location: row.location,
    status: row.status,
    replyMessageId: row.reply_message_id,
    respondedAt: row.responded_at,
  };
}

export async function getRsvpForMessage(
  db: D1Database,
  messageId: string,
): Promise<CalendarRsvpRecord | null> {
  const row = await db
    .prepare(
      `SELECT * FROM calendar_rsvps
        WHERE message_id = ?1
        ORDER BY responded_at DESC
        LIMIT 1`,
    )
    .bind(messageId)
    .first<RsvpRow>();
  return row ? toRsvp(row) : null;
}

export async function saveCalendarRsvp(
  db: D1Database,
  input: {
    messageId: string;
    eventUid: string;
    organizer: string | null;
    summary: string | null;
    startsAt: string | null;
    endsAt: string | null;
    location: string | null;
    status: CalendarRsvpStatus;
    replyMessageId: string | null;
  },
): Promise<CalendarRsvpRecord> {
  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO calendar_rsvps (
         id, message_id, event_uid, organizer, summary, starts_at, ends_at, location,
         status, reply_message_id, responded_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(message_id, event_uid) DO UPDATE SET
         organizer = COALESCE(excluded.organizer, calendar_rsvps.organizer),
         summary = COALESCE(excluded.summary, calendar_rsvps.summary),
         starts_at = COALESCE(excluded.starts_at, calendar_rsvps.starts_at),
         ends_at = COALESCE(excluded.ends_at, calendar_rsvps.ends_at),
         location = COALESCE(excluded.location, calendar_rsvps.location),
         status = excluded.status,
         reply_message_id = COALESCE(excluded.reply_message_id, calendar_rsvps.reply_message_id),
         responded_at = excluded.responded_at`,
    )
    .bind(
      id,
      input.messageId,
      input.eventUid,
      input.organizer,
      input.summary,
      input.startsAt,
      input.endsAt,
      input.location,
      input.status,
      input.replyMessageId,
      now,
    )
    .run();

  const saved = await db
    .prepare(`SELECT * FROM calendar_rsvps WHERE message_id = ?1 AND event_uid = ?2`)
    .bind(input.messageId, input.eventUid)
    .first<RsvpRow>();
  return saved
    ? toRsvp(saved)
    : {
        id,
        ...input,
        respondedAt: now,
      };
}

export async function listCalendarEvents(
  db: D1Database,
  limit = 100,
): Promise<CalendarRsvpRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT r.*
         FROM calendar_rsvps r
         JOIN messages m ON m.id = r.message_id
        WHERE m.deletion_pending = 0 AND m.trashed_at IS NULL
        ORDER BY COALESCE(r.starts_at, r.responded_at) DESC
        LIMIT ?1`,
    )
    .bind(Math.min(Math.max(limit, 1), 200))
    .all<RsvpRow>();
  return (results ?? []).map(toRsvp);
}
