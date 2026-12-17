import type {
  ByocCreateAliasInput,
  ByocMailboxAlias,
  ByocMailboxMessage,
  ByocPatchMessageInput,
} from "@mailvault/shared";
import { summarizeMessageContent } from "../ai/router";
import { resolveWorkspaceAiConfig } from "../db/ai";
import type { Env } from "../env";
import { AppError, badRequest, notFound } from "../lib/errors";
import { nowIso } from "../lib/util";
import { sanitizeEmailHtmlAsync } from "../security/sanitize-html";
import { sendByocWelcomeTestEmail } from "./auth-mail";
import { decryptSecret } from "./crypto";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export type ByocMailboxFolder = "inbox" | "unread" | "starred" | "archived" | "trash" | "all";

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
  primaryZoneActive: boolean;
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
  is_read?: number | null;
  starred?: number | null;
  archived?: number | null;
  trashed?: number | null;
  received_at: string;
}

interface RawByocAliasRow {
  address: string;
  label?: string | null;
  status: string;
  created_at: string;
}

async function resolveByocD1Context(env: Env, workspaceId: string): Promise<ByocD1Context> {
  const row = await env.DB.prepare(
    `SELECT cf_account_id, encrypted_token, d1_database_id, worker_name, custom_domain,
            workers_dev_url, primary_domain, primary_alias, zones_json
       FROM byoc_connections
      WHERE workspace_id = ?1`,
  )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      encrypted_token: string | null;
      d1_database_id: string | null;
      worker_name: string | null;
      custom_domain: string | null;
      workers_dev_url: string | null;
      primary_domain: string | null;
      primary_alias: string | null;
      zones_json: string | null;
    }>();

  if (!row || !row.d1_database_id) {
    throw new AppError(
      400,
      "BYOC_NOT_READY",
      "Hạ tầng Cloudflare BYOC chưa được khởi tạo. Vui lòng hoàn tất bước Thiết lập 60 giây trước.",
    );
  }
  if (!row.encrypted_token) {
    throw new AppError(
      400,
      "BYOC_EPHEMERAL_NO_TOKEN",
      "Kết nối Cloudflare đang ở chế độ Không lưu Token (Zero-Retention). Hãy mở trực tiếp Node độc lập hoặc chuyển sang chế độ Managed.",
    );
  }

  const apiToken = await decryptSecret(
    env,
    row.encrypted_token,
    `workspace:${workspaceId}:byoc-cf-token`,
  );

  // Never embed OWNER_ACCESS_KEY in URLs returned by API responses.
  const nodeUrl: string | null = row.custom_domain
    ? `https://${row.custom_domain}`
    : row.workers_dev_url ?? null;

  let primaryZoneActive = false;
  if (row.primary_domain) {
    try {
      const zones = JSON.parse(row.zones_json || "[]") as Array<{ name?: string; status?: string }>;
      const matched = zones.find(
        (z) => z.name?.toLowerCase() === row.primary_domain!.toLowerCase(),
      );
      primaryZoneActive = matched ? matched.status === "active" : false;
    } catch {
      primaryZoneActive = false;
    }
  }

  return {
    workspaceId,
    cfAccountId: row.cf_account_id,
    d1DatabaseId: row.d1_database_id,
    apiToken,
    primaryDomain: row.primary_domain ?? null,
    primaryAlias: row.primary_alias ?? null,
    customDomain: row.custom_domain ?? null,
    workersDevUrl: row.workers_dev_url ?? null,
    workerName: row.worker_name ?? null,
    nodeUrl,
    primaryZoneActive,
  };
}

async function queryCustomerD1<T = Record<string, unknown>>(
  ctx: ByocD1Context,
  sql: string,
  params: Array<string | number | null> = [],
  fetchImpl: typeof fetch = fetch,
): Promise<T[]> {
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
    result?: Array<{ success?: boolean; results?: T[] }>;
  } | null;

  if (!res.ok || !json || json.success === false) {
    const msg = json?.errors?.[0]?.message ?? `Cloudflare D1 HTTP ${res.status}`;
    throw new AppError(502, "BYOC_D1_ERROR", msg);
  }
  return json.result?.[0]?.results ?? [];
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
    isRead: Boolean(row.is_read),
    starred: Boolean(row.starred),
    archived: Boolean(row.archived),
    trashed: Boolean(row.trashed),
    receivedAt: row.received_at,
  };
}

