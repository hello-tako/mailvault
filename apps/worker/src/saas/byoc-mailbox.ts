import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  AuthVerdict,
  MessageAiDecisionSchema,
  MessageDirection,
  type AiGenerationOutcome,
  type ByocAliasCount,
  type ByocAssignment,
  type ByocAuthResults,
  type ByocBulkMessagesInput,
  type ByocCorrespondent,
  type ByocCreateAliasInput,
  type ByocInternalNote,
  type ByocMailboxAlias,
  type ByocMailboxAttachment,
  type ByocMailboxCounts,
  type ByocMailboxDomainStat,
  type ByocMailboxMessage,
  type ByocMailboxThreadItem,
  type ByocMarkAllReadInput,
  type ByocPatchAliasInput,
  type ByocPatchMessageInput,
  type ByocSendEmailInput,
  type MessageAiDecision,
  type MessageAuth,
  type SmartReplyOption,
} from "@mailvault/shared";
import {
  generateSmartReplyOptions,
  summarizeMessageContent,
  type EmailSummaryResult,
} from "../ai/router";
import { evaluateEmailDecisions } from "../ai/typesafe-jev";
import { resolveWorkspaceAiConfig } from "../db/ai";
import { isDevelopment, type Env } from "../env";
import { AppError, badRequest, forbidden, notFound } from "../lib/errors";
import { sanitizeFilename } from "../lib/filename";
import { log, safeErrorMessage } from "../lib/logging";
import { base64UrlToBytes, bytesToBase64Url, newId, nowIso } from "../lib/util";
import { sanitizeEmailHtmlAsync } from "../security/sanitize-html";
import { sendByocWelcomeTestEmail } from "./auth-mail";
import { byocNodeKeyAad, getValidByocToken } from "./cf-oauth";
import { decryptSecret } from "./crypto";
import { cacheWorkspaceByocAliasCount, planLimitError, requiredPlanFor, type EffectiveEntitlements } from "./entitlements";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const BULK_CHUNK_SIZE = 50;
const NODE_REQUEST_TIMEOUT_MS = 15_000;
const EXECUTABLE_MIME_RE = /(?:javascript|ecmascript|html|svg|xml|xhtml)/i;
const SAFE_INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "text/plain",
]);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const VALID_ASSIGNMENT_STATUSES = new Set<ByocAssignment["status"]>([
  "OPEN",
  "PENDING",
  "RESOLVED",
]);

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

interface ByocDomainRowMeta {
  id: string;
  cfZoneId: string;
  name: string;
  zoneStatus: string;
  mailStatus: string;
  sendingStatus: string;
  sendingDomain: string | null;
  primaryAlias: string | null;
  workerName: string | null;
  customDomain: string | null;
  workersDevUrl: string | null;
  accentColor: string | null;
  displayLabel: string | null;
}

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
  domainRows: ByocDomainRowMeta[];
  domainRowByName: Map<string, ByocDomainRowMeta>;
  activeDomains: Set<string>;
  primaryZoneActive: boolean;
  r2Ready: boolean;
  sendingStatus: string | null;
  recipientMode: string | null;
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
  auth_results_json?: string | null;
  ai_decision_json?: string | null;
  mailbox_domain?: string | null;
  mailbox_address?: string | null;
  has_attachments?: number | null;
  is_read?: number | null;
  starred?: number | null;
  archived?: number | null;
  trashed?: number | null;
  is_spam?: number | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  received_at: string;
  thread_count?: number | null;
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
  total_count: number;
  address: string;
  label?: string | null;
  status: string;
  from_name?: string | null;
  signature_html?: string | null;
  created_at: string;
}

interface RawByocAssignmentRow {
  message_id: string;
  assignee_email?: string | null;
  status: string;
  updated_by?: string | null;
  updated_at: string;
}

interface RawByocNoteRow {
  id: string;
  message_id: string;
  author_email: string;
  author_name?: string | null;
  body: string;
  created_at: string;
}

interface ByocCursor {
  receivedAt: string;
  id: string;
}

const EPHEMERAL_NO_TOKEN_MSG =
  "Kết nối Cloudflare đang ở chế độ Không lưu Token (Zero-Retention). Hãy mở trực tiếp Node độc lập hoặc chuyển sang chế độ Managed.";

const V3_LIST_COLUMNS = `id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
  direction, thread_key, auth_verdict, auth_results_json, ai_decision_json, mailbox_domain, mailbox_address,
  has_attachments, is_read, starred, archived, trashed, is_spam, message_id_header, in_reply_to, received_at`;

const V2_LIST_COLUMNS = `id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
  direction, thread_key, auth_verdict, has_attachments,
  is_read, starred, archived, trashed, is_spam, message_id_header, in_reply_to, received_at`;

const V1_LIST_COLUMNS = `id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
  is_read, starred, archived, trashed, received_at`;

const V3_DETAIL_COLUMNS = `id, sender, sender_name, recipient, subject, preview, text_body, html_body,
  otp_code, raw_key, direction, thread_key, auth_verdict, auth_results_json, ai_decision_json,
  mailbox_domain, mailbox_address, has_attachments, is_read, starred, archived, trashed, is_spam,
  message_id_header, in_reply_to, received_at`;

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

function extractEmailAddress(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const first = text.split(",")[0]?.trim() ?? "";
  if (!first) return null;
  const bracket = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(first);
  const candidate = (bracket?.[1] ?? first).trim().toLowerCase();
  return candidate.includes("@") ? candidate : null;
}

function extractEmailDomain(address: string): string | null {
  const clean = extractEmailAddress(address) ?? address.trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at <= 0 || at === clean.length - 1) return null;
  return clean.slice(at + 1);
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseAuthResultsJson(raw: string | null | undefined): ByocAuthResults | null {
  const obj = parseJsonRecord(raw);
  if (!obj) return null;
  const norm = (v: unknown): ByocAuthResults["spf"] =>
    v === "pass" ||
    v === "fail" ||
    v === "softfail" ||
    v === "neutral" ||
    v === "none" ||
    v === "temperror" ||
    v === "permerror"
      ? v
      : "none";
  return {
    spf: norm(obj.spf),
    dkim: norm(obj.dkim),
    dmarc: norm(obj.dmarc),
    raw: typeof obj.raw === "string" ? obj.raw : null,
  };
}

function mapAssignmentRow(row: RawByocAssignmentRow): ByocAssignment {
  const status = VALID_ASSIGNMENT_STATUSES.has(row.status as ByocAssignment["status"])
    ? (row.status as ByocAssignment["status"])
    : "OPEN";
  return {
    messageId: row.message_id,
    assigneeEmail: row.assignee_email ?? null,
    status,
    updatedBy: row.updated_by ?? null,
    updatedAt: row.updated_at,
  };
}

