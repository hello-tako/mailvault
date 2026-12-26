import { Hono } from "hono";
import { z } from "zod";
import {
  AuthVerdict,
  BulkMessageAction,
  BulkMessageInputSchema,
  ForwardInputSchema,
  MessageListQuerySchema,
  ReadFlagSchema,
  ReplyInputSchema,
  SnoozeInputSchema,
  paginated,
  parseSearchQuery,
  type BulkMessageResult,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner } from "../auth";
import {
  deletionJobCounts,
  failedDeletionJobs,
  retryDeletionJob,
  requestMessageDeletion,
  requestMessagesDeletion,
} from "../db/deletions";
import {
  emptyTrashMessages,
  findAttachment,
  getAttachmentStorageMap,
  getMessageDetail,
  getMessageRow,
  listMessages,
  markAllRead,
  messageCounters,
  moveMessagesToTrash,
  restoreMessagesFromTrash,
  setFlag,
  setMessageRead,
  setMessagesSpam,
  type FlagColumn,
} from "../db/messages";
import { dismissNudge, listFollowUpNudges } from "../db/nudges";
import { getRsvpForMessage } from "../db/calendar";
import { snoozeMessage, unsnoozeMessage, unsnoozeMessages } from "../db/snooze";
import { bumpMessagesSync } from "../db/sync";
import { AppError, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import {
  forwardMessage,
  resendMessage,
  sendIdempotencyKey,
  sendReply,
} from "../mail/send";
import { embedCidImages } from "../mail/inline-images";
import { decodeBimiSvgBytes, sanitizeBimiSvg } from "../mail/bimi";
import { assertSafePublicHttpsTarget, executeOneClickUnsubscribe } from "../mail/unsubscribe";
import {
  extractInlineInvite,
  readInvite,
  readVCard,
  type CalendarInvite,
  type VCard,
} from "../mail/calendars";
import { sanitizeFilename } from "../lib/filename";
import { getObject } from "../storage/r2";
import { searchMessageIds, semanticEnabled } from "../lib/semantic";
import { stripHtmlToText } from "../mail/preview";
import { sanitizeEmailHtmlAsync } from "../security/sanitize-html";
import { requireIrreversibleStepUp, STEP_UP_HEADER } from "../security/irreversible";
import { translateMessageText } from "../ai/router";
import { resolveWorkspaceAiConfig } from "../db/ai";
import { ensureWorkspaceForActor } from "../db/saas";
import { actorOf, parseQuery, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });
const TranslateBodySchema = z.object({ to: z.enum(["vi", "en", "ja"]) });
const SpamBodySchema = z.object({ isSpam: z.boolean().default(true) });
const NudgesQuerySchema = z.object({
  minHours: z.coerce.number().min(0).max(720).default(0),
  sentDays: z.coerce.number().min(0).max(90).default(3),
  limit: z.coerce.number().int().min(1).max(50).default(15),
});
const AttachmentParam = z.object({ messageId: z.string().min(1), attachmentId: z.string().min(1) });

/** `receivedAt|id` → the pair, or undefined when the client sent something unusable. */
function parseCursor(raw: string | undefined): { receivedAt: string; id: string } | undefined {
  if (!raw) return undefined;
  const idx = raw.lastIndexOf("|");
  if (idx <= 0) return undefined;
  const receivedAt = raw.slice(0, idx);
  const id = raw.slice(idx + 1);
  if (!id || Number.isNaN(Date.parse(receivedAt))) return undefined;
  return { receivedAt, id };
}

/**
 * Which column each bulk flag action moves, and to what. `delete` is absent because it is
 * not a flag; it is handled on its own path. Totaling the two coverage sets is what makes
 * adding a seventh action a compile error rather than a runtime `undefined`.
 */
