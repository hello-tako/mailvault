/**
 * The gateway API: what the IMAP/SMTP gateway on the VPS calls. Mounted at /gw/v1/*, outside
 * /api, so neither the Access gate nor the CSRF guard applies — every request is instead
 * HMAC-signed (see gateway/signing.ts), optionally IP-allowlisted, and state-changing requests
 * carry a single-use nonce. Production serves it only on GATEWAY_ORIGIN's hostname (index.ts).
 *
 * Mailbox-scoped calls carry the session (`aliasId` + `passwordId`) the gateway got from
 * /gw/v1/auth, and every one re-checks that the password is still live, so revoking it in
 * Settings cuts a connected device off on its next command.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Env } from "../env";
import { log } from "../lib/logging";
import { AppError } from "../lib/errors";
import { createLabel } from "../db/labels";
import { hubOwners } from "../live/hub";
import {
  authenticateGatewayLogin,
  assertSessionLive,
} from "../gateway/app-passwords";
import {
  MailboxOpError,
  copyOrMove,
  currentChangeSeq,
  expungeDeleted,
  getMessageMetas,
  listUidFlags,
  mailboxStatuses,
  reconcileMailbox,
  resolveMailbox,
  searchMailbox,
  storeFlags,
  type SearchNode,
} from "../gateway/mailbox";
import { verifySignedRequest } from "../gateway/signing";
import { submitRawMessage } from "../gateway/submit";
import {
  IMPORT_MAX_MESSAGE_BYTES,
  LeaseLost,
  claimImportJob,
  finishImportJob,
  importMessage,
  knownMessageIds,
  reportProgress,
} from "../import/jobs";

export const GATEWAY_API_VERSION = "1";
const MAX_JSON = 512 * 1024;

type GwVars = { body: ArrayBuffer; nonce: string };
type GwEnv = { Bindings: Env; Variables: GwVars };
type Ctx = Context<GwEnv>;

/** Paths that change something and so must not be replayable. */
const MUTATING = new Set([
  "/gw/v1/messages/store",
  "/gw/v1/messages/copy",
  "/gw/v1/messages/expunge",
  "/gw/v1/mailbox/create",
  "/gw/v1/submit",
  "/gw/v1/import/claim",
  "/gw/v1/import/progress",
  "/gw/v1/import/message",
  "/gw/v1/import/finish",
]);

