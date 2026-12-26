import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { AppError, badRequest, conflict, forbidden, notFound, rateLimited } from "../lib/errors";
import { checkRateLimit, parsePositiveInt } from "../lib/rate-limit";
import { writeMetric } from "../lib/metrics";
import { base64UrlToBytes } from "../lib/util";
import {
  PRIVATE_MAIL_MAX_ACTIVE_PER_WORKSPACE,
  PRIVATE_MAIL_MAX_MESSAGES_PER_INBOX,
  createPrivateMailbox,
  encodePrivateMailCursor,
  getPrivateInbox,
  getPrivateMessage,
  listPrivateInboxes,
  listPrivateMessages,
  privateMailWorkspaceAllowed,
  requestPrivateMailRevoke,
  resolvePrivateMailWorkspace,
  type PrivateMailCursor,
} from "../db/private-mail";
import { actorOf, readJson } from "./_helpers";

const CreateInboxBody = z.object({
  /** Cloudflare zone ID already attached to this workspace and ready for inbound mail. */
  zoneId: z.string().trim().min(1).max(128),
});
const IdParam = z.object({ id: z.string().uuid() });
const MessageParam = z.object({ id: z.string().uuid(), messageId: z.string().uuid() });
const MessageListQuery = z.object({
  limit: z.preprocess((v) => (v === undefined ? undefined : v), z.coerce.number().int().min(1).max(100).optional()),
  cursor: z.string().max(512).optional(),
});

function decodeCursor(value: string | undefined): PrivateMailCursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(value))) as Record<string, unknown>;
    if (
      typeof parsed.receivedAt !== "string" ||
      Number.isNaN(Date.parse(parsed.receivedAt)) ||
      typeof parsed.id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(parsed.id)
    ) {
      throw new Error("bad_cursor");
    }
    return { receivedAt: parsed.receivedAt, id: parsed.id };
  } catch {
    throw badRequest("Invalid private-mail cursor");
  }
}

function safeInbox(
  inbox: {
    id: string;
    address: string;
    created_at: string;
    expires_at: string;
    state: string;
    message_count: number;
  } | null,
) {
  if (!inbox) return null;
  return {
    id: inbox.id,
    address: inbox.address,
    createdAt: inbox.created_at,
    expiresAt: inbox.expires_at,
    state: inbox.state,
    messageCount: inbox.message_count,
  };
}

function safeMessageListItem(message: Awaited<ReturnType<typeof listPrivateMessages>>[number]) {
  return {
    id: message.id,
    sender: message.sender,
    subject: message.subject,
    preview: message.preview,
    receivedAt: message.received_at,
  };
}