type BulkFlagAction = Exclude<
  BulkMessageAction,
  | typeof BulkMessageAction.Delete
  | typeof BulkMessageAction.Trash
  | typeof BulkMessageAction.Untrash
  | typeof BulkMessageAction.Spam
  | typeof BulkMessageAction.NotSpam
  | typeof BulkMessageAction.Unsnooze
>;

const FLAG_ACTIONS: Record<BulkFlagAction, [FlagColumn, 0 | 1]> = {
  [BulkMessageAction.Read]: ["is_read", 1],
  [BulkMessageAction.Unread]: ["is_read", 0],
  [BulkMessageAction.Star]: ["starred", 1],
  [BulkMessageAction.Unstar]: ["starred", 0],
  [BulkMessageAction.Archive]: ["archived", 1],
  [BulkMessageAction.Unarchive]: ["archived", 0],
};

/** Shape persisted by the inbound parser at parsed/{messageId}.json (section 12). */
interface ParsedEmail {
  text: string | null;
  html: string | null;
  degraded?: boolean;
}

async function readParsed(bucket: R2Bucket, key: string | null): Promise<ParsedEmail | null> {
  if (!key) return null;
  const obj = await getObject(bucket, key);
  if (!obj) return null;
  try {
    return (await obj.json()) as ParsedEmail;
  } catch {
    return null;
  }
}