function json(c: Ctx, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function fail(c: Ctx, status: number, code: string, message: string): Response {
  return json(c, status, { error: { code, message } });
}

export function allowPurge(env: Env): boolean {
  return (env.GATEWAY_ALLOW_PURGE ?? "").toLowerCase() === "true";
}

function clientIp(req: Request): string | null {
  return req.headers.get("cf-connecting-ip") ?? null;
}

function ipAllowed(env: Env, ip: string | null): boolean {
  const list = (env.GATEWAY_ALLOWED_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return true;
  return ip !== null && list.includes(ip);
}

function parseBody<T extends z.ZodTypeAny>(c: Ctx, schema: T): z.output<T> | Response {
  const bytes = c.get("body");
  if (bytes.byteLength > MAX_JSON) return fail(c, 413, "PAYLOAD_TOO_LARGE", "Body too large");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail(c, 400, "BAD_JSON", "Body must be JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return fail(c, 400, "VALIDATION_ERROR", "Invalid request");
  return parsed.data;
}

const Session = z.object({
  aliasId: z.string().min(1).max(64),
  passwordId: z.string().min(1).max(64),
});
const MailboxKey = z.string().min(1).max(80);
const Uids = z.array(z.number().int().positive()).max(5000);
const WorkerId = z.string().min(1).max(80).regex(/^[A-Za-z0-9._:-]+$/);

const SearchSchema: z.ZodType<SearchNode> = z.lazy(() =>
  z.union([
    z.object({ op: z.literal("all") }),
    z.object({ op: z.literal("none") }),
    z.object({
      op: z.literal("flag"),
      flag: z.enum(["seen", "flagged", "answered", "deleted", "draft"]),
      not: z.boolean().optional(),
    }),
    z.object({ op: z.literal("uid"), ranges: z.array(z.tuple([z.number().int(), z.number().int()])).max(500) }),
    z.object({
      op: z.literal("date"),
      field: z.enum(["internal", "sent"]),
      cmp: z.enum(["before", "on", "since"]),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    z.object({
      op: z.literal("text"),
      field: z.enum(["from", "to", "cc", "bcc", "subject", "body", "text"]),
      value: z.string().max(200),
    }),
    z.object({ op: z.literal("header"), name: z.string().max(80), value: z.string().max(200) }),
    z.object({ op: z.literal("size"), cmp: z.enum(["larger", "smaller"]), n: z.number().int().nonnegative() }),
    z.object({ op: z.literal("not"), node: SearchSchema }),
    z.object({ op: z.literal("or"), a: SearchSchema, b: SearchSchema }),
    z.object({ op: z.literal("and"), nodes: z.array(SearchSchema).max(64) }),
  ]),
) as z.ZodType<SearchNode>;

async function liveSession(c: Ctx, s: { aliasId: string; passwordId: string }, scope: "imap" | "smtp") {
  const live = await assertSessionLive(c.env.DB, s.aliasId, s.passwordId);
  if (!live || !live.scopes.includes(scope)) return null;
  return live;
}

async function mailboxOr404(c: Ctx, key: string) {
  return resolveMailbox(c.env.DB, key);
}

function opError(c: Ctx, err: unknown): Response {
  if (err instanceof MailboxOpError) return fail(c, 409, err.code, err.message);
  throw err;
}

export const gatewayRoute = new Hono<GwEnv>()
  .use("/gw/*", async (c, next) => {
    if (!c.env.GATEWAY_SHARED_SECRET && !c.env.GATEWAY_SHARED_SECRET_NEXT) {
      return fail(c, 503, "GATEWAY_DISABLED", "The IMAP/SMTP gateway is not configured on this deployment");
    }
    const ip = clientIp(c.req.raw);
    if (!ipAllowed(c.env, ip)) {
      log.warn("gateway_ip_rejected", { ip });
      return fail(c, 403, "FORBIDDEN", "Not allowed");
    }
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? new ArrayBuffer(0) : await c.req.arrayBuffer();
    const check = await verifySignedRequest(
      [c.env.GATEWAY_SHARED_SECRET, c.env.GATEWAY_SHARED_SECRET_NEXT],
      c.req.raw,
      body,
    );
    if (!check.ok) {
      log.warn("gateway_signature_rejected", { reason: check.reason, path: c.req.path });
      return fail(c, 401, "BAD_SIGNATURE", "Request signature rejected");
    }
    if (MUTATING.has(c.req.path)) {
      const res = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO gateway_nonces (nonce, expires_at) VALUES (?, ?)`,
      )
        .bind(check.nonce, check.timestamp + 600)
        .run();
      if (Number(res.meta?.changes ?? 0) === 0) return fail(c, 409, "REPLAY", "Nonce already used");
    }
    c.set("body", body);
    c.set("nonce", check.nonce);
    await next();
  })

  .get("/gw/v1/health", async (c) => {
    const seq = await currentChangeSeq(c.env.DB);
    return json(c, 200, { ok: true, version: GATEWAY_API_VERSION, seq, purge: allowPurge(c.env) });
  })

  .get("/gw/v1/changes", async (c) => json(c, 200, { seq: await currentChangeSeq(c.env.DB) }))

  /** A websocket to the owner's MailboxHub: "new-mail" arrives here the moment it is committed. */
  .get("/gw/v1/live", async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return fail(c, 426, "UPGRADE_REQUIRED", "WebSocket upgrade required");
    }
    const hub = c.env.MAILBOX_HUB;
    if (!hub) return fail(c, 503, "NO_HUB", "Live hub unavailable");
    const owner = hubOwners(c.env)[0] ?? "team";
    const stub = hub.get(hub.idFromName(owner));
    return stub.fetch(new Request("https://hub/connect", { headers: { upgrade: "websocket" } }));
  })

  .post("/gw/v1/auth", async (c) => {
    const body = parseBody(
      c,
      z.object({
        username: z.string().min(3).max(320),
        password: z.string().min(1).max(128),
        proto: z.enum(["imap", "smtp"]),
        remoteIp: z.string().max(64).nullable().optional(),
        client: z.string().max(120).nullable().optional(),
      }),
    );
    if (body instanceof Response) return body;
    const result = await authenticateGatewayLogin(c.env.DB, c.env.GATEWAY_PASSWORD_PEPPER, {
      username: body.username,
      password: body.password,
      proto: body.proto,
      remoteIp: body.remoteIp ?? null,
      client: body.client ?? null,
    });
    if (!result.ok) {
      // One answer for every failure on the wire; the reason is for the audit log and fail2ban.
      return json(c, 401, { ok: false, outcome: result.outcome });
    }
    return json(c, 200, { ok: true, identity: result.identity });
  })

  .post("/gw/v1/mailboxes", async (c) => {
    const body = parseBody(c, Session);
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const list = await mailboxStatuses(c.env.DB, body.aliasId);
    return json(c, 200, { mailboxes: list, seq: await currentChangeSeq(c.env.DB) });
  })

  .post("/gw/v1/mailbox/select", async (c) => {
    const body = parseBody(c, Session.extend({ mailbox: MailboxKey, force: z.boolean().optional() }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const mailbox = await mailboxOr404(c, body.mailbox);
    if (!mailbox) return fail(c, 404, "NONEXISTENT", "No such mailbox");
    const seq = await currentChangeSeq(c.env.DB);
    const state = await reconcileMailbox(c.env.DB, body.aliasId, mailbox, { seq, force: body.force });
    const entries = await listUidFlags(c.env.DB, body.aliasId, mailbox.key);
    return json(c, 200, { ...state, name: mailbox.name, specialUse: mailbox.specialUse, seq, entries });
  })

  .post("/gw/v1/mailbox/create", async (c) => {
    const body = parseBody(c, Session.extend({ name: z.string().trim().min(1).max(48) }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    try {
      const label = await createLabel(c.env.DB, { name: body.name, color: "#6366f1" });
      return json(c, 200, { key: `label:${label.id}`, name: `Labels/${label.name}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Cannot create";
      return fail(c, 409, "ALREADYEXISTS", message);
    }
  })

  .post("/gw/v1/messages/meta", async (c) => {
    const body = parseBody(c, Session.extend({ mailbox: MailboxKey, uids: Uids }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const metas = await getMessageMetas(c.env.DB, body.aliasId, body.mailbox, body.uids);
    return json(c, 200, {
      messages: metas.map((m) => ({
        uid: m.uid,
        id: m.messageId,
        size: m.size,
        internalDate: m.internalDate,
        flags: m.flags,
      })),
    });
  })

  .post("/gw/v1/messages/raw", async (c) => {
    const body = parseBody(c, Session.extend({ mailbox: MailboxKey, uid: z.number().int().positive() }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const [meta] = await getMessageMetas(c.env.DB, body.aliasId, body.mailbox, [body.uid]);
    if (!meta) return fail(c, 404, "NONEXISTENT", "No such message");
    const obj = await c.env.MAIL_BUCKET.get(meta.rawKey);
    if (!obj) return fail(c, 404, "RAW_MISSING", "Message content is not available");
    return new Response(obj.body as unknown as ReadableStream, {
      status: 200,
      headers: {
        "content-type": "message/rfc822",
        "cache-control": "no-store",
        "x-mv-size": String(obj.size),
      },
    });
  })

  .post("/gw/v1/messages/store", async (c) => {
    const body = parseBody(
      c,
      Session.extend({
        mailbox: MailboxKey,
        uids: Uids,
        mode: z.enum(["add", "remove", "set"]),
        flags: z.number().int().min(0).max(63),
      }),
    );
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const result = await storeFlags(c.env.DB, body.aliasId, body.mailbox, body.uids, body.mode, body.flags);
    return json(c, 200, { flags: result, seq: await currentChangeSeq(c.env.DB) });
  })

  .post("/gw/v1/messages/copy", async (c) => {
    const body = parseBody(
      c,
      Session.extend({ mailbox: MailboxKey, target: MailboxKey, uids: Uids, move: z.boolean() }),
    );
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const source = await mailboxOr404(c, body.mailbox);
    const target = await mailboxOr404(c, body.target);
    if (!source) return fail(c, 404, "NONEXISTENT", "No such mailbox");
    if (!target) return fail(c, 404, "TRYCREATE", "No such target mailbox");
    try {
      const result = await copyOrMove(c.env.DB, body.aliasId, source, target, body.uids, body.move);
      return json(c, 200, result);
    } catch (err) {
      return opError(c, err);
    }
  })

  .post("/gw/v1/messages/expunge", async (c) => {
    const body = parseBody(c, Session.extend({ mailbox: MailboxKey, uids: Uids.nullable() }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const mailbox = await mailboxOr404(c, body.mailbox);
    if (!mailbox) return fail(c, 404, "NONEXISTENT", "No such mailbox");
    try {
      const result = await expungeDeleted(c.env.DB, body.aliasId, mailbox, body.uids, allowPurge(c.env));
      return json(c, 200, result);
    } catch (err) {
      return opError(c, err);
    }
  })

  .post("/gw/v1/messages/search", async (c) => {
    const body = parseBody(c, Session.extend({ mailbox: MailboxKey, query: SearchSchema }));
    if (body instanceof Response) return body;
    if (!(await liveSession(c, body, "imap"))) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    try {
      const uids = await searchMailbox(c.env.DB, body.aliasId, body.mailbox, body.query);
      return json(c, 200, { uids });
    } catch (err) {
      return opError(c, err);
    }
  })

  /** Body = the message as submitted. Session + envelope ride in the query string (signed). */
  .post("/gw/v1/submit", async (c) => {
    const url = new URL(c.req.url);
    const aliasId = url.searchParams.get("aliasId") ?? "";
    const passwordId = url.searchParams.get("passwordId") ?? "";
    const mailFrom = url.searchParams.get("mailFrom") ?? "";
    const rcptTo = url.searchParams.getAll("rcpt");
    if (!aliasId || !passwordId) return fail(c, 400, "VALIDATION_ERROR", "Missing session");
    if (rcptTo.length === 0 || rcptTo.length > 100) return fail(c, 400, "VALIDATION_ERROR", "Bad recipients");
    const live = await liveSession(c, { aliasId, passwordId }, "smtp");
    if (!live) return fail(c, 401, "SESSION_REVOKED", "Session no longer valid");
    const max = Number(c.env.MAX_MESSAGE_BYTES ?? 20 * 1024 * 1024);
    const raw = c.get("body");
    if (raw.byteLength === 0) return fail(c, 400, "EMPTY", "Empty message");
    if (raw.byteLength > max) return json(c, 413, { ok: false, smtpCode: 552, code: "TOO_LARGE", message: "Message too large" });
    const result = await submitRawMessage(c.env, { aliasId, address: live.address }, { mailFrom, rcptTo }, raw);
    if (!result.ok) {
      log.warn("gateway_submit_refused", { code: result.code });
      return json(c, 422, result);
    }
    return json(c, 200, result);
  })

  // ---- Gmail-exit importer (apps/mail-gateway src/importer). The VPS claims a job, reads the
  // source mailbox read-only and posts messages back; every call renews the lease, and a
  // paused/cancelled job answers 409 STOP so the worker drops it at once.

  .post("/gw/v1/import/claim", async (c) => {
    const body = parseBody(c, z.object({ worker: WorkerId, maxConcurrent: z.number().int().min(1).max(8).optional() }));
    if (body instanceof Response) return body;
    const max = Math.min(body.maxConcurrent ?? 2, Number(c.env.IMPORT_MAX_CONCURRENT ?? 2) || 2);
    const job = await claimImportJob(c.env, body.worker, max);
    return json(c, 200, { job });
  })

  .post("/gw/v1/import/progress", async (c) => {
    const body = parseBody(
      c,
      z.object({
        jobId: z.string().min(1).max(64),
        worker: WorkerId,
        folder: z.string().min(1).max(300).optional(),
        uidvalidity: z.number().int().nonnegative().optional(),
        folderTotal: z.number().int().nonnegative().optional(),
        skippedLarge: z.number().int().nonnegative().max(10_000).optional(),
        skippedDuplicate: z.number().int().nonnegative().max(10_000).optional(),
        failed: z.number().int().nonnegative().max(10_000).optional(),
        lastUid: z.number().int().nonnegative().optional(),
      }),
    );
    if (body instanceof Response) return body;
    try {
      await reportProgress(c.env.DB, body.jobId, body.worker, body);
      return json(c, 200, { ok: true });
    } catch (err) {
      return importStop(c, err);
    }
  })

  .post("/gw/v1/import/known", async (c) => {
    const body = parseBody(
      c,
      z.object({ jobId: z.string().min(1).max(64), worker: WorkerId, messageIds: z.array(z.string().max(998)).max(200) }),
    );
    if (body instanceof Response) return body;
    try {
      return json(c, 200, { known: await knownMessageIds(c.env.DB, body.jobId, body.messageIds) });
    } catch (err) {
      return importStop(c, err);
    }
  })

  /** Body = the raw RFC 822 message. Job + source position ride in the (signed) query string. */
  .post("/gw/v1/import/message", async (c) => {
    const url = new URL(c.req.url);
    const jobId = url.searchParams.get("jobId") ?? "";
    const worker = url.searchParams.get("worker") ?? "";
    const folder = url.searchParams.get("folder") ?? "";
    const uid = Number(url.searchParams.get("uid") ?? "0");
    if (!jobId || !worker || !folder || !Number.isInteger(uid) || uid <= 0) {
      return fail(c, 400, "VALIDATION_ERROR", "Missing job position");
    }
    const raw = new Uint8Array(c.get("body"));
    if (raw.byteLength === 0) return fail(c, 400, "EMPTY", "Empty message");
    if (raw.byteLength > IMPORT_MAX_MESSAGE_BYTES) return fail(c, 413, "TOO_LARGE", "Message too large");
    try {
      const result = await importMessage(
        c.env,
        jobId,
        worker,
        {
          folder,
          uid,
          flags: (url.searchParams.get("flags") ?? "").split(",").filter(Boolean).slice(0, 20),
          internalDate: url.searchParams.get("internalDate"),
          archive: url.searchParams.get("archive") === "1",
        },
        raw,
      );
      return json(c, 200, { result });
    } catch (err) {
      return importStop(c, err);
    }
  })

  .post("/gw/v1/import/finish", async (c) => {
    const body = parseBody(
      c,
      z.object({
        jobId: z.string().min(1).max(64),
        worker: WorkerId,
        outcome: z.enum(["done", "failed", "retry"]),
        errorCode: z.string().max(40).regex(/^[a-z0-9_]+$/).optional(),
        errorDetail: z.string().max(300).optional(),
      }),
    );
    if (body instanceof Response) return body;
    try {
      const status = await finishImportJob(c.env.DB, body.jobId, body.worker, body);
      return json(c, 200, { status });
    } catch (err) {
      return importStop(c, err);
    }
  });

function importStop(c: Ctx, err: unknown): Response {
  if (err instanceof LeaseLost) return json(c, 409, { error: { code: "STOP", message: "Job is no longer yours" }, status: err.status });
  if (err instanceof AppError) return fail(c, err.status, err.code, err.message);
  throw err;
}