export async function listByocMessages(
  env: Env,
  workspaceId: string,
  opts: { folder?: ByocMailboxFolder; q?: string; limit?: number } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  items: ByocMailboxMessage[];
  counts: { inbox: number; unread: number; starred: number; archived: number; trash: number };
  meta: {
    primaryDomain: string | null;
    primaryAlias: string | null;
    customDomain: string | null;
    nodeUrl: string | null;
  };
}> {
  const ctx = await resolveByocD1Context(env, workspaceId);
  const folder = opts.folder ?? "inbox";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const whereClauses: string[] = [];
  const params: Array<string | number | null> = [];

  if (folder === "inbox") {
    whereClauses.push("COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0");
  } else if (folder === "unread") {
    whereClauses.push("COALESCE(is_read, 0) = 0 AND COALESCE(trashed, 0) = 0");
  } else if (folder === "starred") {
    whereClauses.push("COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0");
  } else if (folder === "archived") {
    whereClauses.push("COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0");
  } else if (folder === "trash") {
    whereClauses.push("COALESCE(trashed, 0) = 1");
  } else {
    whereClauses.push("COALESCE(trashed, 0) = 0");
  }

  const q = opts.q?.trim().toLowerCase();
  if (q) {
    const like = `%${q}%`;
    whereClauses.push(
      "(LOWER(subject) LIKE ? OR LOWER(sender) LIKE ? OR LOWER(COALESCE(sender_name, '')) LIKE ? OR LOWER(recipient) LIKE ? OR LOWER(preview) LIKE ?)",
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  params.push(limit);

  const [rows, countRows] = await Promise.all([
    queryCustomerD1<RawByocMsgRow>(
      ctx,
      `SELECT id, sender, sender_name, recipient, subject, preview, otp_code, raw_key,
              is_read, starred, archived, trashed, received_at
         FROM byoc_messages
         ${whereSql}
        ORDER BY received_at DESC
        LIMIT ?`,
      params,
      fetchImpl,
    ),
    queryCustomerD1<{
      inbox_count?: number;
      unread_count?: number;
      starred_count?: number;
      archived_count?: number;
      trash_count?: number;
    }>(
      ctx,
      `SELECT
         SUM(CASE WHEN COALESCE(archived, 0) = 0 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS inbox_count,
         SUM(CASE WHEN COALESCE(is_read, 0) = 0 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS unread_count,
         SUM(CASE WHEN COALESCE(starred, 0) = 1 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS starred_count,
         SUM(CASE WHEN COALESCE(archived, 0) = 1 AND COALESCE(trashed, 0) = 0 THEN 1 ELSE 0 END) AS archived_count,
         SUM(CASE WHEN COALESCE(trashed, 0) = 1 THEN 1 ELSE 0 END) AS trash_count
       FROM byoc_messages`,
      [],
      fetchImpl,
    ).catch(() => []),
  ]);

  const c = countRows[0] ?? {};
  return {
    items: rows.map(mapMessageRow),
    counts: {
      inbox: Number(c.inbox_count ?? 0),
      unread: Number(c.unread_count ?? 0),
      starred: Number(c.starred_count ?? 0),
      archived: Number(c.archived_count ?? 0),
      trash: Number(c.trash_count ?? 0),
    },
    meta: {
      primaryDomain: ctx.primaryDomain,
      primaryAlias: ctx.primaryAlias,
      customDomain: ctx.customDomain,
      nodeUrl: ctx.nodeUrl,
    },
  };
}

export async function getByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  opts: { allowRemoteImages?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ByocMailboxMessage> {
  const ctx = await resolveByocD1Context(env, workspaceId);
  const rows = await queryCustomerD1<RawByocMsgRow>(
    ctx,
    `SELECT id, sender, sender_name, recipient, subject, preview, text_body, html_body,
            otp_code, raw_key, is_read, starred, archived, trashed, received_at
       FROM byoc_messages
      WHERE id = ?
      LIMIT 1`,
    [messageId],
    fetchImpl,
  );
  const row = rows[0];
  if (!row) throw notFound("Email message not found in your Cloudflare D1.");

  if (!row.is_read) {
    await queryCustomerD1(
      ctx,
      `UPDATE byoc_messages SET is_read = 1 WHERE id = ?`,
      [messageId],
      fetchImpl,
    ).catch(() => null);
    row.is_read = 1;
  }

  const mapped = mapMessageRow(row);
  if (mapped.htmlBody) {
    mapped.htmlBody = await sanitizeEmailHtmlAsync(mapped.htmlBody, {
      allowRemoteImages: Boolean(opts.allowRemoteImages),
    });
  }
  return mapped;
}

export async function patchByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  patch: ByocPatchMessageInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ updated: boolean }> {
  const ctx = await resolveByocD1Context(env, workspaceId);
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
  if (patch.archived !== undefined) {
    sets.push("archived = ?");
    params.push(patch.archived ? 1 : 0);
  }
  if (patch.trashed !== undefined) {
    sets.push("trashed = ?");
    params.push(patch.trashed ? 1 : 0);
  }
  if (sets.length === 0) {
    throw badRequest("At least one field to update is required.");
  }
  params.push(messageId);
  await queryCustomerD1(
    ctx,
    `UPDATE byoc_messages SET ${sets.join(", ")} WHERE id = ?`,
    params,
    fetchImpl,
  );
  return { updated: true };
}

export async function deleteByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ deleted: boolean }> {
  const ctx = await resolveByocD1Context(env, workspaceId);
  await queryCustomerD1(ctx, `DELETE FROM byoc_messages WHERE id = ?`, [messageId], fetchImpl);
  return { deleted: true };
}

export async function summarizeByocMessage(
  env: Env,
  workspaceId: string,
  messageId: string,
  lang: "vi" | "en" | "ja" = "vi",
  fetchImpl: typeof fetch = fetch,
  opts: { allowHostWorkersAi?: boolean } = {},
) {
  const msg = await getByocMessage(env, workspaceId, messageId, {}, fetchImpl);
  const aiConfig = await resolveWorkspaceAiConfig(env, workspaceId, {
    allowHostFallback: Boolean(opts.allowHostWorkersAi),
  });
  // Never let multi-tenant BYOC accounts drain the host's Workers AI quota for free.
  if (!opts.allowHostWorkersAi) {
    aiConfig.workersAiAvailable = false;
    if (!aiConfig.fptApiKey && !aiConfig.typesafeApiKey) {
      throw new AppError(
        400,
        "BYOC_AI_KEY_REQUIRED",
        "Configure your own FPT AI / TypeSafe API key in Console -> AI (or run AI inside your sovereign Worker) to summarize BYOC mail.",
      );
    }
  }
  const plainBody =
    msg.textBody?.trim() ||
    (msg.htmlBody ? msg.htmlBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "") ||
    msg.preview;
  return summarizeMessageContent(
    env,
    aiConfig,
    {
      subject: msg.subject,
      items: [
        {
          from: msg.senderName ? `${msg.senderName} <${msg.sender}>` : msg.sender,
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
): Promise<{ items: ByocMailboxAlias[]; primaryDomain: string | null }> {
  const ctx = await resolveByocD1Context(env, workspaceId);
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
  };
}

export async function createByocAlias(
  env: Env,
  workspaceId: string,
  input: ByocCreateAliasInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ByocMailboxAlias> {
  const ctx = await resolveByocD1Context(env, workspaceId);
  if (!ctx.primaryDomain) {
    throw badRequest("No active domain configured for this BYOC workspace.");
  }
  const address = `${input.localPart}@${ctx.primaryDomain}`;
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

export async function sendByocMailboxTestEmail(
  env: Env,
  workspaceId: string,
  recipientOverride?: string,
): Promise<{ sent: boolean; to: string }> {
  const ctx = await resolveByocD1Context(env, workspaceId);
  const domainName = ctx.primaryDomain;
  if (!domainName) {
    throw badRequest("No primary domain configured on this BYOC workspace.");
  }
  if (!ctx.primaryZoneActive) {
    throw badRequest(`Domain ${domainName} must be active in Cloudflare before dispatching a test email.`);
  }
  let target = ctx.primaryAlias ?? `hello@${domainName}`;
  if (recipientOverride?.trim()) {
    const clean = recipientOverride.trim().toLowerCase();
    if (!clean.endsWith(`@${domainName.toLowerCase()}`)) {
      throw badRequest(`Test email recipient must belong to your domain @${domainName}.`);
    }
    const existing = await queryCustomerD1<{ address: string }>(
      ctx,
      `SELECT address FROM byoc_aliases WHERE LOWER(address) = ? AND status = 'ACTIVE' LIMIT 1`,
      [clean],
    ).catch(() => []);
    if (existing.length === 0 && clean !== (ctx.primaryAlias ?? "").toLowerCase()) {
      throw badRequest(`Alias ${clean} is not active in your BYOC mailbox.`);
    }
    target = clean;
  }
  const sent = await sendByocWelcomeTestEmail(env, {
    to: target,
    domainName,
    mailboxUrl: ctx.nodeUrl,
  });
  return { sent, to: target };
}
