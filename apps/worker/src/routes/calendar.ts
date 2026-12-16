import { Hono } from "hono";
import { z } from "zod";
import { CalendarRsvpInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { listCalendarEvents, saveCalendarRsvp } from "../db/calendar";
import { getMessageDetail } from "../db/messages";
import { badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { buildImipReplyIcs, readInviteFull, type ParsedCalendarInviteFull } from "../mail/calendars";
import { sendOutbound } from "../mail/send";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Phase 4: Calendar RSVP (RFC 6047 iMIP) & Mailbox Calendar Agenda.
 */
export const calendarRoute = new Hono<AppEnv>()
  .get("/api/calendar/events", async (c) => {
    const limit = Number(c.req.query("limit") ?? 100);
    return c.json({ items: await listCalendarEvents(c.env.DB, Number.isFinite(limit) ? limit : 100) });
  })

  .post("/api/messages/:id/rsvp", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { status, note } = await readJson(c, CalendarRsvpInputSchema);
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");

    let invite: ParsedCalendarInviteFull | null = null;
    for (const att of detail.attachments) {
      const isIcs = att.contentType.startsWith("text/calendar") || /\.ics$/i.test(att.filename);
      if (!isIcs) continue;
      const row = await c.env.DB
        .prepare(`SELECT r2_key, size FROM attachments WHERE id = ?1`)
        .bind(att.id)
        .first<{ r2_key: string; size: number }>();
      if (!row) continue;
      invite = await readInviteFull(c.env.MAIL_BUCKET, row.r2_key, Number(row.size));
      if (invite) break;
    }

    if (!invite) {
      throw badRequest("This message does not contain a readable calendar invite (.ics).");
    }

    const eventUid = invite.uid || `mailvault-${detail.id}`;
    const organizer = invite.organizer || detail.replyTo || detail.envelopeFrom || null;
    const summary = invite.summary || detail.subject || "Calendar Event";
    const ics = organizer
      ? buildImipReplyIcs({
          uid: eventUid,
          organizer,
          attendee: detail.aliasAddress,
          summary,
          dtStartRaw: invite.dtStartRaw,
          dtEndRaw: invite.dtEndRaw,
          location: invite.location,
          status,
          comment: note,
        })
      : null;

    let sentMessageId: string | null = null;
    let sendWarning: string | null = null;

    if (organizer && ics && detail.aliasAddress) {
      const label =
        status === "ACCEPTED" ? "Accepted" : status === "TENTATIVE" ? "Tentative" : "Declined";
      const bodyLines = [
        `${label}: ${summary}`,
        ...(invite.startsAt ? [`When: ${invite.startsAt}${invite.endsAt ? ` -> ${invite.endsAt}` : ""}`] : []),
        ...(invite.location ? [`Where: ${invite.location}`] : []),
        ...(note ? ["", note] : []),
      ];
      const sendRes = await sendOutbound(
        {
          idempotencyKey: `rsvp-${detail.id}-${status}-${Date.now()}`,
          fromAddress: detail.aliasAddress,
          to: [organizer],
          subject: `${label}: ${summary}`,
          text: bodyLines.join("\n"),
          replyToMessageId: detail.id,
          attachments: [
            {
              filename: "reply.ics",
              type: "text/calendar; method=REPLY; charset=UTF-8",
              content: encodeUtf8Base64(ics),
            },
          ],
        },
        c.env,
        c.env.DB,
        c.env.MAIL_BUCKET,
      );
      if (sendRes.ok) {
        sentMessageId = sendRes.outcome.id;
      } else {
        sendWarning = `${sendRes.code}: ${sendRes.message}`;
      }
    }

    const rsvp = await saveCalendarRsvp(c.env.DB, {
      messageId: detail.id,
      eventUid,
      organizer,
      summary,
      startsAt: invite.startsAt,
      endsAt: invite.endsAt,
      location: invite.location,
      status,
      replyMessageId: sentMessageId,
    });

    log.info("calendar_rsvp_recorded", {
      actor: actorOf(c).email,
      messageId: detail.id,
      status,
      sentMessageId,
    });

    return c.json({ rsvp, sentMessageId, sendWarning, ics }, 200);
  });