export const privateMailRoute = new Hono<AppEnv>()
  .post("/api/private-mail/v1/inboxes", async (c) => {
    const actor = actorOf(c);
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actor);
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();

    const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
    if (idempotencyKey.length < 16 || idempotencyKey.length > 128 || /[\r\n]/.test(idempotencyKey)) {
      throw badRequest("Idempotency-Key must contain 16 to 128 characters.");
    }
    const body = await readJson(c, CreateInboxBody);
    const createLimit = parsePositiveInt(c.env.PRIVATE_MAIL_CREATE_PER_HOUR, 10, 1, 100);
    const rate = await checkRateLimit(c.env.DB, {
      key: `private-mail:create:${workspaceId}`,
      limit: createLimit,
      windowSeconds: 3600,
      failClosed: true,
    });
    if (!rate.allowed) throw rateLimited("Private inbox creation limit reached.", rate.retryAfterSeconds);

    try {
      const result = await createPrivateMailbox(c.env.DB, {
        workspaceId,
        zoneId: body.zoneId,
        idempotencyKey,
      });
      writeMetric(c.env, "private_mail", { outcome: result.created ? "created" : "idempotent_replay" });
      return c.json(
        {
          contractVersion: 1,
          inbox: {
            id: result.mailbox.id,
            address: result.mailbox.address,
            createdAt: result.mailbox.created_at,
            expiresAt: result.mailbox.expires_at,
            ttlSeconds: 600,
            state: result.mailbox.state,
          },
          limits: {
            maxActivePerWorkspace: PRIVATE_MAIL_MAX_ACTIVE_PER_WORKSPACE,
            maxMessagesPerInbox: PRIVATE_MAIL_MAX_MESSAGES_PER_INBOX,
            attachments: "unsupported",
            outbound: "unsupported",
          },
        },
        result.created ? 201 : 200,
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "private_mail_domain_not_owned_or_ready") {
        writeMetric(c.env, "private_mail", { outcome: "rejected", reason: "domain_not_ready" });
        throw notFound("Owned ready domain not found.");
      }
      if (code === "private_mail_active_limit_or_address_collision") {
        writeMetric(c.env, "private_mail", { outcome: "rejected", reason: "active_limit" });
        throw conflict("Active private inbox limit reached; retry with a new idempotency key after expiry.");
      }
      if (code === "private_mail_address_generation_failed") {
        throw new AppError(503, "PRIVATE_MAIL_TEMPORARY_UNAVAILABLE", "Private inbox could not be allocated.");
      }
      throw error;
    }
  })
  .get("/api/private-mail/v1/inboxes", async (c) => {
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actorOf(c));
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();
    const items = await listPrivateInboxes(c.env.DB, workspaceId);
    return c.json({ contractVersion: 1, items: items.map((item) => safeInbox(item)) });
  })
  .get("/api/private-mail/v1/inboxes/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actorOf(c));
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();
    const inbox = await getPrivateInbox(c.env.DB, workspaceId, id);
    if (!inbox) throw notFound("Private inbox not found.");
    return c.json({ contractVersion: 1, inbox: safeInbox(inbox) });
  })
  .get("/api/private-mail/v1/inboxes/:id/messages", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const query = c.req.query();
    const parsed = MessageListQuery.safeParse(query);
    if (!parsed.success) throw badRequest("Invalid message list query", z.flattenError(parsed.error).fieldErrors);
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actorOf(c));
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();
    const inbox = await getPrivateInbox(c.env.DB, workspaceId, id);
    if (!inbox) throw notFound("Private inbox not found.");
    if (inbox.state !== "ACTIVE" || Date.parse(inbox.expires_at) <= Date.now()) {
      throw new AppError(410, "PRIVATE_MAIL_EXPIRED", "Private inbox content is no longer available.");
    }

    const limit = parsed.data.limit ?? 50;
    const cursor = decodeCursor(parsed.data.cursor);
    const rows = await listPrivateMessages(c.env.DB, workspaceId, id, limit + 1, cursor);
    const hasMore = rows.length > limit;
    const visible = rows.slice(0, limit);
    const last = visible.at(-1);
    return c.json({
      contractVersion: 1,
      items: visible.map(safeMessageListItem),
      nextCursor: hasMore && last ? encodePrivateMailCursor({ receivedAt: last.received_at, id: last.id }) : null,
    });
  })
  .get("/api/private-mail/v1/inboxes/:id/messages/:messageId", async (c) => {
    const { id, messageId } = MessageParam.parse({ id: c.req.param("id"), messageId: c.req.param("messageId") });
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actorOf(c));
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();
    const inbox = await getPrivateInbox(c.env.DB, workspaceId, id);
    if (!inbox) throw notFound("Private inbox not found.");
    if (inbox.state !== "ACTIVE" || Date.parse(inbox.expires_at) <= Date.now()) {
      throw new AppError(410, "PRIVATE_MAIL_EXPIRED", "Private inbox content is no longer available.");
    }
    const message = await getPrivateMessage(c.env.DB, workspaceId, id, messageId);
    if (!message) throw notFound("Private message not found.");
    return c.json({
      contractVersion: 1,
      message: {
        id: message.id,
        sender: message.sender,
        subject: message.subject,
        preview: message.preview,
        bodyText: message.body_text,
        receivedAt: message.received_at,
      },
    });
  })
  .delete("/api/private-mail/v1/inboxes/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const workspaceId = await resolvePrivateMailWorkspace(c.env.DB, actorOf(c));
    if (!workspaceId) throw forbidden("A unique owner/admin workspace is required for private mail.");
    if (!privateMailWorkspaceAllowed(c.env, workspaceId)) throw notFound();
    const result = await requestPrivateMailRevoke(c.env.DB, workspaceId, id);
    if (!result.found) throw notFound("Private inbox not found.");
    writeMetric(c.env, "private_mail", { outcome: "revoked" });
    return c.json({
      contractVersion: 1,
      revoked: true,
      state: result.state,
      purge: { state: result.purgeState ?? "PENDING" },
    });
  });