function mapNoteRow(row: RawByocNoteRow): ByocInternalNote {
  return {
    id: row.id,
    messageId: row.message_id,
    authorEmail: row.author_email,
    authorName: row.author_name ?? null,
    body: row.body,
    createdAt: row.created_at,
  };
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
              primary_domain, primary_alias, zones_json, r2_ready, sending_status, recipient_mode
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
        recipient_mode: string | null;
      }>(),
    env.DB.prepare(
      `SELECT id, cf_zone_id, name, zone_status, mail_status, sending_status,
              sending_domain, primary_alias, worker_name, custom_domain, workers_dev_url,
              accent_color, display_label
         FROM byoc_domains
        WHERE workspace_id = ?1
        ORDER BY created_at ASC`,
    )
      .bind(workspaceId)
      .all<{
        id: string;
        cf_zone_id: string;
        name: string;
        zone_status: string | null;
        mail_status: string | null;
        sending_status: string | null;
        sending_domain: string | null;
        primary_alias: string | null;
        worker_name: string | null;
        custom_domain: string | null;
        workers_dev_url: string | null;
        accent_color: string | null;
        display_label: string | null;
      }>(),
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
  const domainRows: ByocDomainRowMeta[] = [];
  const domainRowByName = new Map<string, ByocDomainRowMeta>();
  if (primaryLower) domainSet.add(primaryLower);
  for (const d of domainRes.results ?? []) {
    const clean = d.name?.trim().toLowerCase();
    if (!clean) continue;
    domainSet.add(clean);
    if (d.zone_status) domainRowStatus.set(clean, d.zone_status.toLowerCase());
    const metaRow: ByocDomainRowMeta = {
      id: d.id,
      cfZoneId: d.cf_zone_id,
      name: clean,
      zoneStatus: d.zone_status ?? "active",
      mailStatus: d.mail_status ?? "READY",
      sendingStatus: d.sending_status ?? "UNKNOWN",
      sendingDomain: d.sending_domain ?? null,
      primaryAlias: d.primary_alias ?? null,
      workerName: d.worker_name ?? null,
      customDomain: d.custom_domain ?? null,
      workersDevUrl: d.workers_dev_url ?? null,
      accentColor: d.accent_color ?? null,
      displayLabel: d.display_label ?? null,
    };
    domainRows.push(metaRow);
    domainRowByName.set(clean, metaRow);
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
    domainRows,
    domainRowByName,
    activeDomains,
    primaryZoneActive,
    r2Ready: Boolean(row.r2_ready),
    sendingStatus: row.sending_status ?? null,
    recipientMode: row.recipient_mode,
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
    if (canFallback && fallbackOrigin && (normalizedPath !== "/api/send" || /TLS handshake failed/i.test(primaryErrMsg))) {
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

function parseAiDecisionJson(raw: string | null | undefined): MessageAiDecision | null {
  const obj = parseJsonRecord(raw);
  if (!obj) return null;
  const parsed = MessageAiDecisionSchema.safeParse(obj);
  return parsed.success ? parsed.data : null;
}

function mapMessageRow(row: RawByocMsgRow): ByocMailboxMessage {
  const direction = row.direction === "OUT" ? "OUT" : "IN";
  const addrSource = direction === "OUT" ? row.sender : row.recipient;
  const mailboxAddress = row.mailbox_address?.trim().toLowerCase() || extractEmailAddress(addrSource);
  const mailboxDomain = row.mailbox_domain?.trim().toLowerCase() || extractEmailDomain(addrSource);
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
    direction,
    threadKey: row.thread_key ?? null,
    authVerdict: row.auth_verdict ?? null,
    authResults: parseAuthResultsJson(row.auth_results_json),
    aiDecision: parseAiDecisionJson(row.ai_decision_json),
    mailboxDomain,
    mailboxAddress,
    hasAttachments: Boolean(row.has_attachments),
    isRead: Boolean(row.is_read),
    starred: Boolean(row.starred),
    archived: Boolean(row.archived),
    trashed: Boolean(row.trashed),
    isSpam: Boolean(row.is_spam),
    messageIdHeader: row.message_id_header ?? null,
    inReplyTo: row.in_reply_to ?? null,
    receivedAt: row.received_at,
    ...(typeof row.thread_count === "number" && row.thread_count > 0
      ? { threadCount: row.thread_count }
      : {}),
  };
}

type SchemaTier = "v3" | "v2" | "v1";

function buildScopeClauses(
  tier: SchemaTier,
  domain: string,
  alias: string,
): { clauses: string[]; params: Array<string | number | null> } {
  const clauses: string[] = [];
  const params: Array<string | number | null> = [];
  if (domain) {
    if (tier === "v3") {
      clauses.push("mailbox_domain = ?");
      params.push(domain);
    } else if (tier === "v2") {
      const escaped = domain.replace(/[\\%_]/g, "\\$&");
      clauses.push(
        "LOWER(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END) LIKE ? ESCAPE '\\'",
      );
      params.push(`%@${escaped}%`);
    } else {
      const escaped = domain.replace(/[\\%_]/g, "\\$&");
      clauses.push("LOWER(recipient) LIKE ? ESCAPE '\\'");
      params.push(`%@${escaped}%`);
    }
  }
  if (alias) {
    if (tier === "v3") {
      clauses.push("mailbox_address = ?");
      params.push(alias);
    } else if (tier === "v2") {
      clauses.push("LOWER(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END) = ?");
      params.push(alias);
    } else {
      clauses.push("LOWER(recipient) = ?");
      params.push(alias);
    }
  }
  return { clauses, params };
}

async function queryScopedCounts(
  ctx: ByocD1Context,
  domain: string,
  alias: string,
  fetchImpl: typeof fetch,
): Promise<ByocMailboxCounts> {
  const runForTier = async (tier: SchemaTier): Promise<RawByocCountsRow[]> => {
    const scope = buildScopeClauses(tier, domain, alias);
    const whereSql = scope.clauses.length > 0 ? ` WHERE ${scope.clauses.join(" AND ")}` : "";
    const baseSql = tier === "v1" ? COUNTS_SQL_V1 : COUNTS_SQL_V2;
    return queryCustomerD1<RawByocCountsRow>(ctx, `${baseSql}${whereSql}`, scope.params, fetchImpl);
  };

  let countRows: RawByocCountsRow[] = [];
  try {
    countRows = await runForTier(domain || alias ? "v3" : "v2");
  } catch (err) {
    if (isMissingColumnError(err)) {
      try {
        countRows = await runForTier(domain || alias ? "v2" : "v1");
      } catch (err2) {
        if (isMissingColumnError(err2)) {
          countRows = await runForTier("v1").catch(() => []);
        }
      }
    }
  }

  const c = countRows[0] ?? {};
  return {
    inbox: Number(c.inbox_count ?? 0),
    unread: Number(c.unread_count ?? 0),
    starred: Number(c.starred_count ?? 0),
    sent: Number(c.sent_count ?? 0),
    archived: Number(c.archived_count ?? 0),
    spam: Number(c.spam_count ?? 0),
    trash: Number(c.trash_count ?? 0),
  };
}

async function queryGlobalMailboxStats(
  ctx: ByocD1Context,
  fetchImpl: typeof fetch,
): Promise<ByocMailboxDomainStat[]> {
  type DomainAggRow = { domain?: string | null; total?: number; unread?: number };

  const sqlV3 = `SELECT
      LOWER(COALESCE(
        NULLIF(mailbox_domain, ''),
        CASE
          WHEN INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '@') > 0
          THEN SUBSTR(
            CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END,
            INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '@') + 1
          )
          ELSE ''
        END
      )) AS domain,
      COUNT(CASE WHEN COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 END) AS total,
      COUNT(CASE WHEN COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 AND COALESCE(is_read, 0) = 0 THEN 1 END) AS unread
    FROM byoc_messages
    GROUP BY 1`;

  const sqlV2 = `SELECT
      LOWER(CASE
        WHEN INSTR(recipient, '@') > 0 THEN SUBSTR(recipient, INSTR(recipient, '@') + 1)
        ELSE ''
      END) AS domain,
      COUNT(CASE WHEN COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 THEN 1 END) AS total,
      COUNT(CASE WHEN COALESCE(direction, 'IN') = 'IN' AND COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0 AND COALESCE(is_read, 0) = 0 THEN 1 END) AS unread
    FROM byoc_messages
    GROUP BY 1`;

  const sqlV1 = `SELECT
      LOWER(CASE
        WHEN INSTR(recipient, '@') > 0 THEN SUBSTR(recipient, INSTR(recipient, '@') + 1)
        ELSE ''
      END) AS domain,
      COUNT(CASE WHEN COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 THEN 1 END) AS total,
      COUNT(CASE WHEN COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 AND COALESCE(is_read, 0) = 0 THEN 1 END) AS unread
    FROM byoc_messages
    GROUP BY 1`;

  let aggRows: DomainAggRow[] = [];
  try {
    aggRows = await queryCustomerD1<DomainAggRow>(ctx, sqlV3, [], fetchImpl);
  } catch (err) {
    if (isMissingColumnError(err)) {
      try {
        aggRows = await queryCustomerD1<DomainAggRow>(ctx, sqlV2, [], fetchImpl);
      } catch (err2) {
        if (isMissingColumnError(err2)) {
          aggRows = await queryCustomerD1<DomainAggRow>(ctx, sqlV1, [], fetchImpl).catch(() => []);
        }
      }
    }
  }

  const countsByDomain = new Map<string, { total: number; unread: number }>();
  for (const r of aggRows) {
    if (typeof r.domain !== "string") continue;
    const dom = r.domain.trim().toLowerCase();
    if (!dom || dom.includes(" ") || dom.includes(",")) continue;
    const prev = countsByDomain.get(dom) ?? { total: 0, unread: 0 };
    countsByDomain.set(dom, {
      total: prev.total + Number(r.total ?? 0),
      unread: prev.unread + Number(r.unread ?? 0),
    });
  }

  const seen = new Set<string>();
  const out: ByocMailboxDomainStat[] = [];

  for (const d of ctx.domainRows) {
    const key = d.name.toLowerCase();
    seen.add(key);
    const stat = countsByDomain.get(key) ?? { total: 0, unread: 0 };
    out.push({
      domain: key,
      mailStatus: d.mailStatus,
      sendingStatus: d.sendingStatus,
      primaryAlias: d.primaryAlias,
      customDomain: d.customDomain,
      accentColor: d.accentColor,
      displayLabel: d.displayLabel,
      total: stat.total,
      unread: stat.unread,
    });
  }

  for (const dom of ctx.domains) {
    const key = dom.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const stat = countsByDomain.get(key) ?? { total: 0, unread: 0 };
    out.push({
      domain: key,
      mailStatus: "READY",
      sendingStatus: ctx.sendingStatus ?? "UNKNOWN",
      primaryAlias: key === ctx.primaryDomain?.toLowerCase() ? ctx.primaryAlias : null,
      customDomain: key === ctx.primaryDomain?.toLowerCase() ? ctx.customDomain : null,
      accentColor: null,
      displayLabel: null,
      total: stat.total,
      unread: stat.unread,
    });
  }

  return out;
}

async function queryGlobalAliasCounts(
  ctx: ByocD1Context,
  fetchImpl: typeof fetch,
): Promise<ByocAliasCount[]> {
  type AliasAggRow = { address?: string | null; unread?: number };

  const sqlV3 = `SELECT
      LOWER(COALESCE(NULLIF(mailbox_address, ''), recipient)) AS address,
      COUNT(*) AS unread
    FROM byoc_messages
    WHERE COALESCE(direction, 'IN') = 'IN'
      AND COALESCE(archived, 0) = 0
      AND COALESCE(trashed, 0) = 0
      AND COALESCE(is_spam, 0) = 0
      AND COALESCE(is_read, 0) = 0
    GROUP BY 1
    ORDER BY unread DESC, address ASC
    LIMIT 200`;

  const sqlV2 = `SELECT
      LOWER(recipient) AS address,
      COUNT(*) AS unread
    FROM byoc_messages
    WHERE COALESCE(direction, 'IN') = 'IN'
      AND COALESCE(archived, 0) = 0
      AND COALESCE(trashed, 0) = 0
      AND COALESCE(is_spam, 0) = 0
      AND COALESCE(is_read, 0) = 0
    GROUP BY 1
    ORDER BY unread DESC, address ASC
    LIMIT 200`;

  const sqlV1 = `SELECT
      LOWER(recipient) AS address,
      COUNT(*) AS unread
    FROM byoc_messages
    WHERE COALESCE(archived, 0) = 0
      AND COALESCE(trashed, 0) = 0
      AND COALESCE(is_read, 0) = 0
    GROUP BY 1
    ORDER BY unread DESC, address ASC
    LIMIT 200`;

  let rows: AliasAggRow[] = [];
  try {
    rows = await queryCustomerD1<AliasAggRow>(ctx, sqlV3, [], fetchImpl);
  } catch (err) {
    if (isMissingColumnError(err)) {
      try {
        rows = await queryCustomerD1<AliasAggRow>(ctx, sqlV2, [], fetchImpl);
      } catch (err2) {
        if (isMissingColumnError(err2)) {
          rows = await queryCustomerD1<AliasAggRow>(ctx, sqlV1, [], fetchImpl).catch(() => []);
        }
      }
    }
  }

  const out: ByocAliasCount[] = [];
  for (const r of rows) {
    if (typeof r.address !== "string") continue;
    const addr = extractEmailAddress(r.address);
    const unread = Number(r.unread ?? 0);
    if (!addr || !Number.isFinite(unread) || unread <= 0) continue;
    out.push({ address: addr, unread });
  }
  return out;
}

export async function listByocMessages(
  env: Env,
  workspaceId: string,
  opts: {
    folder?: ByocMailboxFolder;
    q?: string;
    limit?: number;
    cursor?: string;
    domain?: string;
    alias?: string;
    threaded?: boolean;
  } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  items: ByocMailboxMessage[];
  nextCursor: string | null;
  counts: ByocMailboxCounts;
  mailboxes: ByocMailboxDomainStat[];
  aliasCounts: ByocAliasCount[];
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
  const domain = opts.domain?.trim().toLowerCase() ?? "";
  const alias = opts.alias?.trim().toLowerCase() ?? "";
  const threaded = Boolean(opts.threaded);

  const runListQuery = async (tier: SchemaTier): Promise<RawByocMsgRow[]> => {
    const legacyV1 = tier === "v1";
    if (legacyV1 && (folder === "sent" || folder === "spam")) {
      return [];
    }
    const whereClauses: string[] = [folderWhereClause(folder, legacyV1)];
    const params: Array<string | number | null> = [];

    const scope = buildScopeClauses(tier, domain, alias);
    whereClauses.push(...scope.clauses);
    params.push(...scope.params);

    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      whereClauses.push(
        "(LOWER(subject) LIKE ? ESCAPE '\\' OR LOWER(sender) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(sender_name, '')) LIKE ? ESCAPE '\\' OR LOWER(recipient) LIKE ? ESCAPE '\\' OR LOWER(preview) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(text_body, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like, like);
    }

    const whereNoCursorSql = whereClauses.join(" AND ");
    const noCursorParams = [...params];

    if (cursor) {
      whereClauses.push("(received_at < ? OR (received_at = ? AND id < ?))");
      params.push(cursor.receivedAt, cursor.receivedAt, cursor.id);
    }

    const whereSql = `WHERE ${whereClauses.join(" AND ")}`;
    const columns =
      tier === "v3" ? V3_LIST_COLUMNS : tier === "v2" ? V2_LIST_COLUMNS : V1_LIST_COLUMNS;

    if (threaded && !legacyV1) {
      const threadParams = [...params, ...noCursorParams, limit + 1];
      return queryCustomerD1<RawByocMsgRow>(
        ctx,
        `SELECT ${columns},
                (SELECT COUNT(*)
                   FROM byoc_messages t
                  WHERE COALESCE(t.trashed, 0) = 0
                    AND COALESCE(NULLIF(t.thread_key, ''), t.id) = COALESCE(NULLIF(byoc_messages.thread_key, ''), byoc_messages.id)) AS thread_count
           FROM byoc_messages
           ${whereSql}
            AND id IN (
              SELECT id FROM (
                SELECT id,
                       ROW_NUMBER() OVER (
                         PARTITION BY COALESCE(NULLIF(thread_key, ''), id)
                         ORDER BY received_at DESC, id DESC
                       ) AS rn
                  FROM byoc_messages
                 WHERE ${whereNoCursorSql}
              ) WHERE rn = 1
            )
          ORDER BY received_at DESC, id DESC
          LIMIT ?`,
        threadParams,
        fetchImpl,
      );
    }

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

  const [rawRows, counts, mailboxes, aliasCounts] = await Promise.all([
    runListQuery("v3").catch((err) => {
      if (isMissingColumnError(err)) {
        return runListQuery("v2").catch((err2) => {
          if (isMissingColumnError(err2)) {
            return runListQuery("v1");
          }
          throw err2;
        });
      }
      throw err;
    }),
    queryScopedCounts(ctx, domain, alias, fetchImpl),
    queryGlobalMailboxStats(ctx, fetchImpl),
    queryGlobalAliasCounts(ctx, fetchImpl),
  ]);

  let rows = rawRows;
  if (threaded) {
    // Defensive dedup in case a v1 DB or mock returned ungrouped thread rows.
    const seenThreads = new Map<string, RawByocMsgRow>();
    const threadTotals = new Map<string, number>();
    for (const r of rawRows) {
      const key = r.thread_key?.trim() || r.id;
      threadTotals.set(key, (threadTotals.get(key) ?? 0) + 1);
      if (!seenThreads.has(key)) {
        seenThreads.set(key, r);
      }
    }
    rows = Array.from(seenThreads.entries()).map(([key, r]) => ({
      ...r,
      thread_count:
        typeof r.thread_count === "number" && r.thread_count > 0
          ? r.thread_count
          : (threadTotals.get(key) ?? 1),
    }));
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeCursor(lastRow.received_at, lastRow.id) : null;

  return {
    items: pageRows.map(mapMessageRow),
    nextCursor,
    counts,
    mailboxes,
    aliasCounts,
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

export async function getByocCounters(
  env: Env,
  workspaceId: string,
  opts: { domain?: string; alias?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  counts: ByocMailboxCounts;
  mailboxes: ByocMailboxDomainStat[];
  aliasCounts: ByocAliasCount[];
  canSend: boolean;
}> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const domain = opts.domain?.trim().toLowerCase() ?? "";
  const alias = opts.alias?.trim().toLowerCase() ?? "";
  const [counts, mailboxes, aliasCounts] = await Promise.all([
    queryScopedCounts(ctx, domain, alias, fetchImpl),
    queryGlobalMailboxStats(ctx, fetchImpl),
    queryGlobalAliasCounts(ctx, fetchImpl),
  ]);
  return { counts, mailboxes, aliasCounts, canSend: ctx.canSend };
}

export async function markAllByocRead(
  env: Env,
  workspaceId: string,
  input: ByocMarkAllReadInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ affected: number }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const folder = (input.folder ?? "inbox") as ByocMailboxFolder;
  const domain = input.domain?.trim().toLowerCase() ?? "";
  const alias = input.alias?.trim().toLowerCase() ?? "";
  const q = input.q?.trim().toLowerCase() ?? "";

  const runUpdate = async (tier: SchemaTier): Promise<number> => {
    const legacyV1 = tier === "v1";
    if (legacyV1 && (folder === "sent" || folder === "spam")) return 0;
    const whereClauses: string[] = [folderWhereClause(folder, legacyV1), "COALESCE(is_read, 0) = 0"];
    const params: Array<string | number | null> = [];
    const scope = buildScopeClauses(tier, domain, alias);
    whereClauses.push(...scope.clauses);
    params.push(...scope.params);
    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      whereClauses.push(
        "(LOWER(subject) LIKE ? ESCAPE '\\' OR LOWER(sender) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(sender_name, '')) LIKE ? ESCAPE '\\' OR LOWER(recipient) LIKE ? ESCAPE '\\' OR LOWER(preview) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(text_body, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like, like);
    }
    const out = await queryCustomerD1WithMeta(
      ctx,
      `UPDATE byoc_messages SET is_read = 1 WHERE ${whereClauses.join(" AND ")}`,
      params,
      fetchImpl,
    );
    return Number(out.changes ?? 0);
  };

  try {
    const affected = await runUpdate("v3");
    return { affected };
  } catch (err) {
    if (isMissingColumnError(err)) {
      try {
        const affected = await runUpdate("v2");
        return { affected };
      } catch (err2) {
        if (isMissingColumnError(err2)) {
          const affected = await runUpdate("v1");
          return { affected };
        }
        throw err2;
      }
    }
    throw err;
  }
}

export async function listByocCorrespondents(
  env: Env,
  workspaceId: string,
  opts: { q?: string; limit?: number } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ items: ByocCorrespondent[] }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const q = opts.q?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 100);

  type RawRow = {
    direction?: string | null;
    sender: string;
    sender_name?: string | null;
    recipient: string;
    received_at: string;
  };

  let rows: RawRow[];
  try {
    rows = await queryCustomerD1<RawRow>(
      ctx,
      `SELECT direction, sender, sender_name, recipient, received_at
         FROM byoc_messages
        WHERE COALESCE(trashed, 0) = 0 AND COALESCE(is_spam, 0) = 0
        ORDER BY received_at DESC
        LIMIT 500`,
      [],
      fetchImpl,
    );
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    rows = await queryCustomerD1<RawRow>(
      ctx,
      `SELECT sender, sender_name, recipient, received_at
         FROM byoc_messages
        WHERE COALESCE(trashed, 0) = 0
        ORDER BY received_at DESC
        LIMIT 500`,
      [],
      fetchImpl,
    );
  }

  const map = new Map<string, ByocCorrespondent & { count: number }>();
  const record = (rawAddr: string, name: string | null, at: string, outgoing: boolean) => {
    const addr = extractEmailAddress(rawAddr);
    if (!addr || !EMAIL_RE.test(addr)) return;
    if (q && !addr.includes(q) && !(name ?? "").toLowerCase().includes(q)) return;
    const prev = map.get(addr);
    if (!prev) {
      map.set(addr, { address: addr, name: name || null, lastSeen: at, outgoing, count: 1 });
    } else {
      prev.count += 1;
      if (!prev.name && name) prev.name = name;
      if (outgoing) prev.outgoing = true;
      if (at > prev.lastSeen) prev.lastSeen = at;
    }
  };

  for (const r of rows) {
    if (r.direction === "OUT") {
      for (const part of r.recipient.split(",")) {
        record(part, null, r.received_at, true);
      }
    } else {
      record(r.sender, r.sender_name ?? null, r.received_at, false);
    }
  }

  const items: ByocCorrespondent[] = Array.from(map.values())
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || b.count - a.count)
    .slice(0, limit)
    .map(({ address, name, lastSeen, outgoing }) => ({ address, name, lastSeen, outgoing }));

  return { items };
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
      `SELECT ${V3_DETAIL_COLUMNS}
         FROM byoc_messages
        WHERE id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    );
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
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
    } catch (err2) {
      if (!isMissingColumnError(err2)) throw err2;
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
  }

  const row = rows[0];
  if (!row) throw notFound("Email message not found in your Cloudflare D1.");

  const shouldMarkRead = !row.is_read && opts.markRead !== false;
  const threadKey = row.thread_key?.trim() || null;

  const [, attachmentRows, threadRows, assignmentRows, noteRows] = await Promise.all([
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
    queryCustomerD1<RawByocAssignmentRow>(
      ctx,
      `SELECT message_id, assignee_email, status, updated_by, updated_at
         FROM byoc_assignments
        WHERE message_id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    ).catch((err) => {
      if (isMissingTableError(err) || isMissingColumnError(err)) return [];
      return [];
    }),
    queryCustomerD1<RawByocNoteRow>(
      ctx,
      `SELECT id, message_id, author_email, author_name, body, created_at
         FROM byoc_internal_notes
        WHERE message_id = ?
        ORDER BY created_at ASC`,
      [messageId],
      fetchImpl,
    ).catch((err) => {
      if (isMissingTableError(err) || isMissingColumnError(err)) return [];
      return [];
    }),
  ]);

  if (shouldMarkRead) {
    row.is_read = 1;
  }

  const mapped = mapMessageRow(row);
  if (row.direction === "OUT") {
    mapped.deliveries = await queryCustomerD1<{address:string;status:string}>(ctx,
      "SELECT address,status FROM byoc_deliveries WHERE message_id=? AND address IS NOT NULL ORDER BY address",
      [messageId],fetchImpl).catch(err => {
        if (isMissingTableError(err)) return [];
        throw err;
      });
  }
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

  const validAssignment = assignmentRows.find((a) => typeof a.message_id === "string" && a.message_id);
  mapped.assignment = validAssignment ? mapAssignmentRow(validAssignment) : null;
  mapped.notes = noteRows
    .filter((n) => typeof n.id === "string" && typeof n.body === "string")
    .map(mapNoteRow);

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

