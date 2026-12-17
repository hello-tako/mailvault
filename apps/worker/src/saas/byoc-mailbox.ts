import type { ContentfulStatusCode } from "hono/utils/http-status";
import type {
  AiGenerationOutcome,
  ByocBulkMessagesInput,
  ByocCreateAliasInput,
  ByocMailboxAlias,
  ByocMailboxAttachment,
  ByocMailboxCounts,
  ByocMailboxMessage,
  ByocMailboxThreadItem,
  ByocPatchAliasInput,
  ByocPatchMessageInput,
  ByocSendEmailInput,
} from "@mailvault/shared";
import { summarizeMessageContent, type EmailSummaryResult } from "../ai/router";
import { resolveWorkspaceAiConfig } from "../db/ai";
import type { Env } from "../env";
import { AppError, badRequest, notFound } from "../lib/errors";
import { sanitizeFilename } from "../lib/filename";
import { log, safeErrorMessage } from "../lib/logging";
import { base64UrlToBytes, bytesToBase64Url, nowIso } from "../lib/util";
import { sanitizeEmailHtmlAsync } from "../security/sanitize-html";
import { sendByocWelcomeTestEmail } from "./auth-mail";
import { byocNodeKeyAad, getValidByocToken } from "./cf-oauth";
import { decryptSecret } from "./crypto";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const BULK_CHUNK_SIZE = 50;
const NODE_REQUEST_TIMEOUT_MS = 15_000;
const EXECUTABLE_MIME_RE = /(?:javascript|ecmascript|html|svg|xml|xhtml)/i;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type ByocMailboxFolder =
  | "inbox"
  | "unread"
  | "starred"
  | "sent"
  | "archived"
  | "spam"
  | "trash"
  | "all";

interface ByocD1Context {
  workspaceId: string;
  cfAccountId: string;
  d1DatabaseId: string;
  apiToken: string;
  primaryDomain: string | null;
  primaryAlias: string | null;
  customDomain: string | null;
  workersDevUrl: string | null;
  workerName: string | null;
  nodeUrl: string | null;
  domains: string[];
  activeDomains: Set<string>;
  primaryZoneActive: boolean;
  r2Ready: boolean;
  sendingStatus: string | null;
  encryptedNodeKey: string | null;
  hasNodeKey: boolean;
  canSend: boolean;
}

interface RawByocMsgRow {
  id: string;
  sender: string;
  sender_name?: string | null;
  recipient: string;
  subject: string;
  preview: string;
  text_body?: string | null;
  html_body?: string | null;
  otp_code?: string | null;
  raw_key?: string | null;
  direction?: string | null;
  thread_key?: string | null;
  auth_verdict?: string | null;
  has_attachments?: number | null;
  is_read?: number | null;
  starred?: number | null;
  archived?: number | null;
  trashed?: number | null;
  is_spam?: number | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  received_at: string;
}

interface RawByocAttachmentRow {
  id: string;
  filename: string;
  content_type: string;
  size_bytes?: number | null;
  size?: number | null;
}

interface RawByocThreadRow {
  id: string;
  sender: string;
  sender_name?: string | null;
  subject: string;
  preview: string;
  direction?: string | null;
  is_read?: number | null;
  received_at: string;
}

interface RawByocCountsRow {
  inbox_count?: number;
  unread_count?: number;
  starred_count?: number;
  sent_count?: number;
  archived_count?: number;
  spam_count?: number;
  trash_count?: number;
}

interface RawByocAliasRow {
  address: string;
  label?: string | null;
  status: string;
  created_at: string;
}

interface ByocCursor {
  receivedAt: string;
  id: string;
}

const EPHEMERAL_NO_TOKEN_MSG =
  "Kết nối Cloudflare đang ở chế độ Không lưu Token (Zero-Retention). Hãy mở trực tiếp Node độc lập hoặc chuyển sang chế độ Managed.";

const V2_LIST_COLUMNS = `id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
  direction, thread_key, auth_verdict, has_attachments,
  is_read, starred, archived, trashed, is_spam, message_id_header, in_reply_to, received_at`;

const V1_LIST_COLUMNS = `id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
  is_read, starred, archived, trashed, received_at`;

const V2_DETAIL_COLUMNS = `id, sender, sender_name, recipient, subject, preview, text_body, html_body,
  otp_code, raw_key, direction, thread_key, auth_verdict, has_attachments,
  is_read, starred, archived, trashed, is_spam, message_id_header, in_reply_to, received_at`;

const V1_DETAIL_COLUMNS = `id, sender, sender_name, recipient, subject, preview, text_body, html_body,
  otp_code, raw_key, is_read, starred, archived, trashed, received_at`;

const COUNTS_SQL_V2 = `SELECT
  SUM(CASE WHEN COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 ELSE 0 END) AS inbox_count,
  SUM(CASE WHEN COALESCE(is_read, 0) = 0 AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 ELSE 0 END) AS unread_count,
  SUM(CASE WHEN COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 ELSE 0 END) AS starred_count,
  SUM(CASE WHEN COALESCE(direction, 'IN') = 'OUT' AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS sent_count,
  SUM(CASE WHEN COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 ELSE 0 END) AS archived_count,
  SUM(CASE WHEN COALESCE(is_spam, 0) = 1 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS spam_count,
  SUM(CASE WHEN COALESCE(trashed, 0) = 1 THEN 1 ELSE 0 END) AS trash_count
FROM byoc_messages`;

const COUNTS_SQL_V1 = `SELECT
  SUM(CASE WHEN COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS inbox_count,
  SUM(CASE WHEN COALESCE(is_read, 0) = 0 AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS unread_count,
  SUM(CASE WHEN COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS starred_count,
  0 AS sent_count,
  SUM(CASE WHEN COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS archived_count,
  0 AS spam_count,
  SUM(CASE WHEN COALESCE(trashed, 0) = 1 THEN 1 ELSE 0 END) AS trash_count
FROM byoc_messages`;