export const messagesRoute = new Hono<AppEnv>()
  .get("/api/messages", async (c) => {
    const query = parseQuery(c, MessageListQuerySchema);
    // Only the owner's opt-in turns a search into an embedding request; a client cannot
    // ask for semantic ids directly.
    const semanticText = query.q ? parseSearchQuery(query.q).text.trim() : "";
    const semanticIds =
      semanticText && (await semanticEnabled(c.env.DB))
        ? await searchMessageIds(c.env, semanticText)
        : [];
    const { items, total } = await listMessages(c.env.DB, { ...query, semanticIds, before: parseCursor(query.before) });
    // A cursor the client can follow exists only for the plain list — a search reorders
    // rows by rank and a threaded view partitions them, so there they page by offset.
    const last = items[items.length - 1];
    const nextCursor =
      !query.q && !query.threaded && last && items.length === query.limit ? `${last.receivedAt}|${last.id}` : null;
    return c.json({ ...paginated(items, { limit: query.limit, offset: query.offset, total }), nextCursor });
  })

  .get("/api/deletions", async (c) =>
    c.json({ jobs: await deletionJobCounts(c.env.DB), failed: await failedDeletionJobs(c.env.DB) }),
  )

  .post("/api/deletions/:id/retry", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const result = await retryDeletionJob(c.env.DB, id);
    if (!result.found) throw notFound("Deletion job not found");
    log.info("deletion_job_retry_requested", { actor: actorOf(c).email, jobId: id });
    return c.json({ id, state: result.state }, 202);
  })

  /**
   * Tab and mailbox badges.
   *
   * Mounted above `/api/messages/:id` on purpose: Hono matches in registration order, and a
   * route registered later would be shadowed by the id param. Message ids are generated, so
   * nothing can actually be called "counters" — but the order is what makes that true rather
   * than a comment nobody enforces.
   */
  .get("/api/messages/counters", async (c) => {
    const domainId = c.req.query("domainId") || undefined;
    const aliasId = c.req.query("aliasId") || undefined;
    return c.json(await messageCounters(c.env.DB, domainId, aliasId));
  })

  /** Phase 3: Follow-up Nudges (mounted above `/api/messages/:id` to avoid route shadowing). */
  .get("/api/messages/nudges", async (c) => {
    const query = parseQuery(c, NudgesQuerySchema);
    const items = await listFollowUpNudges(c.env.DB, {
      minInboundHours: query.minHours,
      minOutboundDays: query.sentDays,
      limit: query.limit,
    });
    return c.json({ items });
  })

  /** Phase 3: Permanently empty all messages in 30-day Trash (irreversible, passkey-gated). */
  .post("/api/messages/trash/empty", async (c) => {
    await requireIrreversibleStepUp(
      c.env.DB,
      c.req.header(STEP_UP_HEADER),
      "message.empty-trash",
    );
    const { queued, hasMore } = await emptyTrashMessages(c.env.DB);
    log.info("messages_trash_emptied", { actor: actorOf(c).email, count: queued, hasMore });
    return c.json({ removed: queued, queued, hasMore });
  })

  /**
   * Apply one action to a selection.
   *
   * Everything except `delete` is reversible (flags, 30-day Trash, or Spam/Quarantine), while
   * permanent `delete` requires passkey step-up confirmation.
   */
  .post("/api/messages/bulk", async (c) => {
    const { ids, action } = await readJson(c, BulkMessageInputSchema);
    if (action === BulkMessageAction.Delete) {
      await requireIrreversibleStepUp(
        c.env.DB,
        c.req.header(STEP_UP_HEADER),
        "message.bulk-delete",
      );
      const accepted = await requestMessagesDeletion(c.env.DB, ids);
      if (accepted > 0) {
        await bumpMessagesSync(c.env.DB, ids, "delete").catch(() => undefined);
      }
      log.info("messages_bulk_deletion_queued", { actor: actorOf(c).email, count: accepted });
      return c.json({
        action,
        affected: accepted,
        r2ObjectsRemoved: 0,
      } satisfies BulkMessageResult);
    }
    if (action === BulkMessageAction.Trash) {
      const affected = await moveMessagesToTrash(c.env.DB, ids);
      log.info("messages_bulk_trash", { actor: actorOf(c).email, count: affected });
      return c.json({ action, affected, r2ObjectsRemoved: 0 } satisfies BulkMessageResult);
    }
    if (action === BulkMessageAction.Untrash) {
      const affected = await restoreMessagesFromTrash(c.env.DB, ids);
      log.info("messages_bulk_untrash", { actor: actorOf(c).email, count: affected });
      return c.json({ action, affected, r2ObjectsRemoved: 0 } satisfies BulkMessageResult);
    }
    if (action === BulkMessageAction.Spam || action === BulkMessageAction.NotSpam) {
      const isSpam = action === BulkMessageAction.Spam;
      const affected = await setMessagesSpam(c.env.DB, ids, isSpam);
      log.info("messages_bulk_spam", { actor: actorOf(c).email, isSpam, count: affected });
      return c.json({ action, affected, r2ObjectsRemoved: 0 } satisfies BulkMessageResult);
    }
    if (action === BulkMessageAction.Unsnooze) {
      const affected = await unsnoozeMessages(c.env.DB, ids);
      log.info("messages_bulk_unsnooze", { actor: actorOf(c).email, count: affected });
      return c.json({ action, affected, r2ObjectsRemoved: 0 } satisfies BulkMessageResult);
    }
    const [column, value] = FLAG_ACTIONS[action];
    const affected = await setFlag(c.env.DB, ids, column, value);
    log.info("messages_bulk_flag", { actor: actorOf(c).email, action, count: affected });
    return c.json({ action, affected, r2ObjectsRemoved: 0 } satisfies BulkMessageResult);
  })

  /**
   * Detail view. Bodies come from private R2 parsed content, never from a public
   * source. HTML is server-side sanitized (section 19) and the browser still renders
   * it only inside a sandboxed iframe. Remote images stay blocked unless the owner
   * explicitly asks via ?remoteImages=1.
   */
  .get("/api/messages/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");

    const { parsedR2Key, ...body } = detail;
    const parsed = await readParsed(c.env.MAIL_BUCKET, parsedR2Key);
    const allowRemote = ["1", "true"].includes((c.req.query("remoteImages") ?? "").toLowerCase());

    // Inline images resolve server-side into data URLs (C2): the sanitizer keeps cid:
    // references, and each becomes the pixels of the attachment it names — no network, so
    // remote tracking images stay blocked exactly as before.
    let htmlBody = parsed?.html
      ? await sanitizeEmailHtmlAsync(parsed.html, { allowRemoteImages: allowRemote, keepCidImages: true })
      : null;
    const hasCid = Boolean(htmlBody?.includes("cid:"));
    const neededAttachmentIds = hasCid
      ? detail.attachments.map((att) => att.id)
      : detail.attachments
          .filter(
            (att) =>
              att.contentType.startsWith("text/calendar") ||
              /\.ics$/i.test(att.filename) ||
              att.contentType.startsWith("text/vcard") ||
              /\.vcf$/i.test(att.filename),
          )
          .map((att) => att.id);
    const attachmentStorage =
      neededAttachmentIds.length > 0
        ? await getAttachmentStorageMap(c.env.DB, neededAttachmentIds)
        : new Map<string, { r2Key: string; size: number }>();

    if (hasCid && htmlBody) {
      htmlBody = await embedCidImages(
        htmlBody,
        detail.attachments,
        c.env.MAIL_BUCKET,
        async (attachmentId) => attachmentStorage.get(attachmentId)?.r2Key ?? null,
      );
    }

    // Attachments a mailbox can read by itself (C9): an invite and a contact card, parsed
    // out of their files when they are small — the download stays the source of truth.
    let calendar: CalendarInvite | null = null;
    let vcard: VCard | null = null;
    for (const att of detail.attachments) {
      if (calendar && vcard) break;
      const isIcs = (att.contentType.startsWith("text/calendar") || /\.ics$/i.test(att.filename)) && !calendar;
      const isVcf = (att.contentType.startsWith("text/vcard") || /\.vcf$/i.test(att.filename)) && !vcard;
      if (!isIcs && !isVcf) continue;
      const row = attachmentStorage.get(att.id);
      if (!row) continue;
      if (isIcs) calendar = await readInvite(c.env.MAIL_BUCKET, row.r2Key, row.size);
      else if (isVcf) vcard = await readVCard(c.env.MAIL_BUCKET, row.r2Key, row.size);
    }
    if (!calendar && (parsed?.text || parsed?.html)) {
      const inlineInvite = await extractInlineInvite({ text: parsed.text, html: parsed.html });
      if (inlineInvite) {
        const { dtStartRaw: _s, dtEndRaw: _e, ...pub } = inlineInvite;
        calendar = pub;
      }
    }
    if (calendar) {
      const rsvp = await getRsvpForMessage(c.env.DB, id).catch(() => null);
      if (rsvp) calendar = { ...calendar, rsvpStatus: rsvp.status };
    }

    return c.json({
      ...body,
      textBody: parsed?.text ?? null,
      htmlBody,
      parseDegraded: body.parseDegraded || parsed?.degraded === true,
      calendar,
      vcard,
    });
  })

  /** Read a message in the owner's own language (C11). The translation is made on demand,
   * returned to this reader only, and never stored: the vault keeps what arrived. */
  .post("/api/messages/:id/translate", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { to } = await readJson(c, TranslateBodySchema);
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const aiCfg = await resolveWorkspaceAiConfig(c.env, ws.id, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    if (!aiCfg.workersAiAvailable && !aiCfg.fptApiKey) {
      throw new AppError(503, "AI_UNAVAILABLE", "This server has no Workers AI or FPT AI Factory binding configured.");
    }
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");
    const parsed = await readParsed(c.env.MAIL_BUCKET, detail.parsedR2Key);
    const plainFallback = parsed?.text?.trim()
      ? parsed.text
      : parsed?.html
        ? stripHtmlToText(parsed.html)
        : "";
    const source = plainFallback.slice(0, 20_000).trim();
    if (!source) throw new AppError(400, "NOTHING_TO_TRANSLATE", "This message has no readable text.");
    const outcome = await translateMessageText(c.env, aiCfg, { source, to });
    return c.json({ to, text: outcome.data, provider: outcome.provider, model: outcome.model });
  })

  /** Server-side RFC 8058 One-Click Unsubscribe (`List-Unsubscribe=One-Click`), gated on TRUSTED auth. */
  .post("/api/messages/:id/unsubscribe", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");
    const outcome = await executeOneClickUnsubscribe(c.env.DB, detail);
    log.info("message_one_click_unsubscribed", {
      actor: actorOf(c).email,
      messageId: id,
      upstreamStatus: outcome.upstreamStatus,
    });
    return c.json(outcome);
  })

  /** Privacy-preserving same-origin proxy for verified BIMI SVG Tiny PS brand avatars. */
  .get("/api/messages/:id/bimi-logo", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const row = await getMessageRow(c.env.DB, id);
    if (!row || row.auth_verdict !== AuthVerdict.Trusted || !row.bimi_logo_url) {
      throw notFound("Verified BIMI logo not available");
    }
    const target = new URL(row.bimi_logo_url);
    assertSafePublicHttpsTarget(target);
    const upstream = await fetch(target.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "image/svg+xml" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!upstream.ok) {
      throw new AppError(502, "BIMI_FETCH_FAILED", "Could not fetch BIMI SVG logo.");
    }
    const maxBimiBytes = 64 * 1024;
    const declaredLen = Number(upstream.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > maxBimiBytes) {
      throw new AppError(502, "BIMI_TOO_LARGE", "Upstream BIMI SVG exceeds 64 KiB limit.");
    }
    let rawBytes: Uint8Array;
    if (upstream.body) {
      const reader = upstream.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBimiBytes) {
            await reader.cancel().catch(() => undefined);
            throw new AppError(502, "BIMI_TOO_LARGE", "Upstream BIMI SVG exceeds 64 KiB limit.");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      rawBytes = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) {
        rawBytes.set(ch, off);
        off += ch.byteLength;
      }
    } else {
      rawBytes = new Uint8Array(await upstream.arrayBuffer());
      if (rawBytes.byteLength > maxBimiBytes) {
        throw new AppError(502, "BIMI_TOO_LARGE", "Upstream BIMI SVG exceeds 64 KiB limit.");
      }
    }
    const rawSvg = await decodeBimiSvgBytes(rawBytes, {
      pathname: target.pathname,
      contentEncoding: upstream.headers.get("content-encoding"),
    });
    const safeSvg = sanitizeBimiSvg(rawSvg);
    if (!safeSvg) {
      throw new AppError(502, "BIMI_INVALID_SVG", "Upstream BIMI file is not a valid safe SVG.");
    }
    return new Response(safeSvg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  })

  /** Mark everything the current list would show as unread, read (C5). */
  .post("/api/messages/read-all", async (c) => {
    const parsed = parseQuery(c, MessageListQuerySchema);
    const { direction: _direction, threaded: _threaded, before: _before, ...query } = parsed;
    const changed = await markAllRead(c.env.DB, { ...query, limit: 0, offset: 0 });
    log.info("messages_marked_all_read", { actor: actorOf(c).email, changed });
    return c.json({ changed });
  })

  .patch("/api/messages/:id/read", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { isRead } = await readJson(c, ReadFlagSchema);
    const changed = await setMessageRead(c.env.DB, id, isRead);
    if (changed === 0 && !(await getMessageRow(c.env.DB, id))) throw notFound("Message not found");
    return c.json({ id, isRead });
  })

  /** Phase 3: Move single message to 30-day reversible Trash. */
  .post("/api/messages/:id/trash", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    if (!(await getMessageRow(c.env.DB, id))) throw notFound("Message not found");
    const affected = await moveMessagesToTrash(c.env.DB, [id]);
    log.info("message_trashed", { actor: actorOf(c).email, messageId: id, affected });
    return c.json({ id, trashed: true, affected });
  })

  /** Phase 3: Instant Undo / Restore single message from Trash. */
  .post("/api/messages/:id/restore", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    if (!(await getMessageRow(c.env.DB, id))) throw notFound("Message not found");
    const affected = await restoreMessagesFromTrash(c.env.DB, [id]);
    log.info("message_restored", { actor: actorOf(c).email, messageId: id, affected });
    return c.json({ id, restored: true, affected });
  })

  /** Phase 3: Mark or unmark a message as Spam / Quarantine. */
  .post("/api/messages/:id/spam", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    if (!(await getMessageRow(c.env.DB, id))) throw notFound("Message not found");
    const { isSpam } = await readJson(c, SpamBodySchema);
    const affected = await setMessagesSpam(c.env.DB, [id], isSpam);
    log.info("message_spam_updated", { actor: actorOf(c).email, messageId: id, isSpam, affected });
    return c.json({ id, isSpam, affected });
  })

  /** Phase 3: Snooze a message until a future timestamp (up to 365 days). */
  .post("/api/messages/:id/snooze", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { until } = await readJson(c, SnoozeInputSchema);
    const outcome = await snoozeMessage(c.env.DB, id, until, c.env);
    log.info("message_snoozed", { actor: actorOf(c).email, messageId: id, until: outcome.snoozedUntil });
    return c.json(outcome);
  })

  /** Phase 3: Cancel an active snooze immediately. */
  .delete("/api/messages/:id/snooze", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    if (!(await getMessageRow(c.env.DB, id))) throw notFound("Message not found");
    const unsnoozed = await unsnoozeMessage(c.env.DB, id);
    log.info("message_unsnoozed", { actor: actorOf(c).email, messageId: id, unsnoozed });
    return c.json({ id, unsnoozed });
  })

  /** Phase 3: Dismiss a follow-up nudge for this message. */
  .post("/api/messages/:id/nudge/dismiss", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const dismissed = await dismissNudge(c.env.DB, id);
    if (!dismissed) throw notFound("Message not found");
    log.info("message_nudge_dismissed", { actor: actorOf(c).email, messageId: id });
    return c.json({ id, dismissed: true });
  })

  /**
   * Answer this message from the alias it arrived on. Who receives it is taken from the
   * stored headers, never from the request — see `sendReply`.
   */
  .post("/api/messages/:id/reply", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const input = await readJson(c, ReplyInputSchema, 25 * 1024 * 1024);
    const result = await sendReply(
      id,
      { ...input, workspaceId: ws.id, idempotencyKey: sendIdempotencyKey(c.req.header("Idempotency-Key")) },
      c.env,
      c.env.DB,
      c.env.MAIL_BUCKET,
    );
    if (!result.ok) {
      log.warn("reply_refused", { messageId: id, code: result.code });
      throw new AppError(400, result.code, result.message);
    }
    log.info("reply_sent", { messageId: id, replyId: result.outcome.id, actor: actorOf(c).email });
    return c.json(result.outcome, 201);
  })

  /** Hand one stored message to somebody new (B2): an intro plus the original, inlined or
   * attached as the untouched .eml. Recipients are the owner's choice, as in any compose. */
  .post("/api/messages/:id/forward", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const input = await readJson(c, ForwardInputSchema, 25 * 1024 * 1024);
    const result = await forwardMessage(
      id,
      { ...input, workspaceId: ws.id, idempotencyKey: sendIdempotencyKey(c.req.header("Idempotency-Key")) },
      c.env,
      c.env.DB,
      c.env.MAIL_BUCKET,
    );
    if (!result.ok) {
      log.warn("forward_refused", { messageId: id, code: result.code });
      throw new AppError(400, result.code, result.message);
    }
    log.info("forward_sent", { messageId: id, forwardId: result.outcome.id, actor: actorOf(c).email });
    return c.json(result.outcome, 201);
  })

  /**
   * Send a failed message again (B5): a new row in the same thread with the same body and
   * files, re-read from the vault. Only a delivery that actually failed is accepted.
   */
  .post("/api/messages/:id/resend", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const result = await resendMessage(
      id,
      c.env,
      c.env.DB,
      c.env.MAIL_BUCKET,
      c.req.header("Idempotency-Key") ? sendIdempotencyKey(c.req.header("Idempotency-Key")) : undefined,
    );
    if (!result.ok) {
      log.warn("resend_refused", { messageId: id, code: result.code });
      throw new AppError(400, result.code, result.message);
    }
    log.info("resend_sent", { messageId: id, againId: result.outcome.id, actor: actorOf(c).email });
    return c.json(result.outcome, 201);
  })

  /** Cleanup runs from durable deletion jobs; pending mail is hidden until cleanup completes. */
  .delete("/api/messages/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    await requireIrreversibleStepUp(c.env.DB, c.req.header(STEP_UP_HEADER), "message.delete");
    const result = await requestMessageDeletion(c.env.DB, id);
    if (!result.found) throw notFound("Message not found");
    await bumpMessagesSync(c.env.DB, [id], "delete").catch(() => undefined);
    log.info("message_deletion_queued", {
      actor: actorOf(c).email,
      messageId: id,
      state: result.state,
    });
    return c.json(
      { deleted: result.state === "DONE", state: result.state },
      result.state === "DONE" ? 200 : 202,
    );
  })

  /**
   * The original bytes exactly as they arrived — for archiving a message outside the
   * vault, or moving it to another mail system. The stored raw object is the source the
   * parsed view was derived from, so what downloads is what was delivered, not a rebuild.
   */
  .get("/api/messages/:id/raw", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const row = await getMessageRow(c.env.DB, id);
    if (!row) throw notFound("Message not found");
    const obj = await getObject(c.env.MAIL_BUCKET, row.raw_r2_key);
    if (!obj) throw notFound("The original message is no longer in storage");
    const base =
      (row.subject ?? "message")
        .normalize("NFKD")
        .replace(/[^\w\s.-]+/g, "")
        .trim()
        .slice(0, 60) || "message";
    return new Response(obj.body, {
      headers: {
        "content-type": "message/rfc822",
        "content-disposition": `attachment; filename="${base}.eml"`,
        "content-length": String(obj.size),
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  })

  /**
   * Authenticated attachment download (section 20/43). Ownership is enforced by the
   * message+attachment FK lookup; the object streams from the private bucket with a
   * safe filename, strict sandboxed CSP, and a raster-only inline allowlist so SVGs or
   * scripts can never execute on the app's origin.
   */
  .get("/api/messages/:messageId/attachments/:attachmentId", async (c) => {
    const { messageId, attachmentId } = AttachmentParam.parse({
      messageId: c.req.param("messageId"),
      attachmentId: c.req.param("attachmentId"),
    });
    const att = await findAttachment(c.env.DB, messageId, attachmentId);
    if (!att) throw notFound("Attachment not found");
    const obj = await getObject(c.env.MAIL_BUCKET, att.r2_key);
    if (!obj) throw notFound("Attachment content unavailable");

    const safeName = sanitizeFilename(att.safe_filename || att.filename);
    const baseType = (att.content_type || "application/octet-stream")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const SAFE_INLINE_RASTER = new Set([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/avif",
    ]);
    const wantInline =
      ["1", "true"].includes((c.req.query("inline") ?? "").toLowerCase()) &&
      SAFE_INLINE_RASTER.has(baseType);
    const executableMime =
      /(?:javascript|ecmascript|html|svg|xml|xhtml)/i.test(baseType);
    const servedType = wantInline
      ? baseType
      : executableMime
        ? "application/octet-stream"
        : att.content_type || "application/octet-stream";
    const headers = new Headers({
      "Content-Type": servedType,
      "Content-Disposition": `${wantInline ? "inline" : "attachment"}; filename="${safeName.replace(/"/g, "")}"`,
      "Content-Length": String(obj.size),
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    return new Response(obj.body, { status: 200, headers });
  });
