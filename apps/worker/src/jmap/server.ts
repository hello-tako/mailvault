import type { CreateJmapTokenInput, JmapTokenSummary } from "@mailvault/shared";
import type { Env } from "../env";
import { listLabels } from "../db/labels";
import {
  getMessageDetail,
  listMessages,
  messageCounters,
  moveMessagesToTrash,
  restoreMessagesFromTrash,
  setFlag,
  setMessagesSpam,
} from "../db/messages";
import { getDeltaSync } from "../db/sync";
import { newId, nowIso, randomToken, sha256Hex } from "../lib/util";
import { sendOutbound } from "../mail/send";
import { getObject } from "../storage/r2";

export const JMAP_CORE = "urn:ietf:params:jmap:core";
export const JMAP_MAIL = "urn:ietf:params:jmap:mail";
export const JMAP_SUBMISSION = "urn:ietf:params:jmap:submission";

export interface JmapRequestBody {
  using?: string[];
  methodCalls: Array<[string, Record<string, unknown>, string]>;
}

export interface JmapResponseBody {
  methodResponses: Array<[string, Record<string, unknown>, string]>;
  sessionState: string;
}

interface JmapTokenRow {
  id: string;
  workspace_id: string;
  owner_email: string;
  label: string;
  token_hint: string;
  scopes: string;
  last_used_at: string | null;
  created_at: string;
}

