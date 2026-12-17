import {
  CF_HEX_ID_RE,
  PreflightClassification,
  SendingStatus,
  type ByocCapabilityCheck,
  type ByocConnectionSummary,
  type ByocDiscoveredZoneSummary,
  type ByocExpressSetupInput,
  type ByocExpressSetupResult,
  type ByocProvisionInput,
  type ByocProvisionStep,
  type ByocStorageMode,
  type DiscoveredZone,
} from "@mailvault/shared";
import { createCloudflareClient } from "../cf/api-client";
import type { CfEnvelope, CfZone } from "../cf/types";
import { createAlias } from "../db/aliases";
import { getDomainByZoneId, setDomainSending, setDomainSendingVia, upsertDiscoveredZones } from "../db/domains";
import type { Env } from "../env";
import { AppError, badRequest, forbidden, notFound } from "../lib/errors";
import { newId, nowIso, randomToken } from "../lib/util";
import { isApexDnsRecord, isCloudflareRoutingMx } from "../provisioning/mx";
import { preflightZone } from "../provisioning/preflight";
import { provisionDomain } from "../provisioning/provisioner";
import { sendByocWelcomeTestEmail } from "./auth-mail";
import { decryptSecret, encryptSecret, maskSecretHint } from "./crypto";
import { deployWorkerBundleToCustomer } from "./fleet";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const REQUIRED_QUEUES = [
  "mail-ingest",
  "mail-ingest-dlq",
  "mail-send-scheduler",
  "mail-send-scheduler-dlq",
  "mail-delivery-events",
  "mail-delivery-events-dlq",
] as const;
const REQUIRED_BUCKETS = ["mail-vault-storage", "mail-vault-backups"] as const;
const D1_DB_NAME = "mail-vault-db";
const VECTORIZE_INDEX_NAME = "mailvault-messages";

export interface CloudflareTokenGuide {
  dashboardUrl: string;
  accountPermissions: string[];
  zonePermissions: string[];
  notes: string[];
}

export function buildCloudflareTokenGuide(): CloudflareTokenGuide {
  return {
    dashboardUrl: "https://dash.cloudflare.com/profile/api-tokens",
    accountPermissions: [
      "Account -> Account Settings -> Read (Bắt buộc)",
      "Account -> D1 -> Edit (Bắt buộc - lưu hộp thư)",
      "Account -> Workers Scripts -> Edit (Bắt buộc - triển khai Worker nhận thư)",
      "Account -> Workers R2 Storage -> Edit (Tùy chọn - lưu bản gốc .eml)",
      "Account -> Queues -> Edit (Tùy chọn - yêu cầu Workers Paid)",
      "Account -> Email Sending -> Edit (Tùy chọn - gửi thư đi qua send.<domain>)",
      "Account -> Vectorize -> Edit (Tùy chọn - tìm kiếm AI)",
    ],
    zonePermissions: [
      "Zone -> Zone -> Read (Bắt buộc - phát hiện tên miền)",
      "Zone -> DNS -> Edit (Bắt buộc - cấu hình MX/SPF/DKIM)",
      "Zone -> Email Routing Rules -> Edit (Bắt buộc - định tuyến thư vào Worker)",
    ],
    notes: [
      "Chọn 'Include -> All zones from an account' (hoặc chọn đúng các tên miền bạn muốn chạy email).",
      "Hỗ trợ hoàn hảo cả tài khoản Cloudflare Free lẫn Paid: R2, Queues và Email Sending Beta tự động bỏ qua an toàn nếu chưa kích hoạt.",
      "Toàn bộ dữ liệu email, cơ sở dữ liệu D1 và Worker nằm 100% trong tài khoản Cloudflare của chính bạn.",
    ],
  };
}