export async function findByocReceipt(env: Env, workspaceId: string, commandId: string) {
  const ctx = await resolveByocD1Context(env, workspaceId, fetch);
  const [row] = await queryCustomerD1<{value: string}>(ctx,
    "SELECT value FROM byoc_meta WHERE key = ?", [`send:${commandId}`], fetch);
  if (!row?.value) return null;
  const { result } = JSON.parse(row.value);
  return typeof result?.id === "string" && result.sent === true
    ? { id: result.id, messageId: result.messageId ?? null, sent: true } : null;
}

/** Read receipts only. A lost ACK must never trigger another delivery. */
export async function reconcileByocSends(env: Env) {
  const now = new Date().toISOString();
  const before = new Date(Date.now() - 300000).toISOString();
  const {results} = await env.DB.prepare(`SELECT workspace_id,operation_id FROM byoc_sends
    WHERE state IN ('UNKNOWN','DISPATCHING') AND updated_at<?1 AND (last_checked_at IS NULL OR last_checked_at<?1)
    ORDER BY last_checked_at,updated_at LIMIT 10`)
    .bind(before).all<{workspace_id:string; operation_id:string}>();
  for (const {workspace_id:ws,operation_id:id} of results) {
    const claimed = await env.DB.prepare(`UPDATE byoc_sends SET last_checked_at=?3
      WHERE workspace_id=?1 AND operation_id=?2 AND state IN ('UNKNOWN','DISPATCHING')
        AND (last_checked_at IS NULL OR last_checked_at<?4) RETURNING state`).bind(ws,id,now,before).first();
    if (!claimed) continue;
    const receipt = await findByocReceipt(env,ws,id).catch(()=>null);
    if (receipt) await env.DB.prepare(`UPDATE byoc_sends SET state='ACCEPTED',result=?3,updated_at=?4
      WHERE workspace_id=?1 AND operation_id=?2 AND state IN ('UNKNOWN','DISPATCHING')`)
      .bind(ws,id,JSON.stringify(receipt),now).run();
  }
}