const BULK_UPDATE_SQL: Record<Exclude<ByocBulkMessagesInput["action"], "delete">, string> = {
  read: "is_read = 1",
  unread: "is_read = 0",
  star: "starred = 1",
  unstar: "starred = 0",
  archive: "archived = 1",
  unarchive: "archived = 0",
  trash: "trashed = 1",
  untrash: "trashed = 0",
  spam: "is_spam = 1, archived = 0",
  not_spam: "is_spam = 0",
};

function isMissingColumnError(err: unknown): boolean {
  return err instanceof AppError && err.code === "BYOC_D1_ERROR" && /no such column/i.test(err.message);
}

function isMissingTableError(err: unknown): boolean {
  return err instanceof AppError && err.code === "BYOC_D1_ERROR" && /no such table/i.test(err.message);
}

function isNodeFallbackStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501 || status >= 500;
}

function isTlsOriginStatus(status: number): boolean {
  return status === 525 || status === 526 || status === 530;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function extractEmailDomain(address: string): string | null {
  const clean = address.trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at <= 0 || at === clean.length - 1) return null;
  return clean.slice(at + 1);
}

function tryHttpsOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function assertHttpsOrigin(raw: string): string {
  const origin = tryHttpsOrigin(raw);
  if (!origin) {
    throw new AppError(400, "BYOC_NODE_UNAVAILABLE", "Sovereign Worker URL must be a valid HTTPS origin.");
  }
  return origin;
}

function encodeCursor(receivedAt: string, id: string): string {
  return bytesToBase64Url(textEncoder.encode(`${receivedAt}|${id}`));
}

function decodeCursor(raw: string | undefined): ByocCursor | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const decoded = textDecoder.decode(base64UrlToBytes(trimmed));
    const idx = decoded.indexOf("|");
    if (idx <= 0 || idx === decoded.length - 1) return null;
    const receivedAt = decoded.slice(0, idx);
    const id = decoded.slice(idx + 1);
    return receivedAt && id ? { receivedAt, id } : null;
  } catch {
    return null;
  }
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function folderWhereClause(folder: ByocMailboxFolder, legacyV1: boolean): string {
  if (legacyV1) {
    switch (folder) {
      case "inbox":
        return "COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0";
      case "unread":
        return "COALESCE(is_read, 0) = 0 AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0";
      case "starred":
        return "COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0";
      case "sent":
      case "spam":
        return "1 = 0";
      case "archived":
        return "COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0";
      case "trash":
        return "COALESCE(trashed, 0) = 1";
      case "all":
        return "COALESCE(trashed, 0) = 0";
    }
  }
  switch (folder) {
    case "inbox":
      return "COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0";
    case "unread":
      return "COALESCE(is_read, 0) = 0 AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0";
    case "starred":
      return "COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0";
    case "sent":
      return "COALESCE(direction, 'IN') = 'OUT' AND COALESCE(trashed, 0) = 0";
    case "archived":
      return "COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0";
    case "spam":
      return "COALESCE(is_spam, 0) = 1 AND COALESCE(trashed, 0) = 0";
    case "trash":
      return "COALESCE(trashed, 0) = 1";
    case "all":
      return "COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0";
  }
}