export async function createJmapToken(
  db: D1Database,
  workspaceId: string,
  ownerEmail: string,
  input: CreateJmapTokenInput,
): Promise<{ token: string; summary: JmapTokenSummary }> {
  const rawToken = `mv_jmap_${randomToken(24)}`;
  const hash = await sha256Hex(rawToken);
  const hint = `${rawToken.slice(0, 12)}...${rawToken.slice(-4)}`;
  const id = newId();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO jmap_tokens (id, workspace_id, owner_email, label, token_hash, token_hint, scopes, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(id, workspaceId, ownerEmail.toLowerCase(), input.label.trim(), hash, hint, input.scopes, now)
    .run();
  return {
    token: rawToken,
    summary: {
      id,
      label: input.label.trim(),
      ownerEmail: ownerEmail.toLowerCase(),
      tokenHint: hint,
      scopes: input.scopes,
      lastUsedAt: null,
      createdAt: now,
    },
  };
}

export async function listJmapTokens(
  db: D1Database,
  workspaceId: string,
  ownerEmailFilter?: string,
): Promise<JmapTokenSummary[]> {
  const stmt = ownerEmailFilter
    ? db
        .prepare(
          `SELECT id, workspace_id, owner_email, label, token_hint, scopes, last_used_at, created_at
             FROM jmap_tokens
            WHERE workspace_id = ?1 AND owner_email = ?2 AND revoked_at IS NULL
            ORDER BY created_at DESC`,
        )
        .bind(workspaceId, ownerEmailFilter.toLowerCase())
    : db
        .prepare(
          `SELECT id, workspace_id, owner_email, label, token_hint, scopes, last_used_at, created_at
             FROM jmap_tokens
            WHERE workspace_id = ?1 AND revoked_at IS NULL
            ORDER BY created_at DESC`,
        )
        .bind(workspaceId);
  const { results } = await stmt.all<JmapTokenRow>();
  return (results ?? []).map((r) => ({
    id: r.id,
    label: r.label,
    ownerEmail: r.owner_email,
    tokenHint: r.token_hint,
    scopes: r.scopes,
    lastUsedAt: r.last_used_at,
    createdAt: r.created_at,
  }));
}

export async function revokeJmapToken(
  db: D1Database,
  workspaceId: string,
  tokenId: string,
  ownerEmailFilter?: string,
): Promise<boolean> {
  const res = ownerEmailFilter
    ? await db
        .prepare(
          `UPDATE jmap_tokens SET revoked_at = ?3
            WHERE id = ?1 AND workspace_id = ?2 AND owner_email = ?4 AND revoked_at IS NULL`,
        )
        .bind(tokenId, workspaceId, nowIso(), ownerEmailFilter.toLowerCase())
        .run()
    : await db
        .prepare(
          `UPDATE jmap_tokens SET revoked_at = ?3
            WHERE id = ?1 AND workspace_id = ?2 AND revoked_at IS NULL`,
        )
        .bind(tokenId, workspaceId, nowIso())
        .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function authenticateJmapBearer(
  db: D1Database,
  authHeader: string | undefined,
): Promise<{ workspaceId: string; ownerEmail: string; scopes: string } | null> {
  if (!authHeader) return null;
  const match = /^Bearer\s+(mv_jmap_[A-Za-z0-9_-]+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const hash = await sha256Hex(match[1]!);
  const row = await db
    .prepare(
      `SELECT id, workspace_id, owner_email, scopes
         FROM jmap_tokens
        WHERE token_hash = ?1 AND revoked_at IS NULL
        LIMIT 1`,
    )
    .bind(hash)
    .first<{ id: string; workspace_id: string; owner_email: string; scopes: string }>();
  if (!row) return null;
  await db
    .prepare(`UPDATE jmap_tokens SET last_used_at = ?2 WHERE id = ?1`)
    .bind(row.id, nowIso())
    .run()
    .catch(() => undefined);
  return { workspaceId: row.workspace_id, ownerEmail: row.owner_email, scopes: row.scopes };
}

export async function buildJmapSession(
  env: Env,
  origin: string,
  accountId: string,
  username: string,
): Promise<Record<string, unknown>> {
  const head = await env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM sync_log`)
    .first<{ s: number }>()
    .catch(() => ({ s: 0 }));
  const state = String(head?.s ?? 0);
  const base = origin.replace(/\/+$/, "");
  return {
    capabilities: {
      [JMAP_CORE]: {
        maxSizeUpload: 25 * 1024 * 1024,
        maxConcurrentUpload: 4,
        maxSizeRequest: 10 * 1024 * 1024,
        maxConcurrentRequests: 8,
        maxCallsInRequest: 16,
        maxObjectsInGet: 200,
        maxObjectsInSet: 100,
        collationAlgorithms: ["i;unicode-casemap"],
      },
      [JMAP_MAIL]: {
        maxMailboxesPerEmail: null,
        maxMailboxDepth: 4,
        maxSizeMailboxName: 64,
        maxSizeAttachmentsPerEmail: 25 * 1024 * 1024,
        emailQuerySortOptions: ["receivedAt", "size"],
        mayCreateTopLevelMailbox: false,
      },
      [JMAP_SUBMISSION]: {
        maxDelayedSend: 365 * 86_400,
        submissionExtensions: {},
      },
    },
    accounts: {
      [accountId]: {
        name: username,
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: {
          [JMAP_CORE]: {},
          [JMAP_MAIL]: {},
          [JMAP_SUBMISSION]: {},
        },
      },
    },
    primaryAccounts: {
      [JMAP_CORE]: accountId,
      [JMAP_MAIL]: accountId,
      [JMAP_SUBMISSION]: accountId,
    },
    username,
    apiUrl: `${base}/api/jmap`,
    downloadUrl: `${base}/api/messages/{blobId}/raw`,
    uploadUrl: `${base}/api/attachments/stage`,
    eventSourceUrl: `${base}/api/live`,
    state,
  };
}

function parseAddressHeader(raw: string | null | undefined): Array<{ name: string | null; email: string }> {
  if (!raw) return [];
  const out: Array<{ name: string | null; email: string }> = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const angle = /^(.*)<\s*([^<>\s]+@[^<>\s]+)\s*>$/.exec(trimmed);
    if (angle) {
      const name = angle[1]!.replace(/^["']|["']$/g, "").trim() || null;
      out.push({ name, email: angle[2]!.trim().toLowerCase() });
    } else if (trimmed.includes("@")) {
      out.push({ name: null, email: trimmed.toLowerCase() });
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * RFC 8620 / RFC 8621 JMAP Method Dispatcher supporting:
 * `Mailbox/get`, `Email/query`, `Email/get`, `Email/changes`, `Email/set`, `EmailSubmission/set`.
 */
export async function executeJmapRequest(
  env: Env,
  accountId: string,
  body: JmapRequestBody,
  grantedScopes: ReadonlySet<string> = new Set(["mail:read", "mail:write", "mail:send"]),
): Promise<JmapResponseBody> {
  const head = await env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM sync_log`)
    .first<{ s: number }>()
    .catch(() => ({ s: 0 }));
  const state = String(head?.s ?? 0);
  const responses: Array<[string, Record<string, unknown>, string]> = [];
  const calls = Array.isArray(body.methodCalls) ? body.methodCalls.slice(0, 16) : [];

  for (const rawCall of calls) {
    if (!Array.isArray(rawCall) || rawCall.length !== 3) {
      const fallbackId = Array.isArray(rawCall) && typeof rawCall[2] === "string" ? rawCall[2] : "";
      responses.push([
        "error",
        { type: "invalidArguments", description: "Each methodCall must be a [method, args, callId] tuple." },
        fallbackId,
      ]);
      continue;
    }
    const [rawMethod, rawArgs, rawCallId] = rawCall as [unknown, unknown, unknown];
    const callId = typeof rawCallId === "string" ? rawCallId : "";
    if (typeof rawMethod !== "string" || !rawMethod || typeof rawCallId !== "string" || !isPlainObject(rawArgs)) {
      responses.push([
        "error",
        { type: "invalidArguments", description: "methodCall must contain a method name, object arguments, and string callId." },
        callId,
      ]);
      continue;
    }
    const method = rawMethod;
    const args = rawArgs;
    if (args.accountId !== undefined && typeof args.accountId !== "string") {
      responses.push([
        "error",
        { type: "invalidArguments", description: "accountId must be a string." },
        callId,
      ]);
      continue;
    }
    const reqAccount = typeof args.accountId === "string" ? args.accountId : accountId;
    if (reqAccount !== accountId) {
      responses.push(["error", { type: "accountNotFound", description: "Account mismatch" }, callId]);
      continue;
    }

    const neededScope =
      method === "EmailSubmission/set"
        ? "mail:send"
        : method === "Email/set"
          ? "mail:write"
          : "mail:read";
    if (!grantedScopes.has(neededScope)) {
      responses.push([
        "error",
        { type: "forbidden", description: `Missing required JMAP scope: ${neededScope}` },
        callId,
      ]);
      continue;
    }

    if (method === "Mailbox/get") {
      if (args.ids !== undefined && args.ids !== null && !Array.isArray(args.ids)) {
        responses.push(["error", { type: "invalidArguments", description: "ids must be an array or null." }, callId]);
        continue;
      }
      const [counters, labels] = await Promise.all([
        messageCounters(env.DB),
        listLabels(env.DB),
      ]);
      const systemBoxes = [
        { id: "inbox", name: "Inbox", role: "inbox", sortOrder: 1, totalEmails: counters.inbox.total, unreadEmails: counters.inbox.unread },
        { id: "sent", name: "Sent", role: "sent", sortOrder: 2, totalEmails: counters.sent.total, unreadEmails: counters.sent.unread },
        { id: "archive", name: "Archive", role: "archive", sortOrder: 3, totalEmails: counters.filed.total, unreadEmails: counters.filed.unread },
        { id: "snoozed", name: "Snoozed", role: null, sortOrder: 4, totalEmails: counters.snoozed?.total ?? 0, unreadEmails: counters.snoozed?.unread ?? 0 },
        { id: "spam", name: "Spam", role: "junk", sortOrder: 5, totalEmails: counters.spam?.total ?? 0, unreadEmails: counters.spam?.unread ?? 0 },
        { id: "trash", name: "Trash", role: "trash", sortOrder: 6, totalEmails: counters.trash?.total ?? 0, unreadEmails: counters.trash?.unread ?? 0 },
      ];
      const labelBoxes = labels.map((l, i) => ({
        id: `label:${l.id}`,
        name: l.name,
        role: null,
        sortOrder: 20 + i,
        totalEmails: l.messageCount ?? 0,
        unreadEmails: l.unreadCount ?? 0,
      }));
      const all = [...systemBoxes, ...labelBoxes];
      const filterIds = Array.isArray(args.ids) ? new Set(args.ids.map(String)) : null;
      const list = filterIds ? all.filter((b) => filterIds.has(b.id)) : all;
      const notFound = filterIds ? [...filterIds].filter((id) => !all.some((b) => b.id === id)) : [];
      responses.push(["Mailbox/get", { accountId: reqAccount, state, list, notFound }, callId]);
      continue;
    }

    if (method === "Email/query") {
      if (args.filter !== undefined && args.filter !== null && !isPlainObject(args.filter)) {
        responses.push(["error", { type: "invalidArguments", description: "filter must be an object." }, callId]);
        continue;
      }
      const filter = isPlainObject(args.filter) ? args.filter : {};
      const inMailbox = typeof filter.inMailbox === "string" ? filter.inMailbox : undefined;
      const position = Math.max(Number(args.position ?? 0) || 0, 0);
      const limit = Math.min(Math.max(Number(args.limit ?? 50) || 50, 1), 200);

      let folder: "inbox" | "trash" | "spam" | "snoozed" | "all" | undefined;
      let direction: "in" | "out" | "all" = "all";
      let archived: "active" | "archived" | "all" = "active";
      let labelId: string | undefined;

      if (inMailbox === "inbox") {
        folder = "inbox";
        direction = "in";
      } else if (inMailbox === "sent") {
        direction = "out";
      } else if (inMailbox === "archive") {
        archived = "archived";
      } else if (inMailbox === "trash") {
        folder = "trash";
        archived = "all";
      } else if (inMailbox === "spam") {
        folder = "spam";
        archived = "all";
      } else if (inMailbox === "snoozed") {
        folder = "snoozed";
        archived = "all";
      } else if (inMailbox?.startsWith("label:")) {
        labelId = inMailbox.slice("label:".length);
      }

      const qParts: string[] = [];
      if (typeof filter.text === "string" && filter.text.trim()) qParts.push(filter.text.trim());
      if (typeof filter.from === "string" && filter.from.trim()) qParts.push(`from:${filter.from.trim()}`);
      if (typeof filter.subject === "string" && filter.subject.trim()) qParts.push(filter.subject.trim());

      const { items, total } = await listMessages(env.DB, {
        filter: filter.notKeyword === "$seen" ? "unread" : "all",
        archived,
        direction,
        starred: filter.hasKeyword === "$flagged" ? "true" : undefined,
        folder,
        labelId,
        q: qParts.join(" ") || undefined,
        threaded: false,
        limit,
        offset: position,
      });

      responses.push([
        "Email/query",
        {
          accountId: reqAccount,
          queryState: state,
          canCalculateChanges: false,
          position,
          total,
          ids: items.map((m) => m.id),
        },
        callId,
      ]);
      continue;
    }

    if (method === "Email/get") {
      if (args.ids !== undefined && args.ids !== null && !Array.isArray(args.ids)) {
        responses.push(["error", { type: "invalidArguments", description: "ids must be an array or null." }, callId]);
        continue;
      }
      const ids = Array.isArray(args.ids) ? args.ids.map(String).slice(0, 100) : [];
      const fetchText = Boolean(args.fetchTextBodyValues ?? args.fetchAllBodyValues);
      const fetchHtml = Boolean(args.fetchHTMLBodyValues ?? args.fetchAllBodyValues);
      const list: Record<string, unknown>[] = [];
      const notFound: string[] = [];

      for (const id of ids) {
        const detail = await getMessageDetail(env.DB, id);
        if (!detail) {
          notFound.push(id);
          continue;
        }
        const mailboxIds: Record<string, boolean> = {};
        if (detail.trashedAt) mailboxIds.trash = true;
        else if (detail.isSpam) mailboxIds.spam = true;
        else if (detail.snoozedUntil) mailboxIds.snoozed = true;
        else if (detail.direction === "OUT") mailboxIds.sent = true;
        else if (detail.archived) mailboxIds.archive = true;
        else mailboxIds.inbox = true;
        for (const lbl of detail.labels ?? []) mailboxIds[`label:${lbl.id}`] = true;

        const keywords: Record<string, boolean> = {};
        if (detail.isRead) keywords.$seen = true;
        if (detail.starred) keywords.$flagged = true;

        let textVal: string | null = null;
        let htmlVal: string | null = null;
        if ((fetchText || fetchHtml) && detail.parsedR2Key) {
          const obj = await getObject(env.MAIL_BUCKET, detail.parsedR2Key).catch(() => null);
          if (obj) {
            const parsed = (await obj.json().catch(() => null)) as { text?: string | null; html?: string | null } | null;
            textVal = parsed?.text ?? null;
            htmlVal = parsed?.html ?? null;
          }
        }

        const bodyValues: Record<string, { value: string; isEncodingProblem: boolean; isTruncated: boolean }> = {};
        if (fetchText && textVal !== null) {
          bodyValues.text = { value: textVal, isEncodingProblem: false, isTruncated: false };
        }
        if (fetchHtml && htmlVal !== null) {
          bodyValues.html = { value: htmlVal, isEncodingProblem: false, isTruncated: false };
        }

        list.push({
          id: detail.id,
          blobId: detail.id,
          threadId: detail.threadRootId ?? detail.id,
          mailboxIds,
          keywords,
          size: detail.rawSize,
          receivedAt: detail.receivedAt,
          messageId: detail.providerMessageId ? [detail.providerMessageId] : [],
          inReplyTo: detail.inReplyTo ? [detail.inReplyTo] : null,
          references: detail.references,
          from: parseAddressHeader(detail.headerFrom || detail.envelopeFrom),
          to: parseAddressHeader(detail.headerTo || detail.aliasAddress),
          cc: parseAddressHeader(detail.cc),
          replyTo: parseAddressHeader(detail.replyTo),
          subject: detail.subject ?? "",
          preview: detail.preview ?? "",
          hasAttachment: detail.hasAttachments,
          textBody: textVal !== null ? [{ partId: "text", type: "text/plain" }] : [],
          htmlBody: htmlVal !== null ? [{ partId: "html", type: "text/html" }] : [],
          ...(Object.keys(bodyValues).length > 0 ? { bodyValues } : {}),
        });
      }

      responses.push(["Email/get", { accountId: reqAccount, state, list, notFound }, callId]);
      continue;
    }

    if (method === "Email/changes") {
      if (args.sinceState !== undefined && typeof args.sinceState !== "string" && typeof args.sinceState !== "number") {
        responses.push(["error", { type: "invalidArguments", description: "sinceState must be a string." }, callId]);
        continue;
      }
      const sinceSeq = Math.max(Number(args.sinceState ?? 0) || 0, 0);
      const maxChanges = Math.min(Math.max(Number(args.maxChanges ?? 100) || 100, 1), 200);
      const delta = await getDeltaSync(env.DB, sinceSeq, maxChanges);
      responses.push([
        "Email/changes",
        {
          accountId: reqAccount,
          oldState: String(sinceSeq),
          newState: String(delta.nextSeq),
          hasMoreChanges: delta.hasMore,
          created: [],
          updated: delta.messages.map((m) => m.id),
          destroyed: delta.deletedMessageIds,
        },
        callId,
      ]);
      continue;
    }

    if (method === "Email/set") {
      if (args.update !== undefined && args.update !== null && !isPlainObject(args.update)) {
        responses.push(["error", { type: "invalidArguments", description: "update must be an object." }, callId]);
        continue;
      }
      if (args.destroy !== undefined && args.destroy !== null && !Array.isArray(args.destroy)) {
        responses.push(["error", { type: "invalidArguments", description: "destroy must be an array or null." }, callId]);
        continue;
      }
      const updateMap = isPlainObject(args.update) ? args.update : {};
      const destroyIds = Array.isArray(args.destroy) ? args.destroy.map(String) : [];
      const updated: Record<string, null> = {};
      const notUpdated: Record<string, { type: string; description: string }> = {};
      const destroyed: string[] = [];

      for (const [id, patch] of Object.entries(updateMap)) {
        if (!isPlainObject(patch)) {
          notUpdated[id] = { type: "invalidProperties", description: "Update patch must be an object." };
          continue;
        }
        if (patch["keywords/$seen"] === true) await setFlag(env.DB, [id], "is_read", 1);
        if (patch["keywords/$seen"] === false) await setFlag(env.DB, [id], "is_read", 0);
        if (patch["keywords/$flagged"] === true) await setFlag(env.DB, [id], "starred", 1);
        if (patch["keywords/$flagged"] === false) await setFlag(env.DB, [id], "starred", 0);
        if (patch["mailboxIds/trash"] === true) await moveMessagesToTrash(env.DB, [id]);
        if (patch["mailboxIds/inbox"] === true) {
          await restoreMessagesFromTrash(env.DB, [id]);
          await setMessagesSpam(env.DB, [id], false);
          await setFlag(env.DB, [id], "archived", 0);
        }
        if (patch["mailboxIds/archive"] === true) await setFlag(env.DB, [id], "archived", 1);
        if (patch["mailboxIds/spam"] === true) await setMessagesSpam(env.DB, [id], true);
        updated[id] = null;
      }

      const notDestroyed: Record<string, { type: string; description: string }> = {};
      if (destroyIds.length > 0) {
        // Permanent destruction requires Passkey step-up in the MailVault UI; JMAP clients
        // should move messages to Trash (`mailboxIds/trash: true`) instead.
        for (const id of destroyIds) {
          notDestroyed[id] = {
            type: "forbidden",
            description: "Permanent deletion requires Passkey step-up; move to Trash instead.",
          };
        }
      }

      const nextHead = await env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM sync_log`)
        .first<{ s: number }>()
        .catch(() => ({ s: 0 }));

      responses.push([
        "Email/set",
        {
          accountId: reqAccount,
          oldState: state,
          newState: String(nextHead?.s ?? state),
          updated,
          ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
          destroyed,
          ...(Object.keys(notDestroyed).length > 0 ? { notDestroyed } : {}),
        },
        callId,
      ]);
      continue;
    }

    if (method === "EmailSubmission/set") {
      if (args.create !== undefined && args.create !== null && !isPlainObject(args.create)) {
        responses.push(["error", { type: "invalidArguments", description: "create must be an object." }, callId]);
        continue;
      }
      const createMap = isPlainObject(args.create) ? args.create : {};
      const created: Record<string, { id: string; sendAt: string }> = {};
      const notCreated: Record<string, { type: string; description: string }> = {};

      for (const [clientId, item] of Object.entries(createMap)) {
        if (
          !isPlainObject(item) ||
          typeof item.from !== "string" ||
          !item.from ||
          !Array.isArray(item.to) ||
          item.to.length === 0 ||
          !item.to.every((x): x is string => typeof x === "string")
        ) {
          notCreated[clientId] = { type: "invalidProperties", description: "from and to[] are required" };
          continue;
        }
        const res = await sendOutbound(
          {
            idempotencyKey: `jmap-${clientId}-${Date.now()}`,
            fromAddress: item.from,
            to: item.to,
            cc: Array.isArray(item.cc) ? item.cc.filter((x): x is string => typeof x === "string") : undefined,
            bcc: Array.isArray(item.bcc) ? item.bcc.filter((x): x is string => typeof x === "string") : undefined,
            subject: typeof item.subject === "string" ? item.subject : "",
            text: typeof item.text === "string" ? item.text : "",
            html: typeof item.html === "string" ? item.html : undefined,
          },
          env,
          env.DB,
          env.MAIL_BUCKET,
        );
        if (res.ok) {
          created[clientId] = { id: res.outcome.id, sendAt: nowIso() };
        } else {
          notCreated[clientId] = { type: res.code, description: res.message };
        }
      }

      responses.push([
        "EmailSubmission/set",
        {
          accountId: reqAccount,
          oldState: state,
          newState: state,
          created,
          ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
        },
        callId,
      ]);
      continue;
    }

    responses.push(["error", { type: "unknownMethod", method }, callId]);
  }

  return { methodResponses: responses, sessionState: state };
}