async function checkVerifiedRecipients(ctx: ByocD1Context, input: ByocSendEmailInput, fetchImpl: typeof fetch) {
  const missing = new Set([...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])].map(a => a.toLowerCase()));
  const endpoint = `${CF_API_BASE}/accounts/${encodeURIComponent(ctx.cfAccountId)}/email/routing/addresses`;
  const signal = AbortSignal.timeout(10_000);
  const unavailable = new AppError(424, "BYOC_VERIFICATION_UNAVAILABLE", "Cannot verify Cloudflare destination addresses.");
  // ponytail: bound each preflight to 1,000 addresses. Use a synced directory for larger accounts.
  for (let page = 1; page <= 20; page++) {
    const res = await fetchImpl(`${endpoint}?verified=true&per_page=50&page=${page}`, {
      headers: { Authorization: `Bearer ${ctx.apiToken}` }, signal,
    }).catch(() => null);
    if (!res?.ok) throw unavailable;
    const data = await res.json<{
      success: boolean;
      result: Array<{ email: string; verified: string | null }>;
      result_info?: { total_pages?: number };
    }>().catch(() => null);
    if (!data?.success || !Array.isArray(data.result)) throw unavailable;
    for (const row of data.result) {
      if (typeof row?.email === "string" && row.verified && Number.isFinite(Date.parse(row.verified)))
        missing.delete(row.email.toLowerCase());
    }
    if (!missing.size) return;
    if (data.result_info?.total_pages != null ? page >= data.result_info.total_pages : data.result.length < 50)
      throw new AppError(403, "BYOC_UNVERIFIED_RECIPIENT", "Cloudflare requires all To, Cc and Bcc addresses to be verified.");
  }
  throw unavailable;
}