async function resolveByocD1Context(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ByocD1Context> {
  const [row, domainRes] = await Promise.all([
    env.DB.prepare(
      `SELECT cf_account_id, storage_mode, encrypted_token, encrypted_node_key,
              d1_database_id, worker_name, custom_domain, workers_dev_url,
              primary_domain, primary_alias, zones_json, r2_ready, sending_status
         FROM byoc_connections
        WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .first<{
        cf_account_id: string;
        storage_mode: string | null;
        encrypted_token: string | null;
        encrypted_node_key: string | null;
        d1_database_id: string | null;
        worker_name: string | null;
        custom_domain: string | null;
        workers_dev_url: string | null;
        primary_domain: string | null;
        primary_alias: string | null;
        zones_json: string | null;
        r2_ready: number | null;
        sending_status: string | null;
      }>(),
    env.DB.prepare(`SELECT name, zone_status FROM byoc_domains WHERE workspace_id = ?1`)
      .bind(workspaceId)
      .all<{ name: string; zone_status: string | null }>(),
  ]);

  if (!row || !row.d1_database_id) {
    throw new AppError(
      400,
      "BYOC_NOT_READY",
      "Hạ tầng Cloudflare BYOC chưa được khởi tạo. Vui lòng hoàn tất bước Thiết lập 60 giây trước.",
    );
  }
  if (row.storage_mode === "EPHEMERAL" || !row.encrypted_token) {
    throw new AppError(400, "BYOC_EPHEMERAL_NO_TOKEN", EPHEMERAL_NO_TOKEN_MSG);
  }

  const apiToken = await getValidByocToken(env, workspaceId, fetchImpl);
  if (!apiToken) {
    throw new AppError(400, "BYOC_EPHEMERAL_NO_TOKEN", EPHEMERAL_NO_TOKEN_MSG);
  }

  const customDomain = row.custom_domain?.trim() || null;
  const workersDevUrl = row.workers_dev_url?.trim()
    ? row.workers_dev_url.trim().replace(/\/+$/, "")
    : null;
  // Never embed OWNER_ACCESS_KEY in URLs returned by API responses.
  const nodeUrl: string | null = customDomain
    ? `https://${customDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`
    : workersDevUrl;

  const primaryDomain = row.primary_domain?.trim() || null;
  const primaryLower = primaryDomain?.toLowerCase() ?? null;
  const domainSet = new Set<string>();
  const domainRowStatus = new Map<string, string>();
  if (primaryLower) domainSet.add(primaryLower);
  for (const d of domainRes.results ?? []) {
    const clean = d.name?.trim().toLowerCase();
    if (!clean) continue;
    domainSet.add(clean);
    if (d.zone_status) domainRowStatus.set(clean, d.zone_status.toLowerCase());
  }
  const domains = Array.from(domainSet).sort();

  const zoneStatusByName = new Map<string, string>();
  try {
    const zones = JSON.parse(row.zones_json || "[]") as Array<{ name?: string; status?: string }>;
    for (const z of zones) {
      const name = z.name?.trim().toLowerCase();
      if (name && typeof z.status === "string") {
        zoneStatusByName.set(name, z.status.toLowerCase());
      }
    }
  } catch {
    // Ignore malformed zones_json cache; treat zones as inactive unless recorded in byoc_domains.
  }

  const activeDomains = new Set<string>();
  for (const d of domains) {
    if (zoneStatusByName.has(d)) {
      if (zoneStatusByName.get(d) === "active") activeDomains.add(d);
    } else if (d !== primaryLower && domainRowStatus.get(d) === "active") {
      activeDomains.add(d);
    }
  }
  const primaryZoneActive = primaryLower ? zoneStatusByName.get(primaryLower) === "active" : false;

  const encryptedNodeKey = row.encrypted_node_key?.trim() ? row.encrypted_node_key : null;
  const hasNodeKey = Boolean(encryptedNodeKey);

  return {
    workspaceId,
    cfAccountId: row.cf_account_id,
    d1DatabaseId: row.d1_database_id,
    apiToken,
    primaryDomain,
    primaryAlias: row.primary_alias?.trim() || null,
    customDomain,
    workersDevUrl,
    workerName: row.worker_name ?? null,
    nodeUrl,
    domains,
    activeDomains,
    primaryZoneActive,
    r2Ready: Boolean(row.r2_ready),
    sendingStatus: row.sending_status ?? null,
    encryptedNodeKey,
    hasNodeKey,
    canSend: Boolean(nodeUrl && encryptedNodeKey),
  };
}

async function callCustomerNode(
  env: Env,
  workspaceId: string,
  ctx: ByocD1Context,
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (!ctx.nodeUrl || !ctx.encryptedNodeKey) {
    throw new AppError(
      400,
      "BYOC_NODE_UNAVAILABLE",
      "Sovereign Worker endpoint or access key is not configured for this workspace.",
    );
  }
  const primaryOrigin = assertHttpsOrigin(ctx.nodeUrl);
  const fallbackOrigin =
    ctx.customDomain && ctx.workersDevUrl && ctx.workersDevUrl !== ctx.nodeUrl
      ? tryHttpsOrigin(ctx.workersDevUrl)
      : null;
  const canFallback = Boolean(fallbackOrigin && fallbackOrigin !== primaryOrigin);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const safePathForLog = normalizedPath.split("?")[0] ?? normalizedPath;

  const nodeKey = await decryptSecret(env, ctx.encryptedNodeKey, byocNodeKeyAad(workspaceId));

  const sendAttempt = async (origin: string): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${nodeKey}`);
    return fetchImpl(`${origin}${normalizedPath}`, {
      ...init,
      headers,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(NODE_REQUEST_TIMEOUT_MS),
    });
  };

  try {
    const res = await sendAttempt(primaryOrigin);
    if (canFallback && fallbackOrigin && isTlsOriginStatus(res.status)) {
      await res.body?.cancel().catch(() => null);
      log.warn("byoc_node_primary_tls_status_retrying_workers_dev", {
        workspaceId,
        path: safePathForLog,
        status: res.status,
      });
      return await sendAttempt(fallbackOrigin);
    }
    return res;
  } catch (err) {
    const primaryErrMsg = redactSecret(safeErrorMessage(err), nodeKey);
    if (canFallback && fallbackOrigin) {
      log.warn("byoc_node_primary_failed_retrying_workers_dev", {
        workspaceId,
        path: safePathForLog,
        error: primaryErrMsg,
      });
      try {
        return await sendAttempt(fallbackOrigin);
      } catch (fallbackErr) {
        log.warn("byoc_node_request_failed", {
          workspaceId,
          path: safePathForLog,
          error: redactSecret(safeErrorMessage(fallbackErr), nodeKey),
        });
        throw new AppError(502, "BYOC_NODE_UNREACHABLE", "Could not reach your sovereign Worker node.");
      }
    }
    log.warn("byoc_node_request_failed", {
      workspaceId,
      path: safePathForLog,
      error: primaryErrMsg,
    });
    throw new AppError(502, "BYOC_NODE_UNREACHABLE", "Could not reach your sovereign Worker node.");
  }
}

async function queryCustomerD1WithMeta<T = Record<string, unknown>>(
  ctx: ByocD1Context,
  sql: string,
  params: Array<string | number | null> = [],
  fetchImpl: typeof fetch = fetch,
): Promise<{ results: T[]; changes?: number }> {
  const res = await fetchImpl(
    `${CF_API_BASE}/accounts/${encodeURIComponent(ctx.cfAccountId)}/d1/database/${encodeURIComponent(ctx.d1DatabaseId)}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params.length > 0 ? { sql, params } : { sql }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const json = (await res.json().catch(() => null)) as {
    success?: boolean;
    errors?: Array<{ message?: string }>;
    result?: Array<{ success?: boolean; results?: T[]; meta?: { changes?: number } }>;
  } | null;

  const first = json?.result?.[0];
  if (!res.ok || !json || json.success === false || first?.success === false) {
    const rawMsg = json?.errors?.[0]?.message ?? `Cloudflare D1 HTTP ${res.status}`;
    throw new AppError(502, "BYOC_D1_ERROR", redactSecret(safeErrorMessage(rawMsg), ctx.apiToken));
  }
  return {
    results: first?.results ?? [],
    changes: typeof first?.meta?.changes === "number" ? first.meta.changes : undefined,
  };
}

async function queryCustomerD1<T = Record<string, unknown>>(
  ctx: ByocD1Context,
  sql: string,
  params: Array<string | number | null> = [],
  fetchImpl: typeof fetch = fetch,
): Promise<T[]> {
  const out = await queryCustomerD1WithMeta<T>(ctx, sql, params, fetchImpl);
  return out.results;
}

function mapMessageRow(row: RawByocMsgRow): ByocMailboxMessage {
  return {
    id: row.id,
    sender: row.sender,
    senderName: row.sender_name ?? null,
    recipient: row.recipient,
    subject: row.subject,
    preview: row.preview,
    textBody: row.text_body ?? null,
    htmlBody: row.html_body ?? null,
    otpCode: row.otp_code ?? null,
    rawKey: row.raw_key || null,
    direction: row.direction === "OUT" ? "OUT" : "IN",
    threadKey: row.thread_key ?? null,
    authVerdict: row.auth_verdict ?? null,
    hasAttachments: Boolean(row.has_attachments),
    isRead: Boolean(row.is_read),
    starred: Boolean(row.starred),
    archived: Boolean(row.archived),
    trashed: Boolean(row.trashed),
    isSpam: Boolean(row.is_spam),
    messageIdHeader: row.message_id_header ?? null,
    inReplyTo: row.in_reply_to ?? null,
    receivedAt: row.received_at,
  };
}

export async function listByocMessages(
  env: Env,
  workspaceId: string,
  opts: { folder?: ByocMailboxFolder; q?: string; limit?: number; cursor?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  items: ByocMailboxMessage[];
  nextCursor: string | null;
  counts: ByocMailboxCounts;
  meta: {
    primaryDomain: string | null;
    primaryAlias: string | null;
    customDomain: string | null;
    workersDevUrl: string | null;
    nodeUrl: string | null;
    domains: string[];
    canSend: boolean;
  };
}> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const folder = opts.folder ?? "inbox";
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100);
  const cursor = decodeCursor(opts.cursor);
  const q = opts.q?.trim().toLowerCase() ?? "";

  const runListQuery = async (legacyV1: boolean): Promise<RawByocMsgRow[]> => {
    if (legacyV1 && (folder === "sent" || folder === "spam")) {
      return [];
    }
    const whereClauses: string[] = [folderWhereClause(folder, legacyV1)];
    const params: Array<string | number | null> = [];

    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      whereClauses.push(
        "(LOWER(subject) LIKE ? ESCAPE '\\' OR LOWER(sender) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(sender_name, '')) LIKE ? ESCAPE '\\' OR LOWER(recipient) LIKE ? ESCAPE '\\' OR LOWER(preview) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(text_body, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like, like);
    }

    if (cursor) {
      whereClauses.push("(received_at < ? OR (received_at = ? AND id < ?))");
      params.push(cursor.receivedAt, cursor.receivedAt, cursor.id);
    }

    const whereSql = `WHERE ${whereClauses.join(" AND ")}`;
    const columns = legacyV1 ? V1_LIST_COLUMNS : V2_LIST_COLUMNS;
    params.push(limit + 1);

    return queryCustomerD1<RawByocMsgRow>(
      ctx,
      `SELECT ${columns}
         FROM byoc_messages
         ${whereSql}
        ORDER BY received_at DESC, id DESC
        LIMIT ?`,
      params,
      fetchImpl,
    );
  };

  const runCountsQuery = async (): Promise<RawByocCountsRow[]> => {
    try {
      return await queryCustomerD1<RawByocCountsRow>(ctx, COUNTS_SQL_V2, [], fetchImpl);
    } catch (err) {
      if (isMissingColumnError(err)) {
        return queryCustomerD1<RawByocCountsRow>(ctx, COUNTS_SQL_V1, [], fetchImpl).catch(() => []);
      }
      return [];
    }
  };

  const [rows, countRows] = await Promise.all([
    runListQuery(false).catch((err) => {
      if (isMissingColumnError(err)) {
        return runListQuery(true);
      }
      throw err;
    }),
    runCountsQuery(),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeCursor(lastRow.received_at, lastRow.id) : null;

  const c = countRows[0] ?? {};
  return {
    items: pageRows.map(mapMessageRow),
    nextCursor,
    counts: {
      inbox: Number(c.inbox_count ?? 0),
      unread: Number(c.unread_count ?? 0),
      starred: Number(c.starred_count ?? 0),
      sent: Number(c.sent_count ?? 0),
      archived: Number(c.archived_count ?? 0),
      spam: Number(c.spam_count ?? 0),
      trash: Number(c.trash_count ?? 0),
    },
    meta: {
      primaryDomain: ctx.primaryDomain,
      primaryAlias: ctx.primaryAlias,
      customDomain: ctx.customDomain,
      workersDevUrl: ctx.workersDevUrl,
      nodeUrl: ctx.nodeUrl,
      domains: ctx.domains,
      canSend: ctx.canSend,
    },
  };
}

async function getByocMessageWithCtx(
  ctx: ByocD1Context,
  messageId: string,
  opts: { allowRemoteImages?: boolean; markRead?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ByocMailboxMessage> {
  let rows: RawByocMsgRow[];
  try {
    rows = await queryCustomerD1<RawByocMsgRow>(
      ctx,
      `SELECT ${V2_DETAIL_COLUMNS}
         FROM byoc_messages
        WHERE id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    );
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    rows = await queryCustomerD1<RawByocMsgRow>(
      ctx,
      `SELECT ${V1_DETAIL_COLUMNS}
         FROM byoc_messages
        WHERE id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    );
  }

  const row = rows[0];
  if (!row) throw notFound("Email message not found in your Cloudflare D1.");

  const shouldMarkRead = !row.is_read && opts.markRead !== false;
  const threadKey = row.thread_key?.trim() || null;

  const [, attachmentRows, threadRows] = await Promise.all([
    shouldMarkRead
      ? queryCustomerD1(
          ctx,
          `UPDATE byoc_messages SET is_read = 1 WHERE id = ?`,
          [messageId],
          fetchImpl,
        ).catch(() => null)
      : Promise.resolve(null),
    queryCustomerD1<RawByocAttachmentRow>(
      ctx,
      `SELECT id, filename, content_type, size_bytes
         FROM byoc_attachments
        WHERE message_id = ?
        ORDER BY created_at ASC`,
      [messageId],
      fetchImpl,
    ).catch((err) => {
      if (isMissingTableError(err) || isMissingColumnError(err)) return [];
      throw err;
    }),
    threadKey
      ? queryCustomerD1<RawByocThreadRow>(
          ctx,
          `SELECT id, sender, sender_name, subject, preview, COALESCE(direction, 'IN') AS direction, is_read, received_at
             FROM byoc_messages
            WHERE thread_key = ? AND COALESCE(trashed, 0) = 0
            ORDER BY received_at ASC
            LIMIT 50`,
          [threadKey],
          fetchImpl,
        ).catch((err) => {
          if (isMissingColumnError(err)) return [];
          throw err;
        })
      : Promise.resolve<RawByocThreadRow[]>([]),
  ]);

  if (shouldMarkRead) {
    row.is_read = 1;
  }

  const mapped = mapMessageRow(row);
  if (mapped.htmlBody) {
    mapped.htmlBody = await sanitizeEmailHtmlAsync(mapped.htmlBody, {
      allowRemoteImages: Boolean(opts.allowRemoteImages),
    });
  }

  mapped.attachments = attachmentRows.map<ByocMailboxAttachment>((a) => ({
    id: a.id,
    filename: a.filename,
    contentType: a.content_type || "application/octet-stream",
    size: Number(a.size_bytes ?? a.size ?? 0),
  }));

  mapped.thread = threadRows.map<ByocMailboxThreadItem>((t) => ({
    id: t.id,
    sender: t.sender,
    senderName: t.sender_name ?? null,
    subject: t.subject,
    preview: t.preview,
    direction: t.direction === "OUT" ? "OUT" : "IN",
    isRead: t.id === messageId && shouldMarkRead ? true : Boolean(t.is_read),
    receivedAt: t.received_at,
  }));

  return mapped;
}

export async function getByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  opts: { allowRemoteImages?: boolean; markRead?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ByocMailboxMessage> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  return getByocMessageWithCtx(ctx, messageId, opts, fetchImpl);
}

export async function patchByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  patch: ByocPatchMessageInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ updated: boolean }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  if (patch.isRead !== undefined) {
    sets.push("is_read = ?");
    params.push(patch.isRead ? 1 : 0);
  }
  if (patch.starred !== undefined) {
    sets.push("starred = ?");
    params.push(patch.starred ? 1 : 0);
  }
  const archivedVal = patch.isSpam === true ? false : patch.archived;
  if (archivedVal !== undefined) {
    sets.push("archived = ?");
    params.push(archivedVal ? 1 : 0);
  }
  if (patch.trashed !== undefined) {
    sets.push("trashed = ?");
    params.push(patch.trashed ? 1 : 0);
  }
  if (patch.isSpam !== undefined) {
    sets.push("is_spam = ?");
    params.push(patch.isSpam ? 1 : 0);
  }
  if (sets.length === 0) {
    throw badRequest("At least one field to update is required.");
  }
  params.push(messageId);
  try {
    await queryCustomerD1(
      ctx,
      `UPDATE byoc_messages SET ${sets.join(", ")} WHERE id = ?`,
      params,
      fetchImpl,
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      throw new AppError(
        400,
        "BYOC_SCHEMA_OUTDATED",
        "Your sovereign mailbox database needs a schema update before modifying spam status.",
      );
    }
    throw err;
  }
  return { updated: true };
}

export async function deleteByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ deleted: boolean }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);

  if (ctx.nodeUrl && ctx.hasNodeKey) {
    try {
      const res = await callCustomerNode(
        env,
        workspaceId,
        ctx,
        `/api/messages/${encodeURIComponent(messageId)}`,
        { method: "DELETE" },
        fetchImpl,
      );
      if (res.ok) {
        await res.body?.cancel().catch(() => null);
        return { deleted: true };
      }
      await res.body?.cancel().catch(() => null);
      if (!isNodeFallbackStatus(res.status)) {
        if (res.status === 401 || res.status === 403) {
          throw new AppError(502, "BYOC_NODE_AUTH_FAILED", "Sovereign Worker rejected the stored access key.");
        }
        throw new AppError(502, "BYOC_NODE_ERROR", `Sovereign Worker returned HTTP ${res.status}.`);
      }
    } catch (err) {
      if (!(err instanceof AppError && err.code === "BYOC_NODE_UNREACHABLE")) {
        throw err;
      }
    }
  }

  const existing = await queryCustomerD1<{ id: string }>(
    ctx,
    `SELECT id FROM byoc_messages WHERE id = ? LIMIT 1`,
    [messageId],
    fetchImpl,
  );
  if (existing.length === 0) {
    throw notFound("Email message not found in your Cloudflare D1.");
  }

  await queryCustomerD1(
    ctx,
    `DELETE FROM byoc_attachments WHERE message_id = ?`,
    [messageId],
    fetchImpl,
  ).catch((err) => {
    if (isMissingTableError(err)) return [];
    throw err;
  });

  await queryCustomerD1(ctx, `DELETE FROM byoc_messages WHERE id = ?`, [messageId], fetchImpl);
  return { deleted: true };
}

export async function bulkByocMessages(
  env: Env,
  workspaceId: string,
  input: ByocBulkMessagesInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ action: ByocBulkMessagesInput["action"]; affected: number }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const ids = Array.from(new Set(input.ids.map((id) => id.trim()).filter(Boolean)));
  if (ids.length === 0) {
    return { action: input.action, affected: 0 };
  }

  if (input.action === "delete") {
    if (ctx.nodeUrl && ctx.hasNodeKey) {
      try {
        const res = await callCustomerNode(
          env,
          workspaceId,
          ctx,
          "/api/messages/bulk",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids, action: "delete" }),
          },
          fetchImpl,
        );
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as {
            affected?: number;
            deleted?: number;
          } | null;
          return {
            action: "delete",
            affected: Number(data?.affected ?? data?.deleted ?? ids.length),
          };
        }
        await res.body?.cancel().catch(() => null);
        if (!isNodeFallbackStatus(res.status)) {
          if (res.status === 401 || res.status === 403) {
            throw new AppError(502, "BYOC_NODE_AUTH_FAILED", "Sovereign Worker rejected the stored access key.");
          }
          throw new AppError(502, "BYOC_NODE_ERROR", `Sovereign Worker returned HTTP ${res.status}.`);
        }
      } catch (err) {
        if (!(err instanceof AppError && err.code === "BYOC_NODE_UNREACHABLE")) {
          throw err;
        }
      }
    }

    let affected = 0;
    for (const chunk of chunkArray(ids, BULK_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => "?").join(", ");
      await queryCustomerD1(
        ctx,
        `DELETE FROM byoc_attachments WHERE message_id IN (${placeholders})`,
        chunk,
        fetchImpl,
      ).catch((err) => {
        if (isMissingTableError(err)) return [];
        throw err;
      });
      const out = await queryCustomerD1WithMeta(
        ctx,
        `DELETE FROM byoc_messages WHERE id IN (${placeholders})`,
        chunk,
        fetchImpl,
      );
      affected += typeof out.changes === "number" ? out.changes : chunk.length;
    }
    return { action: "delete", affected };
  }

  const setClause = BULK_UPDATE_SQL[input.action];
  let affected = 0;
  for (const chunk of chunkArray(ids, BULK_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    try {
      const out = await queryCustomerD1WithMeta(
        ctx,
        `UPDATE byoc_messages SET ${setClause} WHERE id IN (${placeholders})`,
        chunk,
        fetchImpl,
      );
      affected += typeof out.changes === "number" ? out.changes : chunk.length;
    } catch (err) {
      if (isMissingColumnError(err)) {
        throw new AppError(
          400,
          "BYOC_SCHEMA_OUTDATED",
          "Your sovereign mailbox database needs a schema update before using spam actions.",
        );
      }
      throw err;
    }
  }
  return { action: input.action, affected };
}

