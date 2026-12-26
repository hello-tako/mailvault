import { Hono } from "hono";
import {
  ComposeInputSchema,
  MAX_SCHEDULE_HORIZON_SECONDS,
  RecipientQuerySchema,
  ScheduledForwardInputSchema,
  ScheduledReplyInputSchema,
  SEND_LIMITS,
} from "@mailvault/shared";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { isDevelopment, maxSendsPerDay } from "../env";
import { ensureWorkspaceForActor } from "../db/saas";
import { getEffectiveWorkspaceEntitlements, incrementDailyUsage } from "../saas/entitlements";
import { AppError, badRequest, notFound, rateLimited } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, parsePositiveInt, rateLimitHeaders } from "../lib/rate-limit";
import { nowIso } from "../lib/util";
import { listDomains } from "../db/domains";
import { listContacts } from "../db/contacts";
import { countSentSince, listCorrespondents, listThread } from "../db/messages";
import { sendIdempotencyKey, sendOutbound } from "../mail/send";
import {
  QUEUE_MAX_DELAY_SECONDS,
  cancelScheduledSend,
  listWaitingScheduled,
  scheduleSend,
} from "../mail/scheduled";

import { actorOf, asApiError, parseQuery, readJson } from "./_helpers";

const ScheduleBodySchema = z
  .object({
    kind: z.enum(["compose", "reply", "forward"]),
    input: z.record(z.string(), z.unknown()),
    delaySeconds: z.number().int().min(5).max(MAX_SCHEDULE_HORIZON_SECONDS).optional(),
    sendAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine((v) => v.delaySeconds !== undefined || v.sendAt !== undefined, {
    message: "Provide either delaySeconds or sendAt.",
  });

const dayStart = () => `${nowIso().slice(0, 10)}T00:00:00.000Z`;

/**
 * Sending. Two routes: compose a new message to anybody, and read one conversation.
 *
 * Everything about who may send what is decided inside `sendOutbound` — the alias must
 * exist, be active, and sit on a domain whose Email Sending is enabled — because those are
 * security rules, not presentation choices.
 */
export const outboxRoute = new Hono<AppEnv>()
  .post("/api/outbox", async (c) => {
    if (!isDevelopment(c.env) || c.env.OUTBOX_BURST_PER_MIN) {
      const burstLimit = parsePositiveInt(c.env.OUTBOX_BURST_PER_MIN, 30, 1, 500);
      const rl = await checkRateLimit(c.env.DB, {
        key: `outbox:${actorOf(c).email.toLowerCase()}`,
        limit: burstLimit,
        windowSeconds: 60,
      });
      for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
      if (!rl.allowed) {
        throw rateLimited("Outbound burst rate limit exceeded. Wait a moment before sending again.", rl.retryAfterSeconds);
      }
    }
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    const dailyLimitOverride = eff.isSelfHostedExempt
      ? maxSendsPerDay(c.env) === 50 && c.env.ENVIRONMENT === "production"
        ? eff.entitlements.sendsPerDayLimit
        : Math.max(maxSendsPerDay(c.env), eff.entitlements.sendsPerDayLimit)
      : eff.entitlements.sendsPerDayLimit;
    const input = await readJson(c, ComposeInputSchema, 25 * 1024 * 1024);
    const result = await sendOutbound(
      {
        idempotencyKey: sendIdempotencyKey(c.req.header("Idempotency-Key")),
        workspaceId: ws.id,
        fromAddress: input.fromAddress,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: input.text,
        html: input.html,
        fromName: input.fromName,
        replyTo: input.replyTo,
        replyToMessageId: input.replyToMessageId,
        attachments: input.attachments,
        attachmentRefs: input.attachmentRefs,
        stagedAttachmentIds: input.stagedAttachmentIds,
      },
      c.env,
      c.env.DB,
      c.env.MAIL_BUCKET,
      { dailyLimitOverride: c.env.MAX_SENDS_PER_DAY && isDevelopment(c.env) ? maxSendsPerDay(c.env) : dailyLimitOverride },
    );

    if (!result.ok) {
      log.warn("outbox_refused", { actor: actor.email, errorCode: result.code });
      // A refusal is the mailbox declining something the owner asked for, so it is a 400
      // with the machine code kept so the compose screen can explain a reply-auth refusal.
      throw new AppError(400, result.code, result.message);
    }
    await incrementDailyUsage(c.env.DB, ws.id, "sends", 1).catch(() => undefined);
    log.info("outbox_sent", { actor: actor.email, messageId: result.outcome.id });
    return c.json(result.outcome, 201);
  })

  /**
   * Which aliases can send right now, and the day's remaining budget. The compose screen
   * asks this before it lets a message be written, so an unusable sender is never offered.
   */
  .get("/api/outbox/capabilities", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    const domains = await listDomains(c.env.DB);
    const limit =
      c.env.MAX_SENDS_PER_DAY && isDevelopment(c.env)
        ? maxSendsPerDay(c.env)
        : eff.entitlements.sendsPerDayLimit;
    const sent = await countSentSince(c.env.DB, dayStart());
    return c.json({
      canCompose: !!c.env.EMAIL && domains.some((d) => d.sendingStatus === "ENABLED"),
      bindingMissing: !c.env.EMAIL,
      limit,
      sent,
      remaining: Math.max(0, limit - sent),
      maxRecipients: SEND_LIMITS.maxRecipients,
      domains: domains.map((d) => ({
        domainId: d.id,
        name: d.name,
        mailStatus: d.mailStatus,
        sendingStatus: d.sendingStatus,
        /** The name mail actually leaves under, when it is not the domain's own. */
        sendingVia: d.sendingVia,
        canSend: d.sendingStatus === "ENABLED",
      })),
    });
  })

  /**
   * Autocomplete for the To / Cc fields, from this mailbox's own history — inbound senders and
   * everyone the owner has written to. Capped and filtered server-side so a keystroke cannot
   * enumerate the whole correspondence.
   */
  /**
   * Schedule a send for later (B6 + Phase 3 365-day Workflows/D1 horizon):
   * - <= 24h: dispatched via `SCHEDULER_Q` (or `MAIL_TIMER_WORKFLOW`).
   * - > 24h up to 365 days: dispatched via `MAIL_TIMER_WORKFLOW` when bound, with durable D1
   *   cron sweep as automatic fallback.
  */
  .post("/api/outbox/schedule", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (!isDevelopment(c.env) || c.env.OUTBOX_BURST_PER_MIN) {
      const burstLimit = parsePositiveInt(c.env.OUTBOX_BURST_PER_MIN, 30, 1, 500);
      const rl = await checkRateLimit(c.env.DB, {
        key: `outbox:sched:${actor.email.toLowerCase()}`,
        limit: burstLimit,
        windowSeconds: 60,
        failClosed: true,
      });
      for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
      if (!rl.allowed) {
        throw rateLimited("Scheduled send rate limit exceeded.", rl.retryAfterSeconds);
      }
    }
    const body = await readJson(c, ScheduleBodySchema, 25 * 1024 * 1024);
    let effectiveDelay = body.delaySeconds ?? 0;
    if (body.sendAt) {
      const targetMs = Date.parse(body.sendAt);
      if (Number.isNaN(targetMs)) {
        throw badRequest("sendAt must be a valid ISO-8601 timestamp.");
      }
      effectiveDelay = Math.round((targetMs - Date.now()) / 1000);
      if (effectiveDelay < 5) {
        throw badRequest("Scheduled send time must be at least 5 seconds in the future.");
      }
      if (effectiveDelay > MAX_SCHEDULE_HORIZON_SECONDS) {
        throw badRequest("Scheduled send time cannot be more than 365 days in the future.");
      }
    }
    const isLongHorizon = effectiveDelay > QUEUE_MAX_DELAY_SECONDS;
    if (!isLongHorizon && !c.env.SCHEDULER_Q && !c.env.MAIL_TIMER_WORKFLOW) {
      throw new AppError(503, "SCHEDULER_UNAVAILABLE", "This server has no scheduler queue configured.");
    }
    const parsed =
      body.kind === "reply"
        ? ScheduledReplyInputSchema.safeParse(body.input)
        : body.kind === "forward"
          ? ScheduledForwardInputSchema.safeParse(body.input)
          : ComposeInputSchema.safeParse(body.input);
    if (!parsed.success) {
      throw badRequest("Validation failed", {
        fieldErrors: z.flattenError(parsed.error as z.ZodError).fieldErrors,
      });
    }
    const { id, sendAt, delaySeconds, longHorizon } = await scheduleSend(
      c.env.DB,
      {
        kind: body.kind,
        workspaceId: ws.id,
        payload: parsed.data as unknown as Record<string, unknown>,
        delaySeconds: effectiveDelay,
        ...(body.sendAt ? { sendAt: body.sendAt } : {}),
        allowLongHorizon: true,
      },
      c.env.MAIL_BUCKET,
    );
    let engine: "queue" | "workflow" | "cron" = "cron";
    try {
      if (!longHorizon && c.env.SCHEDULER_Q) {
        await c.env.SCHEDULER_Q.send({ id }, { delaySeconds: Math.min(Math.max(delaySeconds, 5), QUEUE_MAX_DELAY_SECONDS) });
        engine = "queue";
      } else if (c.env.MAIL_TIMER_WORKFLOW) {
        await c.env.MAIL_TIMER_WORKFLOW.create({
          id: `sched-${id}`,
          params: {
            kind: "scheduled_send",
            targetId: id,
            wakeAt: sendAt,
          },
        });
        engine = "workflow";
      }
    } catch (err) {
      // Remove orphaned WAITING row when immediate enqueue fails so client retries do not double-send.
      await cancelScheduledSend(c.env.DB, id, ws.id, c.env.MAIL_BUCKET).catch(() => false);
      throw err;
    }
    log.info("send_scheduled", { id, actor: actorOf(c).email, sendAt, engine });
    return c.json({ id, sendAt, engine }, 201);
  })

  .get("/api/scheduled", async (c) => {
    try {
      const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
      return c.json({ items: await listWaitingScheduled(c.env.DB, ws.id) });
    } catch (err) {
      throw asApiError(err);
    }
  })

  .post("/api/scheduled/:id/cancel", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const id = c.req.param("id");
    const cancelled = await cancelScheduledSend(c.env.DB, id, ws.id, c.env.MAIL_BUCKET);
    log.info("scheduled_cancelled", { id, cancelled, actor: actorOf(c).email });
    return c.json({ cancelled });
  })

  .get("/api/recipients", async (c) => {
    const { q } = parseQuery(c, RecipientQuerySchema);
    // Contacts the owner kept come first (B10); correspondence history fills the rest.
    const [contacts, history] = await Promise.all([
      listContacts(c.env.DB, q),
      listCorrespondents(c.env.DB, q, 8),
    ]);
    const seen = new Set<string>();
    const items = [
      ...contacts.slice(0, 4).map((ct) => ({ address: ct.address, name: ct.name, lastSeen: ct.updatedAt, outgoing: false, contact: true })),
      ...history.map((h) => ({ ...h, contact: false })),
    ].filter((sug) => {
      const key = sug.address.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return c.json({ items });
  })

  /** One conversation: received and sent mail interleaved, oldest first. */
  .get("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    if (!id) throw notFound("Thread not found");
    const items = await listThread(c.env.DB, id);
    if (items.length === 0) throw notFound("Thread not found");
    return c.json({ id, items });
  });