export async function sendByocEmail(
  env: Env,
  workspaceId: string,
  input: ByocSendEmailInput,
  fetchImpl: typeof fetch = fetch,
  commandId?: string,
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
  const domainMeta = ctx.domainRowByName.get(fromDomain);
  const domainSendStatus = (domainMeta?.sendingStatus ?? "UNKNOWN").toUpperCase();
  const connSendStatus = (ctx.sendingStatus ?? "UNKNOWN").toUpperCase();
  const domainSendingAllowed =
    domainSendStatus === "ENABLED" ||
    domainSendStatus === "READY" ||
    (!domainMeta && domainSendStatus === "UNKNOWN" && (connSendStatus === "READY" || connSendStatus === "ENABLED"));
  if (!domainSendingAllowed || (domainMeta && domainMeta.zoneStatus !== "active")) {
    throw new AppError(
      400,
      "BYOC_SENDING_NOT_ENABLED",
      `Outbound email sending is not enabled for domain ${fromDomain} (status: ${domainSendStatus}).`,
    );
  }
  if (!ctx.nodeUrl || !ctx.hasNodeKey) {
    throw new AppError(
      400,
      "BYOC_SEND_UNAVAILABLE",
      "Outbound sending requires a deployed sovereign Worker with a stored access key.",
    );
  }

  if (ctx.recipientMode === "verified_only") await checkVerifiedRecipients(ctx, input, fetchImpl);

  const res = await callCustomerNode(
    env,
    workspaceId,
    ctx,
    "/api/send",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(commandId ? { "Idempotency-Key": commandId } : {}) },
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
        403,
        "BYOC_NODE_AUTH_FAILED",
        "Sovereign Worker rejected the access key or sender.",
      );
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 409) {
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
  if (!data?.id || typeof data.id !== "string") throw new AppError(502, "BYOC_SEND_UNKNOWN", "Missing send acknowledgement.");
  return {
    id: data.id,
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
  opts: { inline?: boolean } = {},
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
  let dispositionType: "attachment" | "inline" = "attachment";
  if (kind === "attachment") {
    const upstreamType = (res.headers.get("content-type") ?? "application/octet-stream")
      .replace(/[\r\n]/g, "")
      .trim();
    const baseType = (upstreamType.split(";")[0] ?? "").trim().toLowerCase();
    const isExecutable = !baseType || EXECUTABLE_MIME_RE.test(baseType);
    contentType = isExecutable ? "application/octet-stream" : upstreamType;
    if (opts.inline && !isExecutable && SAFE_INLINE_MIMES.has(baseType)) {
      dispositionType = "inline";
      contentType = baseType;
    }
  }

  const headers = new Headers({
    "Content-Type": contentType,
    "Content-Disposition": `${dispositionType}; filename="${safeName}"`,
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
  opts: { inline?: boolean } = {},
): Promise<Response> {
  return proxyCustomerDownload(
    env,
    workspaceId,
    `/api/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    "attachment",
    sanitizeFilename(attachmentId) || "attachment",
    fetchImpl,
    opts,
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

export async function smartReplyByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  input: { lang?: "vi" | "en" | "ja"; instruction?: string } = {},
  fetchImpl: typeof fetch = fetch,
  opts: { allowHostWorkersAi?: boolean } = {},
): Promise<AiGenerationOutcome<{ replies: SmartReplyOption[] }>> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const msg = await getByocMessageWithCtx(ctx, messageId, { markRead: false }, fetchImpl);
  const plainBody =
    msg.textBody?.trim() ||
    (msg.htmlBody ? msg.htmlBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "") ||
    msg.preview;
  const senderLabel = msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender;

  const aiConfig = await resolveWorkspaceAiConfig(env, workspaceId, {
    allowHostFallback: Boolean(opts.allowHostWorkersAi),
  });
  if (!opts.allowHostWorkersAi) {
    aiConfig.workersAiAvailable = false;
    if (!aiConfig.fptApiKey) {
      throw new AppError(
        400,
        "BYOC_AI_KEY_REQUIRED",
        "Configure your own FPT AI API key in Console -> AI to generate smart replies for BYOC mail.",
      );
    }
  }

  return generateSmartReplyOptions(
    env,
    aiConfig,
    {
      subject: msg.subject,
      sender: senderLabel,
      recipientAlias: msg.recipient,
      body: plainBody,
      lang: input.lang ?? "vi",
      instruction: input.instruction,
    },
    fetchImpl,
  );
}

function mapByocAuthToMessageAuth(
  authResults: ByocAuthResults | null | undefined,
  verdict: AuthVerdict,
): MessageAuth | null {
  if (!authResults) return null;
  return {
    verdict,
    spf: authResults.spf === "none" ? null : authResults.spf,
    dkim: authResults.dkim === "none" ? null : authResults.dkim,
    dmarc: authResults.dmarc === "none" ? null : authResults.dmarc,
    alignedPass: {
      spf: authResults.spf === "pass",
      dkim: authResults.dkim === "pass",
      dmarc: authResults.dmarc === "pass",
    },
    envelopeMismatch: false,
    observed: Boolean(authResults.raw),
    reasons: [],
    evidence: [],
  };
}

export async function analyzeByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
  opts: { allowHostWorkersAi?: boolean } = {},
): Promise<{ decision: MessageAiDecision; persisted: boolean }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const msg = await getByocMessageWithCtx(ctx, messageId, { markRead: false }, fetchImpl);
  const plainBody =
    msg.textBody?.trim() ||
    (msg.htmlBody ? msg.htmlBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "") ||
    msg.preview;

  const aiConfig = await resolveWorkspaceAiConfig(env, workspaceId, {
    allowHostFallback: Boolean(opts.allowHostWorkersAi),
  });

  const verdict: AuthVerdict =
    msg.authVerdict === "PASS"
      ? AuthVerdict.Trusted
      : msg.authVerdict === "FAIL"
        ? AuthVerdict.Spoofed
        : AuthVerdict.Unverified;

  const decision = await evaluateEmailDecisions(
    {
      subject: msg.subject,
      envelopeFrom: msg.sender,
      headerFrom: msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender,
      replyTo: null,
      aliasAddress: msg.mailboxAddress ?? msg.recipient,
      direction: msg.direction === "OUT" ? MessageDirection.Out : MessageDirection.In,
      authVerdict: verdict,
      auth: mapByocAuthToMessageAuth(msg.authResults, verdict),
      hasAttachments: Boolean(msg.hasAttachments),
      attachmentNames: (msg.attachments ?? []).map((a) => a.filename),
      codeCount: msg.otpCode ? 1 : 0,
      textExcerpt: plainBody.slice(0, 2000),
    },
    aiConfig,
    {
      fetchImpl,
      allowLocalDev: isDevelopment(env),
      allowFallback: true,
    },
  );

  let persisted = false;
  try {
    await queryCustomerD1(
      ctx,
      `UPDATE byoc_messages SET ai_decision_json = ? WHERE id = ?`,
      [JSON.stringify(decision), messageId],
      fetchImpl,
    );
    persisted = true;
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
  }

  return { decision, persisted };
}

async function ensureCustomerSharedInboxTables(
  ctx: ByocD1Context,
  fetchImpl: typeof fetch,
): Promise<void> {
  await queryCustomerD1(
    ctx,
    `CREATE TABLE IF NOT EXISTS byoc_assignments (
      message_id TEXT PRIMARY KEY,
      assignee_email TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      updated_by TEXT,
      updated_at TEXT NOT NULL
    )`,
    [],
    fetchImpl,
  );
  await queryCustomerD1(
    ctx,
    `CREATE TABLE IF NOT EXISTS byoc_internal_notes (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      author_email TEXT NOT NULL,
      author_name TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    [],
    fetchImpl,
  );
}

async function assertCustomerMessageExists(
  ctx: ByocD1Context,
  messageId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const existing = await queryCustomerD1<{ id: string }>(
    ctx,
    `SELECT id FROM byoc_messages WHERE id = ? LIMIT 1`,
    [messageId],
    fetchImpl,
  );
  if (existing.length === 0) {
    throw notFound("Email message not found in your Cloudflare D1.");
  }
}

export async function getByocAssignment(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ assignment: ByocAssignment | null }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  await assertCustomerMessageExists(ctx, messageId, fetchImpl);
  try {
    const rows = await queryCustomerD1<RawByocAssignmentRow>(
      ctx,
      `SELECT message_id, assignee_email, status, updated_by, updated_at
         FROM byoc_assignments
        WHERE message_id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    );
    const valid = rows.find((r) => typeof r.message_id === "string" && r.message_id);
    return { assignment: valid ? mapAssignmentRow(valid) : null };
  } catch (err) {
    if (isMissingTableError(err)) return { assignment: null };
    throw err;
  }
}

export async function putByocAssignment(
  env: Env,
  workspaceId: string,
  messageId: string,
  input: { assigneeEmail?: string | null; status?: ByocAssignment["status"] },
  actorEmail: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ assignment: ByocAssignment }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  await assertCustomerMessageExists(ctx, messageId, fetchImpl);

  const loadExisting = async (): Promise<RawByocAssignmentRow | null> => {
    const rows = await queryCustomerD1<RawByocAssignmentRow>(
      ctx,
      `SELECT message_id, assignee_email, status, updated_by, updated_at
         FROM byoc_assignments
        WHERE message_id = ?
        LIMIT 1`,
      [messageId],
      fetchImpl,
    );
    return rows.find((r) => typeof r.message_id === "string" && r.message_id) ?? null;
  };

  let existing: RawByocAssignmentRow | null = null;
  try {
    existing = await loadExisting();
  } catch (err) {
    if (isMissingTableError(err)) {
      await ensureCustomerSharedInboxTables(ctx, fetchImpl);
    } else {
      throw err;
    }
  }

  let assigneeEmail = existing?.assignee_email ?? null;
  if (input.assigneeEmail !== undefined) {
    if (input.assigneeEmail === null || input.assigneeEmail.trim() === "") {
      assigneeEmail = null;
    } else {
      const cleaned = input.assigneeEmail.trim().toLowerCase();
      if (!EMAIL_RE.test(cleaned)) throw badRequest("Invalid assignee email.");
      assigneeEmail = cleaned;
    }
  }

  const status: ByocAssignment["status"] =
    input.status ??
    (existing && VALID_ASSIGNMENT_STATUSES.has(existing.status as ByocAssignment["status"])
      ? (existing.status as ByocAssignment["status"])
      : "OPEN");
  const updatedBy = actorEmail.trim().toLowerCase();
  const updatedAt = nowIso();

  await queryCustomerD1(
    ctx,
    `INSERT INTO byoc_assignments (message_id, assignee_email, status, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       assignee_email = excluded.assignee_email,
       status = excluded.status,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [messageId, assigneeEmail, status, updatedBy, updatedAt],
    fetchImpl,
  );

  return {
    assignment: {
      messageId,
      assigneeEmail,
      status,
      updatedBy,
      updatedAt,
    },
  };
}

export async function listByocNotes(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ items: ByocInternalNote[] }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  await assertCustomerMessageExists(ctx, messageId, fetchImpl);
  try {
    const rows = await queryCustomerD1<RawByocNoteRow>(
      ctx,
      `SELECT id, message_id, author_email, author_name, body, created_at
         FROM byoc_internal_notes
        WHERE message_id = ?
        ORDER BY created_at ASC`,
      [messageId],
      fetchImpl,
    );
    return {
      items: rows
        .filter((r) => typeof r.id === "string" && typeof r.body === "string")
        .map(mapNoteRow),
    };
  } catch (err) {
    if (isMissingTableError(err)) return { items: [] };
    throw err;
  }
}

export async function addByocNote(
  env: Env,
  workspaceId: string,
  messageId: string,
  body: string,
  actor: { email: string; displayName?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<{ note: ByocInternalNote }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  await assertCustomerMessageExists(ctx, messageId, fetchImpl);

  const trimmed = body.trim();
  if (!trimmed) throw badRequest("Note body is required.");
  const clipped = trimmed.slice(0, 4000);
  const id = newId();
  const createdAt = nowIso();
  const authorEmail = actor.email.trim().toLowerCase();
  const authorName = actor.displayName?.trim().slice(0, 120) || null;

  const insertSql = `INSERT INTO byoc_internal_notes (id, message_id, author_email, author_name, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`;
  try {
    await queryCustomerD1(
      ctx,
      insertSql,
      [id, messageId, authorEmail, authorName, clipped, createdAt],
      fetchImpl,
    );
  } catch (err) {
    if (isMissingTableError(err)) {
      await ensureCustomerSharedInboxTables(ctx, fetchImpl);
      await queryCustomerD1(
        ctx,
        insertSql,
        [id, messageId, authorEmail, authorName, clipped, createdAt],
        fetchImpl,
      );
    } else {
      throw err;
    }
  }

  return {
    note: {
      id,
      messageId,
      authorEmail,
      authorName,
      body: clipped,
      createdAt,
    },
  };
}

export async function deleteByocNote(
  env: Env,
  workspaceId: string,
  messageId: string,
  noteId: string,
  actor: { email: string; isAdminOrOwner: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<{ deleted: true; id: string }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  let rows: RawByocNoteRow[];
  try {
    rows = await queryCustomerD1<RawByocNoteRow>(
      ctx,
      `SELECT id, message_id, author_email, author_name, body, created_at
         FROM byoc_internal_notes
        WHERE id = ? AND message_id = ?
        LIMIT 1`,
      [noteId, messageId],
      fetchImpl,
    );
  } catch (err) {
    if (isMissingTableError(err)) throw notFound("Note not found.");
    throw err;
  }

  const existing = rows[0];
  if (!existing) throw notFound("Note not found.");
  if (
    !actor.isAdminOrOwner &&
    existing.author_email.trim().toLowerCase() !== actor.email.trim().toLowerCase()
  ) {
    throw forbidden("You can only delete your own internal notes.");
  }

  await queryCustomerD1(
    ctx,
    `DELETE FROM byoc_internal_notes WHERE id = ? AND message_id = ?`,
    [noteId, messageId],
    fetchImpl,
  );
  return { deleted: true, id: noteId };
}

export async function listByocAliases(
  env: Env,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
  after = "",
): Promise<{ items: ByocMailboxAlias[]; total: number; primaryDomain: string | null; domains: string[] }> {
  const ctx = await resolveByocD1Context(env, workspaceId, fetchImpl);
  const page = (identity: boolean) => queryCustomerD1<RawByocAliasRow>(
    ctx,
    `SELECT address, label, status, ${identity ? "from_name, signature_html," : ""} created_at,
       (SELECT COUNT(*) FROM byoc_aliases) AS total_count
     FROM byoc_aliases WHERE address > ? ORDER BY address LIMIT 100`,
    [after], fetchImpl,
  );
  let rows: RawByocAliasRow[];
  try {
    rows = await page(true);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    rows = await page(false);
  }
  return {
    total: Number(rows[0]?.total_count ?? rows.length),
    items: rows.map((r) => ({
      address: r.address,
      label: r.label ?? null,
      status: r.status || "ACTIVE",
      fromName: r.from_name ?? null,
      signatureHtml: r.signature_html ?? null,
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
  eff: EffectiveEntitlements,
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
  const fromName = input.fromName?.trim() || null;
  const signatureHtml = input.signatureHtml?.trim()
    ? (await sanitizeEmailHtmlAsync(input.signatureHtml.trim(), { allowRemoteImages: false })).slice(0, 8000)
    : null;

  // The list is paginated. Admit one new address atomically in the customer's D1.
  const limit = eff.entitlements.aliasesLimit;
  const insert = (identity: boolean) =>
    queryCustomerD1<{ address: string }>(
      ctx,
      `INSERT INTO byoc_aliases (address, label, status, created_at${identity ? ", from_name, signature_html" : ""})
       SELECT ?, ?, 'ACTIVE', ?${identity ? ", ?, ?" : ""}
       WHERE ? OR (SELECT COUNT(*) FROM byoc_aliases) < ?
       ON CONFLICT(address) DO NOTHING
       RETURNING address`,
      [address, input.label ?? null, createdAt, ...(identity ? [fromName, signatureHtml] : []),
        Number(eff.isSelfHostedExempt), limit],
      fetchImpl,
    );
  const identity = fromName !== null || signatureHtml !== null;
  const inserted = await insert(identity).catch((err) => {
    if (!identity || !isMissingColumnError(err)) throw err;
    return insert(false);
  });
  const counts = await queryCustomerD1<{ total: number; present: number }>(
    ctx, "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE address = ?) AS present FROM byoc_aliases",
    [address], fetchImpl,
  ).catch(() => []);
  const total = counts[0]?.total;
  if (typeof total === "number") await cacheWorkspaceByocAliasCount(env.DB, workspaceId, total);
  if (!inserted.length) {
    if (counts[0]?.present) throw new AppError(409, "ALIAS_EXISTS", "This alias already exists.");
    const current = total ?? limit;
    throw planLimitError(
      `Alias limit reached (${current}/${limit}) for your ${eff.effectivePlan} plan.`,
      {
        feature: "aliasesLimit", currentPlan: eff.effectivePlan, limit, current,
        requiredPlan: requiredPlanFor((e) => e.aliasesLimit > current),
      },
    );
  }
  return {
    address,
    label: input.label ?? null,
    status: "ACTIVE",
    fromName,
    signatureHtml,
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
  if (input.fromName !== undefined) {
    sets.push("from_name = ?");
    params.push(input.fromName === null ? null : input.fromName.trim() || null);
  }
  if (input.signatureHtml !== undefined) {
    sets.push("signature_html = ?");
    const sig =
      input.signatureHtml === null || !input.signatureHtml.trim()
        ? null
        : (await sanitizeEmailHtmlAsync(input.signatureHtml.trim(), { allowRemoteImages: false })).slice(
            0,
            8000,
          );
    params.push(sig);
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
  try {
    await queryCustomerD1(
      ctx,
      `UPDATE byoc_aliases SET ${sets.join(", ")} WHERE LOWER(address) = ?`,
      params,
      fetchImpl,
    );
  } catch (err) {
    if (isMissingColumnError(err)) {
      throw new AppError(
        400,
        "BYOC_SCHEMA_OUTDATED",
        "Your sovereign mailbox database needs a schema v3 update before saving sender identity or signature.",
      );
    }
    throw err;
  }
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