export async function emptyByocTrash(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ deleted: number }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);

  if (ctx.nodeUrl && ctx.hasNodeKey) {
    try {
      const res = await callCustomerNode(
        env,
        workspaceId,
        ctx,
        "/api/messages/empty-trash",
        { method: "POST" },
        fetchImpl,
      );
      if (res.ok) {
        const data = (await res.json().catch(() => null)) as {
          deleted?: number;
          affected?: number;
        } | null;
        return { deleted: Number(data?.deleted ?? data?.affected ?? 0) };
      }
      await res.body?.cancel().catch(() => null);
      if (!isNodeFallbackStatus(res.status)) {
        if (res.status === 401 || res.status === 403) {
          throw new AppError(502, "BYOC_NODE_AUTH_FAILED", "Sovereign Worker rejected the stored access key.");
        }
        throw new AppError(502, "BYOC_NODE_ERROR", `Sovereign Worker returned HTTP ${res.status}.`);
      }
    } catch (err) {
      if (!(err instanceof AppError && err.code === "BYOC_NODE_UNREACHABLE")) {
        throw err;
      }
    }
  }

  const countRows = await queryCustomerD1<{ c?: number }>(
    ctx,
    `SELECT COUNT(*) AS c FROM byoc_messages WHERE COALESCE(trashed, 0) = 1`,
    [],
    fetchImpl,
  );
  const trashedCount = Number(countRows[0]?.c ?? 0);
  if (trashedCount === 0) {
    return { deleted: 0 };
  }

  await queryCustomerD1(
    ctx,
    `DELETE FROM byoc_attachments WHERE message_id IN (SELECT id FROM byoc_messages WHERE COALESCE(trashed, 0) = 1)`,
    [],
    fetchImpl,
  ).catch((err) => {
    if (isMissingTableError(err)) return [];
    throw err;
  });

  const delOut = await queryCustomerD1WithMeta(
    ctx,
    `DELETE FROM byoc_messages WHERE COALESCE(trashed, 0) = 1`,
    [],
    fetchImpl,
  );
  return { deleted: typeof delOut.changes === "number" ? delOut.changes : trashedCount };
}