async function cfRaw<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; result: T | null; error: string | null }> {
  try {
    const res = await fetchImpl(`${CF_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as CfEnvelope<T> | null;
    if (!res.ok || !json || !json.success) {
      const msg = json?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      return { ok: false, status: res.status, result: null, error: msg };
    }
    return { ok: true, status: res.status, result: json.result, error: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      result: null,
      error: err instanceof Error ? err.message : "network error",
    };
  }
}

export interface InspectedCloudflareAccount {
  accountId: string;
  accountName: string | null;
  zones: CfZone[];
  capabilities: ByocCapabilityCheck[];
}

export async function inspectCustomerCloudflare(
  token: string,
  preferredAccountId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InspectedCloudflareAccount> {
  const accountsRes = await cfRaw<Array<{ id: string; name?: string }>>(
    token,
    "GET",
    "/accounts?per_page=20",
    undefined,
    fetchImpl,
  );
  if (accountsRes.status === 401) {
    throw new AppError(400, "INVALID_CF_TOKEN", "Cloudflare rejected this API token (401 Unauthorized).");
  }

  const client = createCloudflareClient({
    token,
    accountId: preferredAccountId || undefined,
    fetch: fetchImpl,
    maxRetries: 1,
  });

  let zones: CfZone[] = [];
  let zonesError: string | null = null;
  try {
    zones = await client.listAllZones();
  } catch (err) {
    zonesError = err instanceof Error ? err.message : "cannot read zones";
  }

  const accounts = accountsRes.result ?? [];
  const trimmedPreferred = preferredAccountId?.trim() || undefined;
  if (trimmedPreferred && !CF_HEX_ID_RE.test(trimmedPreferred)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }
  const matchedAccount = trimmedPreferred
    ? accounts.find((a) => a.id.toLowerCase() === trimmedPreferred.toLowerCase())
    : accounts[0];
  const zoneAccount = trimmedPreferred
    ? zones.find((z) => z.account?.id?.toLowerCase() === trimmedPreferred.toLowerCase())?.account
    : zones.find((z) => z.account?.id)?.account;

  let accountId = matchedAccount?.id || zoneAccount?.id || "";
  let accountName = matchedAccount?.name ?? zoneAccount?.name ?? null;
  let accountVerified = Boolean(matchedAccount || zoneAccount);

  if (trimmedPreferred && !accountVerified) {
    const verifyAcc = await cfRaw<{ id?: string; name?: string }>(
      token,
      "GET",
      `/accounts/${encodeURIComponent(trimmedPreferred)}`,
      undefined,
      fetchImpl,
    );
    if (!verifyAcc.ok || !verifyAcc.result?.id) {
      throw forbidden("The supplied Cloudflare Account ID is not accessible by this API token.");
    }
    accountId = verifyAcc.result.id;
    accountName = verifyAcc.result.name ?? null;
    accountVerified = true;
  }

  if (!accountId || !CF_HEX_ID_RE.test(accountId)) {
    throw badRequest(
      "Could not discover a Cloudflare Account ID from this token. Add 'Account Settings -> Read' or 'Zone -> Read', or supply your Account ID explicitly.",
    );
  }
  const encAccountId = encodeURIComponent(accountId);

  const [d1Probe, workersProbe, r2Probe, queuesProbe, vectorizeProbe] = await Promise.all([
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/d1/database?per_page=10`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/workers/scripts`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/r2/buckets`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/queues`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/vectorize/v2/indexes`, undefined, fetchImpl),
  ]);

  const capabilities: ByocCapabilityCheck[] = [
    {
      capability: "account",
      ok: accountsRes.ok || accountVerified,
      required: true,
      verifiedScope: "read",
      permission: "Account -> Account Settings -> Read",
      detail: accountName ?? accountId,
    },
    {
      capability: "zones",
      ok: zonesError === null,
      permission: "Zone -> Zone -> Read",
      detail: zonesError ?? `${zones.length} zone(s) visible`,
    },
    {
      capability: "d1",
      ok: d1Probe.ok,
      permission: "Account -> D1 -> Edit",
      detail: d1Probe.ok ? "ready" : (d1Probe.error ?? undefined),
    },
    {
      capability: "workers",
      ok: workersProbe.ok,
      permission: "Account -> Workers Scripts -> Edit",
      detail: workersProbe.ok ? "ready" : (workersProbe.error ?? undefined),
    },
    {
      capability: "r2",
      ok: r2Probe.ok,
      permission: "Account -> Workers R2 Storage -> Edit",
      detail: r2Probe.ok ? "ready" : (r2Probe.error ?? "optional"),
    },
    {
      capability: "queues",
      ok: queuesProbe.ok,
      permission: "Account -> Queues -> Edit",
      detail: queuesProbe.ok ? "ready" : (queuesProbe.error ?? "optional"),
    },
    {
      capability: "vectorize",
      ok: vectorizeProbe.ok,
      permission: "Account -> Vectorize -> Edit",
      detail: vectorizeProbe.ok ? "ready" : (vectorizeProbe.error ?? "optional"),
    },
  ];

  const sampleZone = zones.find((z) => z.status === "active") ?? zones[0];
  if (sampleZone) {
    const [dnsOk, routingOk, sendingOk] = await Promise.all([
      client
        .listDnsRecords(sampleZone.id, "MX", sampleZone.name)
        .then(() => ({ ok: true as const, detail: sampleZone.name }))
        .catch((e: unknown) => ({ ok: false as const, detail: e instanceof Error ? e.message : "denied" })),
      client
        .getCatchAll(sampleZone.id)
        .then(() => ({ ok: true as const, detail: sampleZone.name }))
        .catch((e: unknown) => ({ ok: false as const, detail: e instanceof Error ? e.message : "denied" })),
      client
        .listSendingDomains(sampleZone.id)
        .then(() => ({ ok: true as const, detail: sampleZone.name }))
        .catch((e: unknown) => ({ ok: false as const, detail: e instanceof Error ? e.message : "denied" })),
    ]);
    capabilities.push(
      {
        capability: "dns",
        ok: dnsOk.ok,
        permission: "Zone -> DNS -> Edit",
        detail: dnsOk.detail,
      },
      {
        capability: "email_routing",
        ok: routingOk.ok,
        permission: "Zone -> Email Routing Rules -> Edit",
        detail: routingOk.detail,
      },
      {
        capability: "email_sending",
        ok: sendingOk.ok,
        required: false,
        verifiedScope: "read",
        permission: "Account -> Email Sending -> Edit",
        detail: sendingOk.detail,
      },
    );
  }

  return { accountId, accountName, zones, capabilities };
}

function connectionAad(workspaceId: string): string {
  return `workspace:${workspaceId}:byoc-cf-token`;
}

function isSameHostAccount(env: Env, accountId: string): boolean {
  const hostAcc = env.CF_ACCOUNT_ID?.trim().toLowerCase();
  return Boolean(hostAcc && hostAcc === accountId.toLowerCase());
}