export async function sendByocEmail(
  env: Env,
  workspaceId: string,
  input: ByocSendEmailInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; messageId: string | null; sent: true }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const from = input.from.trim().toLowerCase();
  const fromDomain = extractEmailDomain(from);
  if (!fromDomain || !ctx.domains.includes(fromDomain)) {
    throw new AppError(
      403,
      "BYOC_SENDER_DOMAIN_FORBIDDEN",
      `Sender address must belong to one of your configured domains (${ctx.domains.join(", ") || "none"}).`,
    );
  }
  if (!ctx.nodeUrl || !ctx.hasNodeKey) {
    throw new AppError(
      400,
      "BYOC_SEND_UNAVAILABLE",
      "Outbound sending requires a deployed sovereign Worker with a stored access key.",
    );
  }

  const res = await callCustomerNode(
    env,
    workspaceId,
    ctx,
    "/api/send",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        ...(input.fromName ? { fromName: input.fromName } : {}),
        to: input.to,
        ...(input.cc && input.cc.length > 0 ? { cc: input.cc } : {}),
        ...(input.bcc && input.bcc.length > 0 ? { bcc: input.bcc } : {}),
        subject: input.subject,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.html !== undefined ? { html: input.html } : {}),
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
        ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
      }),
    },
    fetchImpl,
  );

  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: string | { message?: string };
      message?: string;
    } | null;
    const rawErr =
      (typeof errBody?.error === "string" ? errBody.error : errBody?.error?.message) ??
      errBody?.message ??
      "";
    const safeMsg = rawErr ? safeErrorMessage(rawErr) : "";

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      throw new AppError(
        400,
        "BYOC_SEND_UNAVAILABLE",
        "Your sovereign Worker does not support outbound sending yet. Upgrade it to the latest version first.",
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new AppError(
        502,
        "BYOC_NODE_AUTH_FAILED",
        "Sovereign Worker rejected the stored access key.",
      );
    }
    if (res.status >= 400 && res.status < 500) {
      throw new AppError(
        res.status as ContentfulStatusCode,
        "BYOC_SEND_FAILED",
        safeMsg || "Sovereign Worker rejected the email.",
      );
    }
    throw new AppError(502, "BYOC_SEND_FAILED", safeMsg || "Sovereign Worker failed to send the email.");
  }

  const data = (await res.json().catch(() => null)) as {
    id?: string;
    messageId?: string | null;
  } | null;
  return {
    id: typeof data?.id === "string" ? data.id : "",
    messageId: typeof data?.messageId === "string" ? data.messageId : null,
    sent: true,
  };
}

function parseDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const extMatch = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (extMatch?.[1]) {
    const raw = extMatch[1].trim().replace(/^"|"$/g, "");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quoted?.[1]) {
    return quoted[1].replace(/\\(.)/g, "$1");
  }
  const bare = /filename\s*=\s*([^;\s]+)/i.exec(header);
  return bare?.[1]?.trim() || null;
}

async function proxyCustomerDownload(
  env: Env,
  workspaceId: string,
  nodePath: string,
  kind: "raw" | "attachment",
  fallbackFilename: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  if (!ctx.nodeUrl || !ctx.hasNodeKey) {
    throw new AppError(
      400,
      "BYOC_NODE_UNAVAILABLE",
      "Sovereign Worker endpoint or access key is not configured for this workspace.",
    );
  }

  const res = await callCustomerNode(env, workspaceId, ctx, nodePath, { method: "GET" }, fetchImpl);
  if (!res.ok) {
    await res.body?.cancel().catch(() => null);
    if (res.status === 404) {
      throw notFound(kind === "raw" ? "Raw message not found." : "Attachment not found.");
    }
    if (res.status === 400) {
      throw badRequest("Invalid download request.");
    }
    if (res.status === 401 || res.status === 403) {
      throw new AppError(502, "BYOC_NODE_AUTH_FAILED", "Sovereign Worker rejected the stored access key.");
    }
    throw new AppError(502, "BYOC_NODE_ERROR", "Could not download content from your sovereign Worker.");
  }

  const rawName = parseDispositionFilename(res.headers.get("content-disposition")) || fallbackFilename;
  let safeName = sanitizeFilename(rawName).replace(/"/g, "");
  if (kind === "raw" && !safeName.toLowerCase().endsWith(".eml")) {
    safeName = `${safeName}.eml`;
  }

  let contentType = "message/rfc822";
  if (kind === "attachment") {
    const upstreamType = (res.headers.get("content-type") ?? "application/octet-stream")
      .replace(/[\r\n]/g, "")
      .trim();
    const baseType = (upstreamType.split(";")[0] ?? "").trim().toLowerCase();
    contentType =
      !baseType || EXECUTABLE_MIME_RE.test(baseType)
        ? "application/octet-stream"
        : upstreamType;
  }

  const headers = new Headers({
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${safeName}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
  });
  const contentLength = res.headers.get("content-length")?.trim();
  if (contentLength && /^\d+$/.test(contentLength)) {
    headers.set("Content-Length", contentLength);
  }

  return new Response(res.body, { status: 200, headers });
}

export async function proxyByocRawMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return proxyCustomerDownload(
    env,
    workspaceId,
    `/api/messages/${encodeURIComponent(messageId)}/raw`,
    "raw",
    `${sanitizeFilename(messageId) || "message"}.eml`,
    fetchImpl,
  );
}