export async function connectCustomerCloudflare(
  env: Env,
  workspaceId: string,
  input: { apiToken: string; accountId?: string; storageMode: ByocStorageMode; isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocConnectionSummary> {
  const inspected = await inspectCustomerCloudflare(input.apiToken, input.accountId, fetchImpl);
  if (isSameHostAccount(env, inspected.accountId) && !input.isDataPlaneOwner) {
    throw forbidden("You cannot bind a BYOC workspace to the platform host Cloudflare account.");
  }
  const now = nowIso();
  const isManaged = input.storageMode === "MANAGED";
  const encryptedToken = isManaged
    ? await encryptSecret(env, input.apiToken, connectionAad(workspaceId))
    : null;
  const tokenHint = maskSecretHint(input.apiToken);
  const status = isManaged ? "CONNECTED" : "EPHEMERAL_READY";

  const zoneSummaries: ByocDiscoveredZoneSummary[] = inspected.zones.map((z) => ({
    id: z.id,
    name: z.name,
    status: z.status,
    type: z.type,
  }));

  await env.DB.prepare(
    `INSERT INTO byoc_connections
       (id, workspace_id, cf_account_id, cf_account_name, storage_mode, encrypted_token, token_hint,
        capabilities_json, zones_json, status, last_verified_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?11)
     ON CONFLICT(workspace_id) DO UPDATE SET
       cf_account_id = excluded.cf_account_id,
       cf_account_name = excluded.cf_account_name,
       storage_mode = excluded.storage_mode,
       encrypted_token = excluded.encrypted_token,
       token_hint = excluded.token_hint,
       capabilities_json = excluded.capabilities_json,
       zones_json = excluded.zones_json,
       status = excluded.status,
       last_verified_at = excluded.last_verified_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      newId(),
      workspaceId,
      inspected.accountId,
      inspected.accountName,
      input.storageMode,
      encryptedToken,
      tokenHint,
      JSON.stringify(inspected.capabilities),
      JSON.stringify(zoneSummaries),
      status,
      now,
    )
    .run();

  if (inspected.zones.length > 0 && input.isDataPlaneOwner && isSameHostAccount(env, inspected.accountId)) {
    const discovered: DiscoveredZone[] = inspected.zones.map((z) => ({
      cloudflareZoneId: z.id,
      cloudflareAccountId: z.account?.id ?? inspected.accountId,
      name: z.name,
      status: z.status,
      type: z.type,
      account: z.account ? { id: z.account.id ?? null, name: z.account.name ?? null } : null,
    }));
    await upsertDiscoveredZones(env.DB, discovered);
  }

  return getByocConnectionSummary(env.DB, workspaceId);
}

export async function getByocConnectionSummary(
  db: D1Database,
  workspaceId: string,
): Promise<ByocConnectionSummary> {
  const row = await db
    .prepare(
      `SELECT cf_account_id, cf_account_name, storage_mode, encrypted_token, token_hint,
              capabilities_json, zones_json, status, last_verified_at,
              d1_database_id, worker_name, custom_domain, primary_domain, primary_alias, r2_ready
         FROM byoc_connections WHERE workspace_id = ?1`,
    )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      cf_account_name: string | null;
      storage_mode: ByocStorageMode;
      encrypted_token: string | null;
      token_hint: string | null;
      capabilities_json: string;
      zones_json: string;
      status: string;
      last_verified_at: string;
      d1_database_id: string | null;
      worker_name: string | null;
      custom_domain: string | null;
      primary_domain: string | null;
      primary_alias: string | null;
      r2_ready: number | null;
    }>();

  if (!row) {
    return {
      connected: false,
      cfAccountId: null,
      cfAccountName: null,
      storageMode: null,
      hasStoredToken: false,
      tokenHint: null,
      status: null,
      capabilities: [],
      zones: [],
      lastVerifiedAt: null,
      d1DatabaseId: null,
      workerName: null,
      customDomain: null,
      primaryDomain: null,
      primaryAlias: null,
      r2Ready: false,
    };
  }

  let capabilities: ByocCapabilityCheck[] = [];
  let zones: ByocDiscoveredZoneSummary[] = [];
  try {
    capabilities = JSON.parse(row.capabilities_json) as ByocCapabilityCheck[];
  } catch {
    capabilities = [];
  }
  try {
    zones = JSON.parse(row.zones_json) as ByocDiscoveredZoneSummary[];
  } catch {
    zones = [];
  }

  return {
    connected: true,
    cfAccountId: row.cf_account_id,
    cfAccountName: row.cf_account_name,
    storageMode: row.storage_mode,
    hasStoredToken: Boolean(row.encrypted_token),
    tokenHint: row.token_hint,
    status: row.status,
    capabilities,
    zones,
    lastVerifiedAt: row.last_verified_at,
    d1DatabaseId: row.d1_database_id ?? null,
    workerName: row.worker_name ?? null,
    customDomain: row.custom_domain ?? null,
    primaryDomain: row.primary_domain ?? null,
    primaryAlias: row.primary_alias ?? null,
    r2Ready: Boolean(row.r2_ready),
  };
}

export async function disconnectByoc(db: D1Database, workspaceId: string): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM byoc_connections WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export interface ByocDeploymentReport {
  deploymentId: string;
  accountId: string;
  status: "SUCCEEDED" | "PARTIAL" | "FAILED";
  steps: ByocProvisionStep[];
  resources: Record<string, unknown>;
}

export async function provisionCustomerByocStack(
  env: Env,
  workspaceId: string,
  input: ByocProvisionInput & { workerName?: string; allowTakeover?: boolean; isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocDeploymentReport> {
  const stored = await env.DB.prepare(
    `SELECT cf_account_id, encrypted_token FROM byoc_connections WHERE workspace_id = ?1`,
  )
    .bind(workspaceId)
    .first<{ cf_account_id: string; encrypted_token: string | null }>();

  let token = input.apiToken?.trim() ?? "";
  if (!token && stored?.encrypted_token) {
    token = await decryptSecret(env, stored.encrypted_token, connectionAad(workspaceId));
  }
  if (!token) {
    throw badRequest(
      "No Cloudflare API token available. Connect your Cloudflare account or supply apiToken for ephemeral provisioning.",
    );
  }

  let accountId = input.accountId?.trim() || stored?.cf_account_id || "";
  if (!accountId) {
    const inspected = await inspectCustomerCloudflare(token, undefined, fetchImpl);
    accountId = inspected.accountId;
  }
  if (!CF_HEX_ID_RE.test(accountId)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }
  if (isSameHostAccount(env, accountId) && !input.isDataPlaneOwner) {
    throw forbidden("You cannot provision a BYOC workspace inside the platform host Cloudflare account.");
  }
  if (input.zoneId && !CF_HEX_ID_RE.test(input.zoneId)) {
    throw badRequest("Cloudflare Zone ID must be a 32-character hexadecimal string.");
  }
  const encAccountId = encodeURIComponent(accountId);

  const deploymentId = newId();
  const startedAt = nowIso();
  await env.DB.prepare(
    `INSERT INTO byoc_deployments
       (id, workspace_id, cf_account_id, target_zone_id, status, steps_json, resources_json, started_at)
     VALUES (?1, ?2, ?3, ?4, 'RUNNING', '[]', '{}', ?5)`,
  )
    .bind(deploymentId, workspaceId, accountId, input.zoneId ?? null, startedAt)
    .run();

  const steps: ByocProvisionStep[] = [];
  const resources: Record<string, unknown> = { accountId };
  let targetDomain: string | null = null;

  if (input.provisionInfra !== false) {
    // 1. D1 Database
    const d1List = await cfRaw<Array<{ uuid?: string; id?: string; name?: string }>>(
      token,
      "GET",
      `/accounts/${encAccountId}/d1/database?name=${encodeURIComponent(D1_DB_NAME)}&per_page=50`,
      undefined,
      fetchImpl,
    );
    if (!d1List.ok) {
      steps.push({
        id: "d1",
        label: "D1 Database (mail-vault-db)",
        status: "failed",
        detail: d1List.error ?? "cannot list D1 databases",
      });
    } else {
      const existingD1 = (d1List.result ?? []).find((d) => d.name === D1_DB_NAME);
      if (existingD1) {
        const dbId = existingD1.uuid ?? existingD1.id ?? D1_DB_NAME;
        resources.d1DatabaseId = dbId;
        steps.push({
          id: "d1",
          label: "D1 Database (mail-vault-db)",
          status: "existing",
          detail: dbId,
        });
      } else {
        const createdD1 = await cfRaw<{ uuid?: string; id?: string; name?: string }>(
          token,
          "POST",
          `/accounts/${encAccountId}/d1/database`,
          { name: D1_DB_NAME },
          fetchImpl,
        );
        if (createdD1.ok && createdD1.result) {
          const dbId = createdD1.result.uuid ?? createdD1.result.id ?? D1_DB_NAME;
          resources.d1DatabaseId = dbId;
          steps.push({
            id: "d1",
            label: "D1 Database (mail-vault-db)",
            status: "created",
            detail: dbId,
          });
        } else {
          steps.push({
            id: "d1",
            label: "D1 Database (mail-vault-db)",
            status: "failed",
            detail: createdD1.error ?? "failed to create D1 database",
          });
        }
      }
    }

    // 2. R2 Storage & Backup Buckets (progressive enhancement: Free accounts without R2 skip gracefully)
    const r2List = await cfRaw<{ buckets?: Array<{ name?: string }> } | Array<{ name?: string }>>(
      token,
      "GET",
      `/accounts/${encAccountId}/r2/buckets`,
      undefined,
      fetchImpl,
    );
    if (!r2List.ok) {
      resources.r2Ready = false;
      steps.push({
        id: "r2",
        label: "R2 Storage & Backup Buckets",
        status: "skipped",
        detail: `${r2List.error ?? "R2 not active on account"} (thư sẽ được lưu trực tiếp trong D1)`,
      });
    } else {
      const rawBuckets = Array.isArray(r2List.result)
        ? r2List.result
        : (r2List.result?.buckets ?? []);
      const existingNames = new Set(rawBuckets.map((b) => b.name).filter(Boolean));
      const createdBuckets: string[] = [];
      const failedBuckets: string[] = [];
      for (const bucketName of REQUIRED_BUCKETS) {
        if (existingNames.has(bucketName)) continue;
        const created = await cfRaw<unknown>(
          token,
          "POST",
          `/accounts/${encAccountId}/r2/buckets`,
          { name: bucketName },
          fetchImpl,
        );
        if (created.ok) createdBuckets.push(bucketName);
        else failedBuckets.push(`${bucketName} (${created.error ?? "error"})`);
      }
      const primaryBucketReady =
        existingNames.has("mail-vault-storage") || createdBuckets.includes("mail-vault-storage");
      resources.r2Ready = primaryBucketReady;
      if (primaryBucketReady) {
        resources.r2Buckets = [...REQUIRED_BUCKETS];
      }
      steps.push({
        id: "r2",
        label: "R2 Storage & Backup Buckets",
        status: !primaryBucketReady
          ? "skipped"
          : createdBuckets.length > 0
            ? "created"
            : "existing",
        detail: !primaryBucketReady
          ? `Tùy chọn (chưa kích hoạt R2: ${failedBuckets.join(", ")})`
          : createdBuckets.length > 0
            ? `Created: ${createdBuckets.join(", ")}`
            : REQUIRED_BUCKETS.join(", "),
      });
    }

    // 3. Cloudflare Queues & Dead-Letter Queues (optional: requires Workers Paid)
    const qList = await cfRaw<Array<{ queue_id?: string; queue_name?: string }>>(
      token,
      "GET",
      `/accounts/${encAccountId}/queues`,
      undefined,
      fetchImpl,
    );
    if (!qList.ok) {
      steps.push({
        id: "queues",
        label: "Cloudflare Queues + DLQs",
        status: "skipped",
        detail: "Tùy chọn (Cloudflare Queues yêu cầu gói Workers Paid $5/tháng)",
      });
    } else {
      const existingQ = new Set((qList.result ?? []).map((q) => q.queue_name).filter(Boolean));
      const createdQ: string[] = [];
      const failedQ: string[] = [];
      for (const qName of REQUIRED_QUEUES) {
        if (existingQ.has(qName)) continue;
        const created = await cfRaw<{ queue_id?: string }>(
          token,
          "POST",
          `/accounts/${encAccountId}/queues`,
          { queue_name: qName },
          fetchImpl,
        );
        if (created.ok) createdQ.push(qName);
        else failedQ.push(qName);
      }
      if (failedQ.length === 0) {
        resources.queues = [...REQUIRED_QUEUES];
      }
      steps.push({
        id: "queues",
        label: "Cloudflare Queues + DLQs",
        status:
          failedQ.length > 0 ? "skipped" : createdQ.length > 0 ? "created" : "existing",
        detail:
          failedQ.length > 0
            ? "Tùy chọn (chưa kích hoạt Queues trên gói Cloudflare hiện tại)"
            : createdQ.length > 0
              ? `Created ${createdQ.length} queue(s)`
              : `${REQUIRED_QUEUES.length} queues ready`,
      });
    }

    // 4. Vectorize v2 Semantic Index (optional; never fails overall setup)
    const vecList = await cfRaw<Array<{ name?: string }>>(
      token,
      "GET",
      `/accounts/${encAccountId}/vectorize/v2/indexes`,
      undefined,
      fetchImpl,
    );
    if (!vecList.ok) {
      steps.push({
        id: "vectorize",
        label: "Vectorize Semantic Index",
        status: "skipped",
        detail: "Optional (Vectorize permission or plan not enabled)",
      });
    } else if ((vecList.result ?? []).some((idx) => idx.name === VECTORIZE_INDEX_NAME)) {
      resources.vectorizeIndex = VECTORIZE_INDEX_NAME;
      steps.push({
        id: "vectorize",
        label: "Vectorize Semantic Index",
        status: "existing",
        detail: VECTORIZE_INDEX_NAME,
      });
    } else {
      const createdVec = await cfRaw<unknown>(
        token,
        "POST",
        `/accounts/${encAccountId}/vectorize/v2/indexes`,
        {
          name: VECTORIZE_INDEX_NAME,
          config: { dimensions: 1024, metric: "cosine" },
        },
        fetchImpl,
      );
      if (createdVec.ok) {
        resources.vectorizeIndex = VECTORIZE_INDEX_NAME;
        steps.push({
          id: "vectorize",
          label: "Vectorize Semantic Index",
          status: "created",
          detail: VECTORIZE_INDEX_NAME,
        });
      } else {
        steps.push({
          id: "vectorize",
          label: "Vectorize Semantic Index",
          status: "skipped",
          detail: createdVec.error ?? "optional",
        });
      }
    }
  }

  // Phase B: Automated Domain Receiving, Primary Alias, and Outbound Email Sending
  if (input.provisionDomain !== false && input.zoneId) {
    const client = createCloudflareClient({
      token,
      accountId,
      fetch: fetchImpl,
      maxRetries: 1,
    });
    const sameHost = Boolean(input.isDataPlaneOwner && isSameHostAccount(env, accountId));
    const zones = await client.listAllZones().catch(() => [] as CfZone[]);
    if (sameHost && zones.length > 0) {
      await upsertDiscoveredZones(
        env.DB,
        zones.map((z) => ({
          cloudflareZoneId: z.id,
          cloudflareAccountId: z.account?.id ?? accountId,
          name: z.name,
          status: z.status,
          type: z.type,
          account: z.account ? { id: z.account.id ?? null, name: z.account.name ?? null } : null,
        })),
      );
    }

    const hostDomain = sameHost ? await getDomainByZoneId(env.DB, input.zoneId) : null;
    const remoteZone = zones.find((z) => z.id === input.zoneId) ?? null;
    const domainMeta = hostDomain
      ? {
          id: hostDomain.id,
          name: hostDomain.name,
          status: hostDomain.zoneStatus,
          type: hostDomain.zoneType,
        }
      : remoteZone
        ? {
            id: remoteZone.id,
            name: remoteZone.name,
            status: remoteZone.status || "active",
            type: remoteZone.type || "full",
          }
        : null;

    if (!domainMeta) {
      throw notFound("Selected Cloudflare zone was not found on this account.");
    }
    targetDomain = domainMeta.name;
    resources.domain = domainMeta.name;

    const workerName = input.workerName?.trim() || env.MAIL_WORKER_NAME || "mail-vault";
    const pf = await preflightZone(
      client,
      { zoneId: input.zoneId, name: domainMeta.name, status: domainMeta.status, type: domainMeta.type },
      workerName,
    );
    const canAutoTakeover =
      Boolean(input.allowTakeover) &&
      (pf.classification === PreflightClassification.MxConflict ||
        pf.classification === PreflightClassification.CatchAllConflict);

    if (pf.classification === PreflightClassification.AlreadyConfigured) {
      steps.push({
        id: "receiving",
        label: `Email Routing (${domainMeta.name})`,
        status: "existing",
        detail: "MX & catch-all already configured",
      });
    } else if (pf.classification === PreflightClassification.ReadyToProvision || canAutoTakeover) {
      if (hostDomain && !canAutoTakeover) {
        const outcome = await provisionDomain(env.DB, client, input.zoneId, workerName, {});
        steps.push({
          id: "receiving",
          label: `Email Routing (${domainMeta.name})`,
          status: outcome.ok ? "created" : "failed",
          detail: outcome.ok ? "Cloudflare MX & catch-all enabled" : (outcome.error ?? "failed"),
        });
      } else {
        try {
          // Safe enable-before-delete order: enable Email Routing FIRST so Cloudflare publishes
          // its route*.mx.cloudflare.net records before any pre-existing foreign MX is removed.
          try {
            await client.enableEmailRouting(input.zoneId);
          } catch (enableErr) {
            const msg = enableErr instanceof Error ? enableErr.message.toLowerCase() : "";
            if (!msg.includes("already") && !msg.includes("enabled")) {
              throw enableErr;
            }
          }
          if (canAutoTakeover && pf.classification === PreflightClassification.MxConflict) {
            const currentMx = await client.listDnsRecords(input.zoneId, "MX", domainMeta.name);
            const apexMx = currentMx.filter((rec) => isApexDnsRecord(rec.name, domainMeta.name));
            const hasCfMx = apexMx.some((rec) => isCloudflareRoutingMx(rec.content));
            const foreignMx = apexMx.filter((rec) => !isCloudflareRoutingMx(rec.content));
            if (hasCfMx && foreignMx.length > 0) {
              // Persist a backup snapshot BEFORE deleting any foreign MX record.
              await env.DB.prepare(
                `INSERT INTO byoc_provisioning_events
                   (id, workspace_id, deployment_id, cf_zone_id, domain_name, event_type, detail_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'mx_takeover_backup', ?6, ?7)`,
              )
                .bind(
                  newId(),
                  workspaceId,
                  deploymentId,
                  input.zoneId,
                  domainMeta.name,
                  JSON.stringify({ deleted: foreignMx.map((r) => ({ id: r.id, name: r.name, content: r.content, priority: r.priority, ttl: r.ttl })) }),
                  nowIso(),
                )
                .run();
              resources.backedUpMxCount = foreignMx.length;
              for (const rec of foreignMx) {
                await client.deleteDnsRecord(input.zoneId, rec.id);
              }
            }
          }
          await client.setCatchAllWorker(input.zoneId, workerName);
          steps.push({
            id: "receiving",
            label: `Email Routing (${domainMeta.name})`,
            status: "created",
            detail: canAutoTakeover
              ? `MX & catch-all -> ${workerName} (takeover confirmed)`
              : `Cloudflare MX & catch-all -> ${workerName}`,
          });
        } catch (err) {
          steps.push({
            id: "receiving",
            label: `Email Routing (${domainMeta.name})`,
            status: "failed",
            detail: err instanceof Error ? err.message : "failed to enable Email Routing",
          });
        }
      }
    } else {
      steps.push({
        id: "receiving",
        label: `Email Routing (${domainMeta.name})`,
        status: "blocked",
        detail: `Domain has existing MX/Catch-All (${pf.classification}) - enable Takeover confirmation to replace automatically`,
      });
    }

    // First active alias on the customer's domain
    const local =
      (input.primaryLocal ?? "hello").toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
    if (hostDomain) {
      const existingAlias = await env.DB.prepare(
        `SELECT address FROM aliases WHERE domain_id = ?1 AND status = 'ACTIVE' LIMIT 1`,
      )
        .bind(hostDomain.id)
        .first<{ address: string }>();
      if (existingAlias) {
        resources.primaryAlias = existingAlias.address;
        steps.push({
          id: "alias",
          label: "Primary Mailbox Alias",
          status: "existing",
          detail: existingAlias.address,
        });
      } else {
        const createdAlias = await createAlias(env.DB, {
          domainId: hostDomain.id,
          domainName: hostDomain.name,
          localPart: local,
          label: "Primary",
        });
        resources.primaryAlias = createdAlias.address;
        steps.push({
          id: "alias",
          label: "Primary Mailbox Alias",
          status: "created",
          detail: createdAlias.address,
        });
      }
    } else {
      const primaryAlias = `${local}@${domainMeta.name}`;
      resources.primaryAlias = primaryAlias;
      steps.push({
        id: "alias",
        label: "Primary Mailbox Alias",
        status: "created",
        detail: primaryAlias,
      });
    }

    // Email Sending subdomain (`send.<domain>`)
    try {
      const sendingDomains = await client.listSendingDomains(input.zoneId);
      const alreadyEnabled = sendingDomains.find((s) => s.enabled);
      if (alreadyEnabled) {
        const via = alreadyEnabled.name ?? `send.${domainMeta.name}`;
        if (hostDomain) {
          await setDomainSendingVia(env.DB, hostDomain.id, via === hostDomain.name ? null : via);
          await setDomainSending(env.DB, hostDomain.id, {
            sendingStatus: SendingStatus.Enabled,
            sendingTag: alreadyEnabled.tag ?? null,
          });
        }
        resources.sendingDomain = via;
        steps.push({
          id: "sending",
          label: "Outbound Email Sending",
          status: "existing",
          detail: via,
        });
      } else {
        const sendSub = `send.${domainMeta.name}`;
        const createdSend = await client.enableSending(input.zoneId, sendSub);
        const via = createdSend?.name ?? sendSub;
        if (hostDomain) {
          await setDomainSendingVia(env.DB, hostDomain.id, via);
          await setDomainSending(env.DB, hostDomain.id, {
            sendingStatus: SendingStatus.Enabled,
            sendingTag: createdSend?.tag ?? null,
          });
        }
        resources.sendingDomain = via;
        steps.push({
          id: "sending",
          label: "Outbound Email Sending",
          status: "created",
          detail: via,
        });
      }
    } catch (err) {
      steps.push({
        id: "sending",
        label: "Outbound Email Sending",
        status: "skipped",
        detail: err instanceof Error ? `Tùy chọn (${err.message})` : "Tùy chọn (Email Sending Beta chưa bật trên tài khoản)",
      });
    }
  }

  const hasFailed = steps.some((s) => s.status === "failed");
  const hasBlocked = steps.some((s) => s.status === "blocked");
  const status: ByocDeploymentReport["status"] = hasFailed
    ? "FAILED"
    : hasBlocked
      ? "PARTIAL"
      : "SUCCEEDED";

  await env.DB.prepare(
    `UPDATE byoc_deployments
        SET target_domain = ?2,
            status = ?3,
            steps_json = ?4,
            resources_json = ?5,
            finished_at = ?6
      WHERE id = ?1`,
  )
    .bind(
      deploymentId,
      targetDomain,
      status,
      JSON.stringify(steps),
      JSON.stringify(resources),
      nowIso(),
    )
    .run();

  return { deploymentId, accountId, status, steps, resources };
}

export async function listByocDeployments(
  db: D1Database,
  workspaceId: string,
): Promise<
  Array<{
    id: string;
    cfAccountId: string;
    targetDomain: string | null;
    status: string;
    steps: ByocProvisionStep[];
    resources: Record<string, unknown>;
    startedAt: string;
    finishedAt: string | null;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT id, cf_account_id, target_domain, status, steps_json, resources_json, started_at, finished_at
         FROM byoc_deployments
        WHERE workspace_id = ?1
        ORDER BY started_at DESC LIMIT 20`,
    )
    .bind(workspaceId)
    .all<{
      id: string;
      cf_account_id: string;
      target_domain: string | null;
      status: string;
      steps_json: string;
      resources_json: string;
      started_at: string;
      finished_at: string | null;
    }>();

  return (results ?? []).map((r) => ({
    id: r.id,
    cfAccountId: r.cf_account_id,
    targetDomain: r.target_domain,
    status: r.status,
    steps: JSON.parse(r.steps_json) as ByocProvisionStep[],
    resources: JSON.parse(r.resources_json) as Record<string, unknown>,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }));
}

async function bootstrapCustomerD1Schema(
  token: string,
  accountId: string,
  d1DatabaseId: string,
  primaryAlias: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<ByocProvisionStep> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS byoc_messages (
       id TEXT PRIMARY KEY,
       sender TEXT NOT NULL,
       sender_name TEXT,
       recipient TEXT NOT NULL,
       subject TEXT NOT NULL,
       preview TEXT NOT NULL,
       text_body TEXT,
       html_body TEXT,
       otp_code TEXT,
       raw_key TEXT NOT NULL DEFAULT '',
       is_read INTEGER NOT NULL DEFAULT 0,
       starred INTEGER NOT NULL DEFAULT 0,
       archived INTEGER NOT NULL DEFAULT 0,
       trashed INTEGER NOT NULL DEFAULT 0,
       received_at TEXT NOT NULL
     );`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_received ON byoc_messages(received_at DESC);`,
    `CREATE TABLE IF NOT EXISTS byoc_aliases (
       address TEXT PRIMARY KEY,
       label TEXT,
       status TEXT NOT NULL DEFAULT 'ACTIVE',
       created_at TEXT NOT NULL
     );`,
  ];
  const sql = statements.join("\n");
  const res = await cfRaw<unknown>(
    token,
    "POST",
    `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(d1DatabaseId)}/query`,
    { sql },
    fetchImpl,
  );
  if (res.ok && primaryAlias) {
    await cfRaw<unknown>(
      token,
      "POST",
      `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(d1DatabaseId)}/query`,
      {
        sql: `INSERT OR IGNORE INTO byoc_aliases (address, label, status, created_at) VALUES (?, 'Primary', 'ACTIVE', ?)`,
        params: [primaryAlias, nowIso()],
      },
      fetchImpl,
    );
  }
  // Best-effort idempotent column migrations for customer D1s created on earlier schema v1
  if (res.ok) {
    const alterCols = [
      "ALTER TABLE byoc_messages ADD COLUMN sender_name TEXT;",
      "ALTER TABLE byoc_messages ADD COLUMN text_body TEXT;",
      "ALTER TABLE byoc_messages ADD COLUMN html_body TEXT;",
      "ALTER TABLE byoc_messages ADD COLUMN otp_code TEXT;",
      "ALTER TABLE byoc_messages ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE byoc_messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE byoc_messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE byoc_messages ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE byoc_aliases ADD COLUMN label TEXT;",
    ];
    for (const alterSql of alterCols) {
      await cfRaw<unknown>(
        token,
        "POST",
        `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(d1DatabaseId)}/query`,
        { sql: alterSql },
        fetchImpl,
      ).catch(() => null);
    }
  }
  return {
    id: "d1_schema",
    label: "Customer D1 Schema Bootstrap",
    status: res.ok ? "ok" : "blocked",
    detail: res.ok
      ? primaryAlias
        ? `Initialized v3 mailbox tables + ${primaryAlias}`
        : "Initialized v3 mailbox tables"
      : (res.error ?? "D1 query API did not complete schema bootstrap"),
  };
}

/**
 * 1-Minute Express BYOC Automation Pipeline (Exact Cloudflare Dependency Order):
 * 1. Connects & verifies customer's Cloudflare API token (or reuses saved Managed token)
 * 2. Provisions customer D1 database + optional R2, Queues, and Vectorize (never blocks Free plans)
 * 3. Bootstraps customer D1 v3 mailbox schema + primary alias remotely via Cloudflare D1 HTTP API
 * 4. Uploads Sovereign BYOC Worker v3 FIRST (with DB, optional R2, AI, OWNER_ACCESS_KEY) + attaches mail.<domain> with zone_id
 * 5. Configures Email Routing MX & Catch-All -> Worker (AFTER Worker exists!) + optional Email Sending
 * 6. Persists runtime metadata on byoc_connections so the live MailVault BYOC Mailbox opens immediately
 * 7. Sends an immediate Welcome Email to `hello@<domain>` to confirm real mail reception
 */
export async function expressSetupCustomerByoc(
  env: Env,
  workspaceId: string,
  input: ByocExpressSetupInput & { isDataPlaneOwner?: boolean; actorEmailVerified?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocExpressSetupResult> {
  const startedAtMs = Date.now();
  const orderedSteps: ByocProvisionStep[] = [];

  // 1. Verify / connect Cloudflare token
  let summary: ByocConnectionSummary;
  if (input.apiToken?.trim()) {
    summary = await connectCustomerCloudflare(
      env,
      workspaceId,
      {
        apiToken: input.apiToken.trim(),
        accountId: input.accountId?.trim() || undefined,
        storageMode: input.storageMode,
        isDataPlaneOwner: input.isDataPlaneOwner,
      },
      fetchImpl,
    );
    orderedSteps.push({
      id: "connect",
      label: "Cloudflare Account Verified",
      status: "ok",
      detail: summary.cfAccountName ?? summary.cfAccountId ?? "Connected",
    });
  } else {
    summary = await getByocConnectionSummary(env.DB, workspaceId);
    if (!summary.connected) {
      throw badRequest(
        "Paste your Cloudflare API token to launch the 60-second automatic setup.",
      );
    }
    orderedSteps.push({
      id: "connect",
      label: "Cloudflare Account Verified",
      status: "existing",
      detail: summary.cfAccountName ?? summary.cfAccountId ?? "Connected",
    });
  }

  let effectiveToken = input.apiToken?.trim() ?? "";
  if (!effectiveToken) {
    const row = await env.DB.prepare(
      `SELECT encrypted_token FROM byoc_connections WHERE workspace_id = ?1`,
    )
      .bind(workspaceId)
      .first<{ encrypted_token: string | null }>();
    if (row?.encrypted_token) {
      effectiveToken = await decryptSecret(env, row.encrypted_token, connectionAad(workspaceId));
    }
  }
  if (!effectiveToken) {
    throw badRequest(
      "Re-enter your Cloudflare API token because this connection runs in zero-retention mode.",
    );
  }

  const chosenZone =
    (input.zoneId
      ? summary.zones.find((z) => z.id === input.zoneId)
      : summary.zones.find((z) => z.status === "active") ?? summary.zones[0]) ?? null;
  const workerName = input.workerName || "mail-vault";
  const localPart =
    (input.primaryLocal ?? "hello").toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
  const targetDomainName = chosenZone?.name ?? null;
  const plannedPrimaryAlias = targetDomainName ? `${localPart}@${targetDomainName}` : null;

  // 2. Provision Infra FIRST (D1 + optional R2, Queues, Vectorize) — BEFORE Worker & Email Routing
  const infraReport = await provisionCustomerByocStack(
    env,
    workspaceId,
    {
      apiToken: effectiveToken,
      accountId: summary.cfAccountId ?? input.accountId,
      zoneId: chosenZone?.id ?? input.zoneId,
      primaryLocal: localPart,
      provisionInfra: true,
      provisionDomain: false,
      allowTakeover: false,
      workerName,
      isDataPlaneOwner: input.isDataPlaneOwner,
    },
    fetchImpl,
  );
  orderedSteps.push(...infraReport.steps);
  const resources: Record<string, unknown> = { ...infraReport.resources };

  const d1DatabaseId =
    typeof resources.d1DatabaseId === "string" ? resources.d1DatabaseId : null;
  const r2Ready = Boolean(resources.r2Ready);

  // 3. Bootstrap Customer D1 Schema
  if (d1DatabaseId) {
    const schemaStep = await bootstrapCustomerD1Schema(
      effectiveToken,
      infraReport.accountId,
      d1DatabaseId,
      plannedPrimaryAlias,
      fetchImpl,
    );
    orderedSteps.push(schemaStep);
  }

  // 4. Upload Sovereign BYOC Worker FIRST (so Email Routing Catch-All target Worker exists!)
  const customDomain =
    input.attachCustomDomain !== false && targetDomainName ? `mail.${targetDomainName}` : undefined;
  // Preserve existing OWNER_ACCESS_KEY on retry so previously saved credentials keep working.
  const existingConnKey = await env.DB.prepare(
    `SELECT encrypted_node_key FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{ encrypted_node_key: string | null }>()
    .catch(() => null);
  const existingPlainKey = existingConnKey?.encrypted_node_key
    ? await decryptSecret(env, existingConnKey.encrypted_node_key, `workspace:${workspaceId}:byoc-node-key`).catch(() => null)
    : null;
  const generatedNewKey = !existingPlainKey;
  const ownerAccessKey = existingPlainKey ?? randomToken(24);
  let mailboxUrl: string | null = null;
  let workerUploaded = false;
  let attachedCustomDomain: string | null = null;

  try {
    const deployOutcome = await deployWorkerBundleToCustomer(
      env,
      workspaceId,
      {
        apiToken: effectiveToken,
        accountId: infraReport.accountId,
        workerName,
        customDomain,
        zoneId: chosenZone?.id,
        d1DatabaseId: d1DatabaseId ?? undefined,
        attachR2: r2Ready,
        r2BucketName: "mail-vault-storage",
        ownerAccessKey,
        isDataPlaneOwner: input.isDataPlaneOwner,
      },
      fetchImpl,
    );
    workerUploaded = deployOutcome.scriptUploaded;
    if (deployOutcome.customDomainAttached && customDomain) {
      attachedCustomDomain = customDomain;
      // Never embed OWNER_ACCESS_KEY inside mailboxUrl query strings.
      mailboxUrl = `https://${customDomain}`;
      resources.customDomain = customDomain;
    }
    resources.workerVersion = deployOutcome.version;
    orderedSteps.push({
      id: "worker_deploy",
      label: "Sovereign Worker & Domain",
      status: deployOutcome.customDomainAttached ? "created" : "ok",
      detail: deployOutcome.customDomainAttached && customDomain
        ? `v${deployOutcome.version} -> ${customDomain}`
        : customDomain && deployOutcome.customDomainError
          ? `v${deployOutcome.version} uploaded (${workerName}); custom domain note: ${deployOutcome.customDomainError}`
          : `v${deployOutcome.version} uploaded (${workerName})`,
    });
  } catch (err) {
    orderedSteps.push({
      id: "worker_deploy",
      label: "Sovereign Worker & Domain",
      status: "blocked",
      detail: err instanceof Error ? err.message : "Worker upload requires Workers Scripts Edit permission",
    });
  }

  // 5. Configure Domain Email Routing MX + Catch-All -> Worker (AFTER Worker exists!) + Optional Sending
  let domainName = targetDomainName;
  let primaryAlias = plannedPrimaryAlias;
  const targetZoneId = chosenZone?.id ?? input.zoneId;

  if (targetZoneId) {
    const domainReport = await provisionCustomerByocStack(
      env,
      workspaceId,
      {
        apiToken: effectiveToken,
        accountId: infraReport.accountId,
        zoneId: targetZoneId,
        primaryLocal: localPart,
        provisionInfra: false,
        provisionDomain: true,
        workerName,
        allowTakeover: Boolean(input.allowTakeover),
        isDataPlaneOwner: input.isDataPlaneOwner,
      },
      fetchImpl,
    );
    orderedSteps.push(...domainReport.steps);
    Object.assign(resources, domainReport.resources);
    if (typeof domainReport.resources.domain === "string") {
      domainName = domainReport.resources.domain;
    }
    if (typeof domainReport.resources.primaryAlias === "string") {
      primaryAlias = domainReport.resources.primaryAlias;
    }
  }

  // 6. Persist runtime metadata on byoc_connections for the built-in Live BYOC Mailbox
  // In EPHEMERAL (zero-retention) mode, NEVER persist encrypted_node_key to host D1.
  const isEphemeral = (summary.storageMode ?? input.storageMode) === "EPHEMERAL";
  const encryptedNodeKey =
    workerUploaded && !isEphemeral
      ? await encryptSecret(env, ownerAccessKey, `workspace:${workspaceId}:byoc-node-key`)
      : null;
  await env.DB.prepare(
    `UPDATE byoc_connections
        SET d1_database_id = COALESCE(?2, d1_database_id),
            worker_name = CASE WHEN ?10 = 1 THEN ?3 ELSE worker_name END,
            custom_domain = COALESCE(?4, custom_domain),
            zone_id = COALESCE(?11, zone_id),
            primary_domain = COALESCE(?5, primary_domain),
            primary_alias = COALESCE(?6, primary_alias),
            r2_ready = ?7,
            encrypted_node_key = CASE WHEN ?12 = 1 THEN NULL ELSE COALESCE(?8, encrypted_node_key) END,
            updated_at = ?9
      WHERE workspace_id = ?1`,
  )
    .bind(
      workspaceId,
      d1DatabaseId,
      workerName,
      attachedCustomDomain,
      domainName,
      primaryAlias,
      r2Ready ? 1 : 0,
      encryptedNodeKey,
      nowIso(),
      workerUploaded ? 1 : 0,
      chosenZone?.id ?? null,
      isEphemeral ? 1 : 0,
    )
    .run();

  // 7. Dispatch live verification Welcome Email ONLY for active zones & verified user accounts
  const zoneIsActive = chosenZone?.status === "active";
  if (
    input.sendTestEmail !== false &&
    primaryAlias &&
    domainName &&
    zoneIsActive &&
    input.actorEmailVerified !== false
  ) {
    const testSent = await sendByocWelcomeTestEmail(env, {
      to: primaryAlias,
      domainName,
      mailboxUrl,
    });
    orderedSteps.push({
      id: "welcome_email",
      label: "Live Verification Email",
      status: testSent ? "ok" : "skipped",
      detail: testSent
        ? `Welcome email dispatched to ${primaryAlias}`
        : env.EMAIL
          ? "Welcome email could not be delivered (check sender status or suppression list)"
          : "Email Sending binding skipped in current environment",
    });
  }

  const hasFailed = orderedSteps.some((s) => s.status === "failed");
  const hasBlocked = orderedSteps.some((s) => s.status === "blocked");
  const status: ByocExpressSetupResult["status"] = hasFailed
    ? "FAILED"
    : hasBlocked
      ? "PARTIAL"
      : "SUCCEEDED";

  // Update the main deployment record with full end-to-end steps and status
  await env.DB.prepare(
    `UPDATE byoc_deployments
        SET target_domain = ?2,
            status = ?3,
            steps_json = ?4,
            resources_json = ?5,
            finished_at = ?6
      WHERE id = ?1`,
  )
    .bind(
      infraReport.deploymentId,
      domainName,
      status,
      JSON.stringify(orderedSteps),
      JSON.stringify(resources),
      nowIso(),
    )
    .run();

  return {
    deploymentId: infraReport.deploymentId,
    accountId: infraReport.accountId,
    status,
    durationMs: Date.now() - startedAtMs,
    domain: domainName,
    primaryAlias,
    d1DatabaseId,
    mailboxUrl,
    storageMode: isEphemeral ? "EPHEMERAL" : "MANAGED",
    oneTimeAccessKey: workerUploaded && (generatedNewKey || isEphemeral) ? ownerAccessKey : null,
    steps: orderedSteps,
    resources,
  };
}