export async function proxyByocAttachment(
  env: Env,
  workspaceId: string,
  messageId: string,
  attachmentId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return proxyCustomerDownload(
    env,
    workspaceId,
    `/api/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    "attachment",
    sanitizeFilename(attachmentId) || "attachment",
    fetchImpl,
  );
}

function normalizeNodeSummary(
  payload: Record<string, unknown> | null,
  elapsedMs: number,
): AiGenerationOutcome<EmailSummaryResult> | null {
  if (!payload || typeof payload !== "object") return null;
  const inner =
    payload.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : payload;
  if (typeof inner.summary !== "string" || !inner.summary.trim()) return null;
  const keyPoints = Array.isArray(inner.keyPoints)
    ? inner.keyPoints.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 6)
    : [];
  const actionItems = Array.isArray(inner.actionItems)
    ? inner.actionItems.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 5)
    : [];
  const rawProvider = payload.provider;
  const provider: AiGenerationOutcome<EmailSummaryResult>["provider"] =
    rawProvider === "fpt-factory" || rawProvider === "parallel-consensus" || rawProvider === "workers-ai"
      ? rawProvider
      : "workers-ai";
  const model =
    typeof payload.model === "string" && payload.model.trim()
      ? payload.model.trim()
      : "sovereign-workers-ai";
  const latencyMs =
    typeof payload.latencyMs === "number" && Number.isFinite(payload.latencyMs) && payload.latencyMs >= 0
      ? payload.latencyMs
      : Math.max(0, elapsedMs);
  return {
    provider,
    model,
    latencyMs,
    data: {
      summary: inner.summary.trim(),
      keyPoints,
      actionItems,
    },
  };
}

export async function summarizeByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  lang: "vi" | "en" | "ja" = "vi",
  fetchImpl: typeof fetch = fetch,
  opts: { allowHostWorkersAi?: boolean } = {},
): Promise<AiGenerationOutcome<EmailSummaryResult>> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const msg = await getByocMessageWithCtx(ctx, messageId, {}, fetchImpl);
  const plainBody =
    msg.textBody?.trim() ||
    (msg.htmlBody ? msg.htmlBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "") ||
    msg.preview;
  const senderLabel = msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender;

  const aiConfig = await resolveWorkspaceAiConfig(env, workspaceId, {
    allowHostFallback: Boolean(opts.allowHostWorkersAi),
  });
  // Never let multi-tenant BYOC accounts drain the host's Workers AI quota for free.
  if (!opts.allowHostWorkersAi) {
    aiConfig.workersAiAvailable = false;
    if (!aiConfig.fptApiKey && !aiConfig.typesafeApiKey) {
      if (ctx.nodeUrl && ctx.hasNodeKey) {
        const startedAt = Date.now();
        try {
          const nodeRes = await callCustomerNode(
            env,
            workspaceId,
            ctx,
            "/api/ai/summarize",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                messageId,
                subject: msg.subject,
                text: plainBody,
                from: senderLabel,
                date: msg.receivedAt,
                lang,
              }),
            },
            fetchImpl,
          );
          if (nodeRes.ok) {
            const payload = (await nodeRes.json().catch(() => null)) as Record<string, unknown> | null;
            const normalized = normalizeNodeSummary(payload, Date.now() - startedAt);
            if (normalized) return normalized;
          } else {
            await nodeRes.body?.cancel().catch(() => null);
          }
        } catch {
          // Fall through to BYOC_AI_KEY_REQUIRED when sovereign Worker AI is unavailable.
        }
      }
      throw new AppError(
        400,
        "BYOC_AI_KEY_REQUIRED",
        "Configure your own FPT AI / TypeSafe API key in Console -> AI (or run AI inside your sovereign Worker) to summarize BYOC mail.",
      );
    }
  }
  return summarizeMessageContent(
    env,
    aiConfig,
    {
      subject: msg.subject,
      items: [
        {
          from: senderLabel,
          date: msg.receivedAt,
          text: plainBody,
        },
      ],
      lang,
    },
    fetchImpl,
  );
}

export async function listByocAliases(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ items: ByocMailboxAlias[]; primaryDomain: string | null; domains: string[] }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const rows = await queryCustomerD1<RawByocAliasRow>(
    ctx,
    `SELECT address, label, status, created_at FROM byoc_aliases ORDER BY created_at DESC LIMIT 100`,
    [],
    fetchImpl,
  );
  return {
    items: rows.map((r) => ({
      address: r.address,
      label: r.label ?? null,
      status: r.status || "ACTIVE",
      createdAt: r.created_at,
    })),
    primaryDomain: ctx.primaryDomain,
    domains: ctx.domains,
  };
}

export async function createByocAlias(
  env: Env,
  workspaceId: string,
  input: ByocCreateAliasInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ByocMailboxAlias> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const targetDomain = (input.domain?.trim() || ctx.primaryDomain || "").toLowerCase();
  if (!targetDomain) {
    throw badRequest("No active domain configured for this BYOC workspace.");
  }
  if (!ctx.domains.includes(targetDomain)) {
    throw badRequest(`Domain ${targetDomain} is not configured for this BYOC workspace.`);
  }
  const address = `${input.localPart.trim().toLowerCase()}@${targetDomain}`;
  const createdAt = nowIso();
  await queryCustomerD1(
    ctx,
    `INSERT OR REPLACE INTO byoc_aliases (address, label, status, created_at) VALUES (?, ?, 'ACTIVE', ?)`,
    [address, input.label ?? null, createdAt],
    fetchImpl,
  );
  return {
    address,
    label: input.label ?? null,
    status: "ACTIVE",
    createdAt,
  };
}

export async function patchByocAlias(
  env: Env,
  workspaceId: string,
  address: string,
  input: ByocPatchAliasInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ updated: boolean }> {
  const cleanAddress = address.trim().toLowerCase();
  if (!cleanAddress || !cleanAddress.includes("@")) {
    throw badRequest("Invalid alias address.");
  }
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  if (input.label !== undefined) {
    sets.push("label = ?");
    params.push(input.label === null ? null : input.label.trim() || null);
  }
  if (input.status !== undefined) {
    sets.push("status = ?");
    params.push(input.status);
  }
  if (sets.length === 0) {
    throw badRequest("At least one field to update is required.");
  }

  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const existing = await queryCustomerD1<{ address: string }>(
    ctx,
    `SELECT address FROM byoc_aliases WHERE LOWER(address) = ? LIMIT 1`,
    [cleanAddress],
    fetchImpl,
  );
  if (existing.length === 0) {
    throw notFound("Alias not found.");
  }

  params.push(cleanAddress);
  await queryCustomerD1(
    ctx,
    `UPDATE byoc_aliases SET ${sets.join(", ")} WHERE LOWER(address) = ?`,
    params,
    fetchImpl,
  );
  return { updated: true };
}

export async function deleteByocAlias(
  env: Env,
  workspaceId: string,
  address: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ deleted: boolean }> {
  const cleanAddress = address.trim().toLowerCase();
  if (!cleanAddress || !cleanAddress.includes("@")) {
    throw badRequest("Invalid alias address.");
  }

  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const existing = await queryCustomerD1<{ address: string }>(
    ctx,
    `SELECT address FROM byoc_aliases WHERE LOWER(address) = ? LIMIT 1`,
    [cleanAddress],
    fetchImpl,
  );
  if (existing.length === 0) {
    throw notFound("Alias not found.");
  }

  await queryCustomerD1(
    ctx,
    `DELETE FROM byoc_aliases WHERE LOWER(address) = ?`,
    [cleanAddress],
    fetchImpl,
  );
  return { deleted: true };
}

export async function sendByocMailboxTestEmail(
  env: Env,
  workspaceId: string,
  recipientOverride?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: boolean; to: string }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  if (!ctx.primaryDomain && ctx.domains.length === 0) {
    throw badRequest("No primary domain configured on this BYOC workspace.");
  }

  let domainName = ctx.primaryDomain ?? ctx.domains[0]!;
  let target = ctx.primaryAlias ?? `hello@${domainName}`;

  if (recipientOverride?.trim()) {
    const clean = recipientOverride.trim().toLowerCase();
    const targetDomain = extractEmailDomain(clean);
    if (!targetDomain || !ctx.domains.includes(targetDomain)) {
      throw badRequest(
        `Test email recipient must belong to one of your configured domains (${ctx.domains.join(", ")}).`,
      );
    }
    if (!ctx.activeDomains.has(targetDomain)) {
      throw badRequest(`Domain ${targetDomain} must be active in Cloudflare before dispatching a test email.`);
    }
    const existing = await queryCustomerD1<{ address: string }>(
      ctx,
      `SELECT address FROM byoc_aliases WHERE LOWER(address) = ? AND status = 'ACTIVE' LIMIT 1`,
      [clean],
      fetchImpl,
    ).catch(() => []);
    if (existing.length === 0 && clean !== (ctx.primaryAlias ?? "").toLowerCase()) {
      throw badRequest(`Alias ${clean} is not active in your BYOC mailbox.`);
    }
    domainName = targetDomain;
    target = clean;
  } else if (!ctx.activeDomains.has(domainName.toLowerCase())) {
    throw badRequest(`Domain ${domainName} must be active in Cloudflare before dispatching a test email.`);
  }

  const sent = await sendByocWelcomeTestEmail(env, {
    to: target,
    domainName,
    mailboxUrl: ctx.nodeUrl,
  });
  return { sent, to: target };
}
