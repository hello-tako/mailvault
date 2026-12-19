import {
  CF_HEX_ID_RE,
  PreflightClassification,
  SendingStatus,
  type ByocAccountSummary,
  type ByocCapabilityCheck,
  type ByocConnectionSummary,
  type ByocCreateZoneInput,
  type ByocCreateZoneResult,
  type ByocDeliverabilityResult,
  type ByocDeploymentView,
  type ByocDiscoveredZoneSummary,
  type ByocDomainSummary,
  type ByocExpressSetupInput,
  type ByocExpressSetupResult,
  type ByocHealResult,
  type ByocPreflightInput,
  type ByocPreflightResult,
  type ByocProbeAuthResults,
  type ByocProbeMode,
  type ByocProbeResult,
  type ByocProvisionInput,
  type ByocProvisionStep,
  type ByocProvisioningEventView,
  type ByocRoutingAddressInput,
  type ByocStepErrorCode,
  type ByocStepInput,
  type ByocStepRemediation,
  type ByocStorageMode,
  type ByocTokenGuide,
  type DeliverabilityDriftItem,
  type DiscoveredZone,
  type EmailLang,
} from "@mailvault/shared";
import { DEFAULT_DELIVERY_EVENTS, createCloudflareClient, type CloudflareClient } from "../cf/api-client";
import type { CfQueueSummary, CfEventSubscription, CfDnsRecord, CfEnvelope, CfZone } from "../cf/types";
import { createAlias } from "../db/aliases";
import {
  getDomainByZoneId,
  setDomainSending,
  setDomainSendingVia,
  upsertDiscoveredZones,
} from "../db/domains";
import { authEmailFrom, type Env } from "../env";
import { AppError, badRequest, forbidden, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { newId, nowIso, randomToken } from "../lib/util";
import { assessEmailAuthAlignment } from "../mail/deliverability";
import { isApexDnsRecord, isCloudflareRoutingMx } from "../provisioning/mx";
import { preflightZone } from "../provisioning/preflight";
import { provisionDomain } from "../provisioning/provisioner";
import { mergeSpfRecords } from "../provisioning/setup";
import { sendByocWelcomeTestEmail } from "./auth-mail";
import { byocNodeKeyAad, byocTokenAad, getValidByocToken } from "./cf-oauth";
import { decryptSecret, encryptSecret, maskSecretHint } from "./crypto";
import { checkOperation } from "./guards";
import {
  getEffectiveWorkspaceEntitlements,
  releaseWorkspaceDomainReservation,
  reserveWorkspaceDomain,
  SELF_HOSTED_OPERATOR_ENTITLEMENTS,
} from "./entitlements";
import { SOVEREIGN_WORKER_VERSION, deployWorkerBundleToCustomer } from "./fleet";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const D1_DB_NAME = "mail-vault-db";
const R2_STORAGE_BUCKET = "mail-vault-storage";
const BYOC_SCHEMA_VERSION = 3;
const DEPLOYMENT_LOCK_WINDOW_MS = 2 * 60_000;

const FREE_PERMS = [
  { key: "account_settings", type: "read" },
  { key: "d1", type: "edit" },
  { key: "workers_scripts", type: "edit" },
  { key: "zone", type: "edit" },
  { key: "zone_settings", type: "edit" },
  { key: "dns", type: "edit" },
  { key: "email_routing", type: "edit" },
  { key: "email_routing_addresses", type: "edit" },
] as const;

const FULL_PERMS = [
  ...FREE_PERMS,
  { key: "workers_r2", type: "edit" },
  { key: "email_sending", type: "edit" },
  { key: "queues", type: "edit" },
  { key: "notifications", type: "edit" },
  { key: "event_subscriptions", type: "edit" },
] as const;

const EXPRESS_STEP_DEFS = [
  { id: "inspect", label: "Verify token & inspect account/zone" },
  { id: "database", label: "Create D1 database & apply versioned schema" },
  { id: "storage", label: "Ensure R2 bucket (mail-vault-storage, optional)" },
  { id: "worker", label: "Deploy sovereign mail Worker & enable workers.dev" },
  { id: "domain", label: "Attach custom domain mail.<domain>" },
  { id: "routing", label: "Enable Email Routing, catch-all, SPF/DMARC & seed primary alias" },
  { id: "sending", label: "Configure Email Sending (send.<domain>) & check sending limits" },
] as const;

type ExpressStepId = (typeof EXPRESS_STEP_DEFS)[number]["id"];
const CORE_STEP_IDS = new Set<string>(["inspect", "database", "worker"]);
const DMARC_CONFLICT_CODES = new Set(["dmarc.multiple", "dmarc.incompatible"]);

export type CloudflareTokenGuide = ByocTokenGuide;

export function buildCloudflareTokenGuide(
  opts: { lang?: string; oauthAvailable?: boolean } = {},
): ByocTokenGuide {
  const freeKeys = encodeURIComponent(JSON.stringify(FREE_PERMS));
  const fullKeys = encodeURIComponent(JSON.stringify(FULL_PERMS));
  const freeName = encodeURIComponent("MailVault BYOC (Free)");
  const fullName = encodeURIComponent("MailVault BYOC (Full)");

  const templates: ByocTokenGuide["templates"] = {
    user: {
      free: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${freeKeys}&accountId=*&zoneId=all&name=${freeName}`,
      full: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${fullKeys}&accountId=*&zoneId=all&name=${fullName}`,
    },
    account: {
      free: `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${freeKeys}&name=${freeName}`,
      full: `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${fullKeys}&name=${fullName}`,
    },
  };

  const isEn = opts.lang?.trim().toLowerCase() === "en";
  const oauthAvailable = Boolean(opts.oauthAvailable);

  if (isEn) {
    return {
      dashboardUrl: templates.user.full,
      templates,
      oauthAvailable,
      accountPermissions: [
        "Account -> Account Settings -> Read (Required)",
        "Account -> D1 -> Edit (Required - stores your mailbox)",
        "Account -> Workers Scripts -> Edit (Required - deploys your inbound mail Worker)",
        "Account -> Email Routing Addresses -> Edit (Required - verified forwarding addresses)",
        "Account -> Workers R2 Storage -> Edit (Optional - stores raw .eml & attachments)",
        "Account -> Email Sending -> Edit (Optional - outbound mail via send.<domain>)",
        "Account -> Queues -> Edit (Optional - Workers Paid plan for delivery events)",
        "Account -> Notifications / Event Subscriptions -> Edit (Optional - bounce & delivery webhooks)",
      ],
      zonePermissions: [
        "Zone -> Zone -> Edit (Required - discover and manage your domains)",
        "Zone -> Zone Settings -> Edit (Required - enable Email Routing on the zone)",
        "Zone -> DNS -> Edit (Required - configure MX/SPF/DKIM/DMARC/MTA-STS records)",
        "Zone -> Email Routing Rules -> Edit (Required - route inbound mail to your Worker)",
      ],
      notes: [
        "Select 'Include -> All zones from an account' (or explicitly select every domain you want to host email on).",
        "Works cleanly on both Cloudflare Free and Paid accounts: R2, Queues, and Email Sending are skipped safely if not enabled.",
        "100% of your email data, D1 database, and Worker run inside your own Cloudflare account.",
      ],
    };
  }

  return {
    dashboardUrl: templates.user.full,
    templates,
    oauthAvailable,
    accountPermissions: [
      "Account -> Account Settings -> Read (Bắt buộc)",
      "Account -> D1 -> Edit (Bắt buộc - lưu hộp thư)",
      "Account -> Workers Scripts -> Edit (Bắt buộc - triển khai Worker nhận thư)",
      "Account -> Email Routing Addresses -> Edit (Bắt buộc - địa chỉ chuyển tiếp xác minh)",
      "Account -> Workers R2 Storage -> Edit (Tùy chọn - lưu bản gốc .eml và tệp đính kèm)",
      "Account -> Email Sending -> Edit (Tùy chọn - gửi thư đi qua send.<domain>)",
      "Account -> Queues -> Edit (Tùy chọn - gói Workers Paid cho sự kiện gửi thư)",
      "Account -> Notifications / Event Subscriptions -> Edit (Tùy chọn - sự kiện giao thư & cảnh báo)",
    ],
    zonePermissions: [
      "Zone -> Zone -> Edit (Bắt buộc - phát hiện và quản lý tên miền)",
      "Zone -> Zone Settings -> Edit (Bắt buộc - kích hoạt Email Routing trên tên miền)",
      "Zone -> DNS -> Edit (Bắt buộc - cấu hình MX/SPF/DKIM/DMARC/MTA-STS)",
      "Zone -> Email Routing Rules -> Edit (Bắt buộc - định tuyến thư vào Worker)",
    ],
    notes: [
      "Chọn 'Include -> All zones from an account' (hoặc chọn đúng các tên miền bạn muốn chạy email).",
      "Hỗ trợ hoàn hảo cả tài khoản Cloudflare Free lẫn Paid: R2, Queues và Email Sending tự động bỏ qua an toàn nếu chưa kích hoạt.",
      "Toàn bộ dữ liệu email, cơ sở dữ liệu D1 và Worker nằm 100% trong tài khoản Cloudflare của chính bạn.",
    ],
  };
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeHost(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\.$/, "").toLowerCase();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CfRawResult<T> {
  ok: boolean;
  status: number;
  result: T | null;
  resultInfo?: CfEnvelope<T>["result_info"];
  error: string | null;
}

async function cfRaw<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<CfRawResult<T>> {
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
    return { ok: true, status: res.status, result: json.result, resultInfo: json.result_info, error: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      result: null,
      error: err instanceof Error ? err.message : "network error",
    };
  }
}

async function queryCustomerD1Raw<T = Record<string, unknown>>(
  token: string,
  accountId: string,
  d1DatabaseId: string,
  sql: string,
  params: Array<string | number | null> = [],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; rows: T[]; error: string | null }> {
  const res = await cfRaw<Array<{ success?: boolean; results?: T[] }>>(
    token,
    "POST",
    `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(d1DatabaseId)}/query`,
    params.length > 0 ? { sql, params } : { sql },
    fetchImpl,
  );
  if (!res.ok) {
    return { ok: false, rows: [], error: res.error };
  }
  const first = Array.isArray(res.result) ? res.result[0] : undefined;
  return { ok: true, rows: Array.isArray(first?.results) ? first.results : [], error: null };
}

export function isSameHostAccount(env: Env, accountId: string): boolean {
  const hostAcc = env.CF_ACCOUNT_ID?.trim().toLowerCase();
  return Boolean(hostAcc && hostAcc === accountId.toLowerCase());
}

export interface InspectedCloudflareAccount {
  accountId: string;
  accountName: string | null;
  accounts: ByocAccountSummary[];
  zones: CfZone[];
  capabilities: ByocCapabilityCheck[];
  tokenVerified: boolean;
  tokenType: "user" | "account" | "unknown";
}

function interpretVerifyPayload(
  result: unknown,
  kind: "user" | "account",
): { verified: boolean; type: "user" | "account" | "unknown" } | "inactive" {
  if (isPlainRecord(result) && typeof result.status === "string") {
    return result.status.trim().toLowerCase() === "active"
      ? { verified: true, type: kind }
      : "inactive";
  }
  return { verified: false, type: "unknown" };
}

async function verifyCloudflareToken(
  token: string,
  preferredAccountId: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{
  tokenVerified: boolean;
  tokenType: "user" | "account" | "unknown";
  discoveredAccountId?: string;
}> {
  const userRes = await cfRaw<{ status?: string }>(
    token,
    "GET",
    "/user/tokens/verify",
    undefined,
    fetchImpl,
  );
  if (userRes.ok) {
    const parsed = interpretVerifyPayload(userRes.result, "user");
    if (parsed === "inactive") {
      throw badRequest("Cloudflare API token is invalid or inactive.");
    }
    return { tokenVerified: parsed.verified, tokenType: parsed.type };
  }

  const isAuthOrScopeReject =
    userRes.status === 400 || userRes.status === 401 || userRes.status === 403;

  if (isAuthOrScopeReject) {
    let candidateAccountId =
      preferredAccountId && CF_HEX_ID_RE.test(preferredAccountId) ? preferredAccountId : undefined;
    let listedAccountFromToken = false;

    // Account API Tokens cannot call /user/tokens/verify; auto-discover the accessible account
    // when preferredAccountId was omitted so first-paste works without manual Account ID entry.
    if (!candidateAccountId) {
      const listRes = await cfRaw<Array<{ id?: string; name?: string }>>(
        token,
        "GET",
        "/accounts?per_page=20",
        undefined,
        fetchImpl,
      );
      if (listRes.status === 401) {
        throw badRequest("Cloudflare API token is invalid or inactive.");
      }
      if (listRes.ok && Array.isArray(listRes.result)) {
        const firstAcc = listRes.result.find((a) => a?.id && CF_HEX_ID_RE.test(a.id));
        if (firstAcc?.id) {
          candidateAccountId = firstAcc.id;
          listedAccountFromToken = true;
        }
      }
    }

    if (candidateAccountId) {
      const accRes = await cfRaw<{ status?: string }>(
        token,
        "GET",
        `/accounts/${encodeURIComponent(candidateAccountId)}/tokens/verify`,
        undefined,
        fetchImpl,
      );
      if (accRes.ok) {
        const parsed = interpretVerifyPayload(accRes.result, "account");
        if (parsed === "inactive") {
          throw badRequest("Cloudflare API token is invalid or inactive.");
        }
        return {
          tokenVerified: parsed.verified,
          tokenType: parsed.type,
          discoveredAccountId: candidateAccountId,
        };
      }
      if (accRes.status === 401) {
        throw badRequest("Cloudflare API token is invalid or inactive.");
      }
      // Fallback read check on /accounts/:id when /accounts/:id/tokens/verify is unavailable.
      const readAcc = await cfRaw<{ id?: string; name?: string }>(
        token,
        "GET",
        `/accounts/${encodeURIComponent(candidateAccountId)}`,
        undefined,
        fetchImpl,
      );
      if (readAcc.ok && readAcc.result?.id) {
        return {
          tokenVerified: true,
          tokenType: "account",
          discoveredAccountId: readAcc.result.id,
        };
      }
      if (readAcc.status === 401) {
        throw badRequest("Cloudflare API token is invalid or inactive.");
      }
      if (listedAccountFromToken) {
        return {
          tokenVerified: true,
          tokenType: "account",
          discoveredAccountId: candidateAccountId,
        };
      }
      if (accRes.status === 404) {
        return { tokenVerified: false, tokenType: "unknown" };
      }
      if (userRes.status === 401) {
        throw badRequest("Cloudflare API token is invalid or inactive.");
      }
      return { tokenVerified: false, tokenType: "unknown" };
    }
  }

  if (userRes.status === 401) {
    throw badRequest("Cloudflare API token is invalid or inactive.");
  }
  return { tokenVerified: false, tokenType: "unknown" };
}

export async function inspectCustomerCloudflare(
  token: string,
  preferredAccountId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InspectedCloudflareAccount> {
  const trimmedPreferred = preferredAccountId?.trim() || undefined;
  if (trimmedPreferred && !CF_HEX_ID_RE.test(trimmedPreferred)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }

  const verifiedInfo = await verifyCloudflareToken(token, trimmedPreferred, fetchImpl);
  let tokenVerified = verifiedInfo.tokenVerified;
  let tokenType = verifiedInfo.tokenType;
  const { discoveredAccountId } = verifiedInfo;
  const effectivePreferred = trimmedPreferred || discoveredAccountId;

  const accounts: ByocAccountSummary[] = [];
  let accountsOk = false;
  for (let page = 1; page <= 5; page += 1) {
    const accountsRes = await cfRaw<Array<{ id: string; name?: string }>>(
      token,
      "GET",
      `/accounts?per_page=50&page=${page}`,
      undefined,
      fetchImpl,
    );
    if (accountsRes.status === 401) {
      throw new AppError(400, "INVALID_CF_TOKEN", "Cloudflare rejected this API token (401 Unauthorized).");
    }
    if (!accountsRes.ok) break;
    accountsOk = true;
    const batch = Array.isArray(accountsRes.result) ? accountsRes.result : [];
    for (const acc of batch) {
      if (acc?.id && !accounts.some((existing) => existing.id.toLowerCase() === acc.id.toLowerCase())) {
        accounts.push({ id: acc.id, name: acc.name ?? acc.id });
      }
    }
    const totalPages = accountsRes.resultInfo?.total_pages;
    if (typeof totalPages === "number") {
      if (page >= totalPages) break;
    } else if (batch.length < 50) {
      break;
    }
  }

  const client = createCloudflareClient({
    token,
    accountId: trimmedPreferred || undefined,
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

  const matchedAccount = effectivePreferred
    ? accounts.find((a) => a.id.toLowerCase() === effectivePreferred.toLowerCase())
    : accounts[0];
  const zoneAccount = effectivePreferred
    ? zones.find((z) => z.account?.id?.toLowerCase() === effectivePreferred.toLowerCase())?.account
    : zones.find((z) => z.account?.id)?.account;

  let accountId = matchedAccount?.id || zoneAccount?.id || discoveredAccountId || "";
  let accountName = matchedAccount?.name ?? zoneAccount?.name ?? null;
  let accountVerified = Boolean(matchedAccount || zoneAccount || discoveredAccountId);

  if (trimmedPreferred && !matchedAccount && !zoneAccount) {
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
    if (!accounts.some((a) => a.id.toLowerCase() === accountId.toLowerCase())) {
      accounts.push({ id: accountId, name: accountName ?? accountId });
    }
  }

  if (!accountId || !CF_HEX_ID_RE.test(accountId)) {
    throw badRequest(
      "Could not discover a Cloudflare Account ID from this token. Add 'Account Settings -> Read' or 'Zone -> Read', or supply your Account ID explicitly.",
    );
  }

  if (!tokenVerified && tokenType === "unknown" && (accountsOk || accountVerified)) {
    tokenVerified = true;
    tokenType = "unknown";
  }

  const encAccountId = encodeURIComponent(accountId);
  const [d1Probe, workersProbe, r2Probe, queuesProbe] = await Promise.all([
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/d1/database?per_page=10`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/workers/scripts`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/r2/buckets`, undefined, fetchImpl),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/queues`, undefined, fetchImpl),
  ]);

  const capabilities: ByocCapabilityCheck[] = [
    {
      capability: "account",
      ok: accountsOk || accountVerified,
      required: true,
      verifiedScope: "read",
      permission: "Account -> Account Settings -> Read",
      detail: accountName ?? accountId,
    },
    {
      capability: "zones",
      ok: zonesError === null,
      required: true,
      verifiedScope: "read",
      permission: "Zone -> Zone -> Read",
      detail: zonesError ?? `${zones.length} zone(s) visible`,
    },
    {
      capability: "d1",
      ok: d1Probe.ok,
      required: true,
      verifiedScope: "read",
      permission: "Account -> D1 -> Edit",
      detail: d1Probe.ok ? "ready" : (d1Probe.error ?? undefined),
    },
    {
      capability: "workers",
      ok: workersProbe.ok,
      required: true,
      verifiedScope: "read",
      permission: "Account -> Workers Scripts -> Edit",
      detail: workersProbe.ok ? "ready" : (workersProbe.error ?? undefined),
    },
    {
      capability: "r2",
      ok: r2Probe.ok,
      required: false,
      verifiedScope: "read",
      permission: "Account -> Workers R2 Storage -> Edit",
      detail: r2Probe.ok ? "ready" : (r2Probe.error ?? "optional"),
    },
    {
      capability: "queues",
      ok: queuesProbe.ok,
      required: false,
      verifiedScope: "read",
      permission: "Account -> Queues -> Edit",
      detail: queuesProbe.ok ? "ready" : (queuesProbe.error ?? "optional"),
    },
  ];

  // Scope zone probes to the selected account when possible; skip when no zones exist yet
  // so fresh Cloudflare accounts are not falsely flagged as missing zone permissions.
  const accountZones = zones.filter(
    (z) => !z.account?.id || z.account.id.toLowerCase() === accountId.toLowerCase(),
  );
  const sampleZone =
    accountZones.find((z) => z.status === "active") ??
    accountZones[0] ??
    zones.find((z) => z.status === "active") ??
    zones[0];

  if (sampleZone) {
    const encZoneId = encodeURIComponent(sampleZone.id);
    const [zoneSettingsProbe, dnsOk, routingOk, sendingOk] = await Promise.all([
      cfRaw<unknown>(token, "GET", `/zones/${encZoneId}/email/routing`, undefined, fetchImpl),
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
        capability: "zone_settings",
        ok: zoneSettingsProbe.ok,
        required: true,
        verifiedScope: "read",
        permission: "Zone -> Zone Settings -> Edit",
        detail: zoneSettingsProbe.ok ? sampleZone.name : (zoneSettingsProbe.error ?? "denied"),
      },
      {
        capability: "dns",
        ok: dnsOk.ok,
        required: true,
        verifiedScope: "read",
        permission: "Zone -> DNS -> Edit",
        detail: dnsOk.detail,
      },
      {
        capability: "email_routing",
        ok: routingOk.ok,
        required: true,
        verifiedScope: "read",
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

  return {
    accountId,
    accountName,
    accounts,
    zones: accountZones.length > 0 ? accountZones : zones,
    capabilities,
    tokenVerified,
    tokenType,
  };
}

function toZoneSummaries(zones: CfZone[]): ByocDiscoveredZoneSummary[] {
  return zones.map((z) => ({
    id: z.id,
    name: z.name,
    status: z.status,
    type: z.type,
    ...(z.account?.id ? { accountId: z.account.id } : {}),
  }));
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
  const tokenHint = maskSecretHint(input.apiToken);
  const zoneSummaries = toZoneSummaries(inspected.zones);
  const missingRequired = inspected.capabilities
    .filter((c) => c.required && !c.ok)
    .map((c) => c.capability);

  if (missingRequired.length > 0) {
    return {
      connected: false,
      saved: false,
      missingRequired,
      cfAccountId: inspected.accountId,
      cfAccountName: inspected.accountName,
      authType: "api_token",
      storageMode: input.storageMode,
      hasStoredToken: false,
      tokenHint,
      status: "MISSING_PERMISSIONS",
      tokenVerified: inspected.tokenVerified,
      tokenType: inspected.tokenType,
      capabilities: inspected.capabilities,
      accounts: inspected.accounts,
      zones: zoneSummaries,
      lastVerifiedAt: now,
    };
  }

  const isManaged = input.storageMode === "MANAGED";
  const encryptedToken = isManaged
    ? await encryptSecret(env, input.apiToken, byocTokenAad(workspaceId))
    : null;
  const status = isManaged ? "CONNECTED" : "EPHEMERAL_READY";

  await env.DB.prepare(
    `INSERT INTO byoc_connections
       (id, workspace_id, cf_account_id, cf_account_name, auth_type, storage_mode, encrypted_token,
        encrypted_refresh_token, token_expires_at, oauth_scope, token_hint,
        capabilities_json, zones_json, status, last_verified_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'api_token', ?5, ?6, NULL, NULL, NULL, ?7, ?8, ?9, ?10, ?11, ?11, ?11)
     ON CONFLICT(workspace_id) DO UPDATE SET
       id = COALESCE(byoc_connections.id, excluded.id),
       cf_account_id = excluded.cf_account_id,
       cf_account_name = excluded.cf_account_name,
       auth_type = 'api_token',
       storage_mode = excluded.storage_mode,
       encrypted_token = excluded.encrypted_token,
       encrypted_refresh_token = NULL,
       token_expires_at = NULL,
       oauth_scope = NULL,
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

  const summary = await getByocConnectionSummary(env.DB, workspaceId);
  return {
    ...summary,
    saved: true,
    missingRequired: [],
    tokenVerified: inspected.tokenVerified,
    tokenType: inspected.tokenType,
    accounts: inspected.accounts,
  };
}

/**
 * Multi-Account Switch: switches the active Cloudflare account for a workspace using its
 * stored Managed/OAuth token, re-inspects capabilities & zones for that account, and persists.
 */
export async function selectCustomerCloudflareAccount(
  env: Env,
  workspaceId: string,
  accountId: string,
  opts: { isDataPlaneOwner?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ByocConnectionSummary> {
  const cleanAccountId = accountId.trim();
  if (!CF_HEX_ID_RE.test(cleanAccountId)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }
  if (isSameHostAccount(env, cleanAccountId) && !opts.isDataPlaneOwner) {
    throw forbidden("You cannot bind a BYOC workspace to the platform host Cloudflare account.");
  }

  const token = await getValidByocToken(env, workspaceId, fetchImpl);
  if (!token) {
    throw badRequest(
      "No stored Cloudflare token available for account switching. Connect a Managed API token or Cloudflare OAuth first.",
    );
  }

  const inspected = await inspectCustomerCloudflare(token, cleanAccountId, fetchImpl);
  if (inspected.accountId.toLowerCase() !== cleanAccountId.toLowerCase()) {
    throw forbidden("Selected Cloudflare account is not accessible by this API token.");
  }

  const hasAccountScopedZones = inspected.zones.some((z) => Boolean(z.account?.id));
  const filteredZones = hasAccountScopedZones
    ? inspected.zones.filter(
        (z) => !z.account?.id || z.account.id.toLowerCase() === cleanAccountId.toLowerCase(),
      )
    : inspected.zones;

  const missingRequired = inspected.capabilities
    .filter((c) => c.required && !c.ok)
    .map((c) => c.capability);
  const dbStatus = missingRequired.length === 0 ? "CONNECTED" : "NEEDS_REAUTH";
  const zoneSummaries = toZoneSummaries(filteredZones);
  const now = nowIso();

  await env.DB.prepare(
    `UPDATE byoc_connections
        SET cf_account_id = ?2,
            cf_account_name = ?3,
            capabilities_json = ?4,
            zones_json = ?5,
            status = ?6,
            last_verified_at = ?7,
            updated_at = ?7
      WHERE workspace_id = ?1`,
  )
    .bind(
      workspaceId,
      inspected.accountId,
      inspected.accountName,
      JSON.stringify(inspected.capabilities),
      JSON.stringify(zoneSummaries),
      dbStatus,
      now,
    )
    .run();

  const summary = await getByocConnectionSummary(env.DB, workspaceId);
  return {
    ...summary,
    saved: true,
    missingRequired,
    tokenVerified: inspected.tokenVerified,
    tokenType: inspected.tokenType,
    accounts: inspected.accounts,
    zones: zoneSummaries,
  };
}

export async function listByocDomains(
  db: D1Database,
  workspaceId: string,
): Promise<ByocDomainSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT id, cf_zone_id, name, zone_status, worker_name, custom_domain, workers_dev_url,
              mail_status, sending_domain, sending_status, event_subscription_id,
              tls_status, primary_alias, accent_color, display_label, updated_at
         FROM byoc_domains
        WHERE workspace_id = ?1
        ORDER BY updated_at DESC`,
    )
    .bind(workspaceId)
    .all<{
      id: string;
      cf_zone_id: string;
      name: string;
      zone_status: string;
      worker_name: string;
      custom_domain: string | null;
      workers_dev_url: string | null;
      mail_status: string;
      sending_domain: string | null;
      sending_status: string;
      event_subscription_id: string | null;
      tls_status: string;
      primary_alias: string | null;
      accent_color: string | null;
      display_label: string | null;
      updated_at: string;
    }>();

  return (results ?? []).map((r) => ({
    id: r.id,
    cfZoneId: r.cf_zone_id,
    name: r.name,
    zoneStatus: r.zone_status,
    workerName: r.worker_name,
    customDomain: r.custom_domain ?? null,
    workersDevUrl: r.workers_dev_url ?? null,
    mailStatus: r.mail_status,
    sendingDomain: r.sending_domain ?? null,
    sendingStatus: r.sending_status,
    eventSubscriptionId: r.event_subscription_id ?? null,
    tlsStatus: r.tls_status,
    primaryAlias: r.primary_alias ?? null,
    accentColor: r.accent_color ?? null,
    displayLabel: r.display_label ?? null,
    updatedAt: r.updated_at,
  }));
}

export async function patchByocDomain(
  db: D1Database,
  workspaceId: string,
  idOrZoneId: string,
  patch: {
    accentColor?: string | null;
    displayLabel?: string | null;
    setPrimary?: boolean;
  },
): Promise<ByocDomainSummary> {
  const lookup = idOrZoneId.trim();
  const row = await db
    .prepare(
      `SELECT id, cf_zone_id, name, zone_status, worker_name, custom_domain, workers_dev_url,
              mail_status, sending_domain, sending_status, event_subscription_id,
              tls_status, primary_alias, accent_color, display_label, updated_at
         FROM byoc_domains
        WHERE workspace_id = ?1
          AND (id = ?2 OR cf_zone_id = ?2 OR LOWER(name) = LOWER(?2))
        LIMIT 1`,
    )
    .bind(workspaceId, lookup)
    .first<{
      id: string;
      cf_zone_id: string;
      name: string;
      zone_status: string;
      worker_name: string;
      custom_domain: string | null;
      workers_dev_url: string | null;
      mail_status: string;
      sending_domain: string | null;
      sending_status: string;
      event_subscription_id: string | null;
      tls_status: string;
      primary_alias: string | null;
      accent_color: string | null;
      display_label: string | null;
      updated_at: string;
    }>();

  if (!row) {
    throw notFound("BYOC domain not found.");
  }

  const now = nowIso();
  const sets: string[] = [];
  const binds: unknown[] = [];
  const push = (col: string, val: unknown) => {
    sets.push(`${col} = ?${binds.length + 1}`);
    binds.push(val);
  };
  if (patch.accentColor !== undefined) push("accent_color", patch.accentColor);
  if (patch.displayLabel !== undefined) push("display_label", patch.displayLabel);

  if (sets.length > 0) {
    push("updated_at", now);
    binds.push(row.id, workspaceId);
    await db
      .prepare(
        `UPDATE byoc_domains
            SET ${sets.join(", ")}
          WHERE id = ?${binds.length - 1} AND workspace_id = ?${binds.length}`,
      )
      .bind(...binds)
      .run();
  }

  if (patch.setPrimary) {
    const nextPrimaryAlias = row.primary_alias || `hello@${row.name}`;
    await db
      .prepare(
        `UPDATE byoc_connections
            SET zone_id = ?2,
                primary_domain = ?3,
                primary_alias = ?4,
                custom_domain = COALESCE(?5, custom_domain),
                sending_domain = COALESCE(?6, sending_domain),
                sending_status = CASE WHEN ?7 IS NOT NULL AND ?7 <> 'UNKNOWN' THEN ?7 ELSE sending_status END,
                updated_at = ?8
          WHERE workspace_id = ?1`,
      )
      .bind(
        workspaceId,
        row.cf_zone_id,
        row.name,
        nextPrimaryAlias,
        row.custom_domain ?? null,
        row.sending_domain ?? null,
        row.sending_status ?? null,
        now,
      )
      .run();
  }

  const updated = await db
    .prepare(
      `SELECT id, cf_zone_id, name, zone_status, worker_name, custom_domain, workers_dev_url,
              mail_status, sending_domain, sending_status, event_subscription_id,
              tls_status, primary_alias, accent_color, display_label, updated_at
         FROM byoc_domains
        WHERE id = ?1 AND workspace_id = ?2
        LIMIT 1`,
    )
    .bind(row.id, workspaceId)
    .first<typeof row>();

  const out = updated ?? row;
  return {
    id: out.id,
    cfZoneId: out.cf_zone_id,
    name: out.name,
    zoneStatus: out.zone_status,
    workerName: out.worker_name,
    customDomain: out.custom_domain ?? null,
    workersDevUrl: out.workers_dev_url ?? null,
    mailStatus: out.mail_status,
    sendingDomain: out.sending_domain ?? null,
    sendingStatus: out.sending_status,
    eventSubscriptionId: out.event_subscription_id ?? null,
    tlsStatus: out.tls_status,
    primaryAlias: out.primary_alias ?? null,
    accentColor: out.accent_color ?? null,
    displayLabel: out.display_label ?? null,
    updatedAt: out.updated_at,
  };
}

export async function deleteByocDomain(
  db: D1Database,
  workspaceId: string,
  idOrZoneId: string,
): Promise<{ removed: true; id: string; name: string }> {
  const lookup = idOrZoneId.trim();
  const row = await db
    .prepare(
      `SELECT id, cf_zone_id, name
         FROM byoc_domains
        WHERE workspace_id = ?1
          AND (id = ?2 OR cf_zone_id = ?2 OR LOWER(name) = LOWER(?2))
        LIMIT 1`,
    )
    .bind(workspaceId, lookup)
    .first<{ id: string; cf_zone_id: string; name: string }>();

  if (!row) {
    throw notFound("BYOC domain not found.");
  }

  await db
    .prepare(`DELETE FROM byoc_domains WHERE id = ?1 AND workspace_id = ?2`)
    .bind(row.id, workspaceId)
    .run();

  // If the deleted domain was the connection's primary, promote the next remaining domain (or clear primary fields).
  const conn = await db
    .prepare(`SELECT primary_domain, zone_id FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`)
    .bind(workspaceId)
    .first<{ primary_domain: string | null; zone_id: string | null }>();

  if (
    conn &&
    (conn.zone_id === row.cf_zone_id ||
      (conn.primary_domain ?? "").toLowerCase() === row.name.toLowerCase())
  ) {
    const replacement = await db
      .prepare(
        `SELECT cf_zone_id, name, primary_alias, custom_domain, sending_domain, sending_status
           FROM byoc_domains
          WHERE workspace_id = ?1
          ORDER BY updated_at DESC
          LIMIT 1`,
      )
      .bind(workspaceId)
      .first<{
        cf_zone_id: string;
        name: string;
        primary_alias: string | null;
        custom_domain: string | null;
        sending_domain: string | null;
        sending_status: string | null;
      }>();

    const now = nowIso();
    if (replacement) {
      await db
        .prepare(
          `UPDATE byoc_connections
              SET zone_id = ?2,
                  primary_domain = ?3,
                  primary_alias = ?4,
                  custom_domain = COALESCE(?5, custom_domain),
                  sending_domain = ?6,
                  sending_status = ?7,
                  updated_at = ?8
            WHERE workspace_id = ?1`,
        )
        .bind(
          workspaceId,
          replacement.cf_zone_id,
          replacement.name,
          replacement.primary_alias ?? `hello@${replacement.name}`,
          replacement.custom_domain ?? null,
          replacement.sending_domain ?? null,
          replacement.sending_status ?? null,
          now,
        )
        .run();
    } else {
      await db
        .prepare(
          `UPDATE byoc_connections
              SET zone_id = NULL,
                  primary_domain = NULL,
                  primary_alias = NULL,
                  custom_domain = NULL,
                  sending_domain = NULL,
                  sending_status = NULL,
                  updated_at = ?2
            WHERE workspace_id = ?1`,
        )
        .bind(workspaceId, now)
        .run();
    }
  }

  return { removed: true, id: row.id, name: row.name };
}

export async function listByocProvisioningEvents(
  db: D1Database,
  workspaceId: string,
  limit = 30,
): Promise<ByocProvisioningEventView[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
  const { results } = await db
    .prepare(
      `SELECT id, deployment_id, cf_zone_id, domain_name, event_type, detail_json, created_at
         FROM byoc_provisioning_events
        WHERE workspace_id = ?1
        ORDER BY created_at DESC
        LIMIT ?2`,
    )
    .bind(workspaceId, safeLimit)
    .all<{
      id: string;
      deployment_id: string | null;
      cf_zone_id: string | null;
      domain_name: string | null;
      event_type: string;
      detail_json: string;
      created_at: string;
    }>();

  return (results ?? []).map((r) => {
    const parsed = parseJsonSafe<unknown>(r.detail_json, {});
    return {
      id: r.id,
      deploymentId: r.deployment_id ?? null,
      cfZoneId: r.cf_zone_id ?? null,
      domainName: r.domain_name ?? null,
      eventType: r.event_type,
      detail: isPlainRecord(parsed) ? parsed : {},
      createdAt: r.created_at,
    };
  });
}

async function recordByocEvent(
  db: D1Database,
  params: {
    workspaceId: string;
    deploymentId?: string | null;
    cfZoneId?: string | null;
    domainName?: string | null;
    eventType: string;
    detail: Record<string, unknown>;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO byoc_provisioning_events
         (id, workspace_id, deployment_id, cf_zone_id, domain_name, event_type, detail_json, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(
      newId(),
      params.workspaceId,
      params.deploymentId ?? null,
      params.cfZoneId ?? null,
      params.domainName ?? null,
      params.eventType,
      JSON.stringify(params.detail),
      nowIso(),
    )
    .run();
}

async function upsertByocDomain(
  db: D1Database,
  params: {
    workspaceId: string;
    cfZoneId: string;
    name: string;
    zoneStatus?: string | null;
    workerName?: string | null;
    customDomain?: string | null;
    workersDevUrl?: string | null;
    mailStatus?: string | null;
    sendingDomain?: string | null;
    sendingStatus?: string | null;
    tlsStatus?: string | null;
    primaryAlias?: string | null;
  },
): Promise<void> {
  const conn = await db
    .prepare(`SELECT id FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`)
    .bind(params.workspaceId)
    .first<{ id: string | null }>();
  if (!conn) return;

  let connectionId = conn.id;
  if (!connectionId) {
    connectionId = newId();
    await db
      .prepare(`UPDATE byoc_connections SET id = ?2 WHERE workspace_id = ?1`)
      .bind(params.workspaceId, connectionId)
      .run();
  }

  const now = nowIso();
  const cleanName = params.name.trim().toLowerCase();
  await db
    .prepare(
      `INSERT INTO byoc_domains (
         id, workspace_id, byoc_connection_id, cf_zone_id, name, zone_status,
         worker_name, custom_domain, workers_dev_url, mail_status,
         sending_domain, sending_status, tls_status, primary_alias, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
       ON CONFLICT(workspace_id, name) DO UPDATE SET
         byoc_connection_id = excluded.byoc_connection_id,
         cf_zone_id = excluded.cf_zone_id,
         zone_status = COALESCE(?16, byoc_domains.zone_status),
         worker_name = COALESCE(?17, byoc_domains.worker_name),
         custom_domain = COALESCE(?8, byoc_domains.custom_domain),
         workers_dev_url = COALESCE(?9, byoc_domains.workers_dev_url),
         mail_status = COALESCE(?18, byoc_domains.mail_status),
         sending_domain = COALESCE(?11, byoc_domains.sending_domain),
         sending_status = COALESCE(?19, byoc_domains.sending_status),
         tls_status = COALESCE(?20, byoc_domains.tls_status),
         primary_alias = COALESCE(?14, byoc_domains.primary_alias),
         updated_at = excluded.updated_at`,
    )
    .bind(
      newId(),
      params.workspaceId,
      connectionId,
      params.cfZoneId,
      cleanName,
      params.zoneStatus ?? "active",
      params.workerName ?? "mail-vault",
      params.customDomain ?? null,
      params.workersDevUrl ?? null,
      params.mailStatus ?? "PENDING",
      params.sendingDomain ?? null,
      params.sendingStatus ?? "UNKNOWN",
      params.tlsStatus ?? "PENDING",
      params.primaryAlias ?? null,
      now,
      params.zoneStatus ?? null,
      params.workerName ?? null,
      params.mailStatus ?? null,
      params.sendingStatus ?? null,
      params.tlsStatus ?? null,
    )
    .run();
  await releaseWorkspaceDomainReservation(db, params.workspaceId, params.cfZoneId);
}

export async function getByocConnectionSummary(
  db: D1Database,
  workspaceId: string,
): Promise<ByocConnectionSummary> {
  const row = await db
    .prepare(
      `SELECT cf_account_id, cf_account_name, auth_type, storage_mode, encrypted_token, token_hint,
              capabilities_json, zones_json, status, last_verified_at,
              d1_database_id, worker_name, custom_domain, workers_dev_url, zone_id,
              primary_domain, primary_alias, sending_domain, sending_status,
              recipient_mode, sending_quota_daily, r2_ready
         FROM byoc_connections WHERE workspace_id = ?1`,
    )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      cf_account_name: string | null;
      auth_type: string | null;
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
      workers_dev_url: string | null;
      zone_id: string | null;
      primary_domain: string | null;
      primary_alias: string | null;
      sending_domain: string | null;
      sending_status: string | null;
      recipient_mode: string | null;
      sending_quota_daily: number | null;
      r2_ready: number | null;
    }>();

  if (!row) {
    return {
      connected: false,
      cfAccountId: null,
      cfAccountName: null,
      authType: null,
      storageMode: null,
      hasStoredToken: false,
      tokenHint: null,
      status: null,
      capabilities: [],
      zones: [],
      domains: [],
      lastVerifiedAt: null,
      d1DatabaseId: null,
      workerName: null,
      customDomain: null,
      workersDevUrl: null,
      zoneId: null,
      primaryDomain: null,
      primaryAlias: null,
      sendingDomain: null,
      sendingStatus: null,
      recipientMode: null,
      sendingQuotaDaily: null,
      r2Ready: false,
    };
  }

  const parsedCaps = parseJsonSafe<unknown>(row.capabilities_json, []);
  const capabilities = Array.isArray(parsedCaps) ? (parsedCaps as ByocCapabilityCheck[]) : [];
  const missingRequired = capabilities.filter((c) => c.required && !c.ok).map((c) => c.capability);
  const effectiveStatus =
    row.status === "NEEDS_REAUTH" && missingRequired.length > 0 ? "NEEDS_PERMISSIONS" : row.status;
  const parsedZones = parseJsonSafe<unknown>(row.zones_json, []);
  const zones = Array.isArray(parsedZones) ? (parsedZones as ByocDiscoveredZoneSummary[]) : [];
  const domains = await listByocDomains(db, workspaceId).catch(() => []);

  return {
    connected: true,
    saved: true,
    ...(missingRequired.length > 0 ? { missingRequired } : {}),
    cfAccountId: row.cf_account_id,
    cfAccountName: row.cf_account_name,
    authType: row.auth_type === "oauth" ? "oauth" : "api_token",
    storageMode: row.storage_mode,
    hasStoredToken: Boolean(row.encrypted_token),
    tokenHint: row.token_hint,
    status: effectiveStatus,
    capabilities,
    zones,
    domains,
    lastVerifiedAt: row.last_verified_at,
    d1DatabaseId: row.d1_database_id ?? null,
    workerName: row.worker_name ?? null,
    customDomain: row.custom_domain ?? null,
    workersDevUrl: row.workers_dev_url ?? null,
    zoneId: row.zone_id ?? null,
    primaryDomain: row.primary_domain ?? null,
    primaryAlias: row.primary_alias ?? null,
    sendingDomain: row.sending_domain ?? null,
    sendingStatus: row.sending_status ?? null,
    recipientMode: row.recipient_mode ?? null,
    sendingQuotaDaily: row.sending_quota_daily ?? null,
    r2Ready: Boolean(row.r2_ready),
  };
}

export async function disconnectByoc(db: D1Database, workspaceId: string): Promise<boolean> {
  const [, , connRes] = await db.batch([
    db.prepare(`DELETE FROM domain_reservations WHERE workspace_id = ?1`).bind(workspaceId),
    db.prepare(`DELETE FROM byoc_domains WHERE workspace_id = ?1`).bind(workspaceId),
    db.prepare(`DELETE FROM fleet_nodes WHERE workspace_id = ?1`).bind(workspaceId),
    db.prepare(`DELETE FROM byoc_connections WHERE workspace_id = ?1`).bind(workspaceId),
  ]);
  return Number(connRes?.meta?.changes ?? 0) > 0;
}

async function resolveByocCredentials(
  env: Env,
  workspaceId: string,
  opts: { apiToken?: string; accountId?: string; isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch,
): Promise<{
  token: string;
  accountId: string;
  storedAccountId: string | null;
  storedStorageMode: ByocStorageMode | null;
  hasConnectionRow: boolean;
}> {
  const stored = await env.DB.prepare(
    `SELECT cf_account_id, storage_mode FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{ cf_account_id: string | null; storage_mode: ByocStorageMode | null }>();

  let token = opts.apiToken?.trim() ?? "";
  if (!token) {
    token = (await getValidByocToken(env, workspaceId, fetchImpl)) ?? "";
  }
  if (!token) {
    throw badRequest(
      "No Cloudflare API token available. Connect your Cloudflare account or supply apiToken for ephemeral provisioning.",
    );
  }

  const requestedAccountId = opts.accountId?.trim() || "";
  if (requestedAccountId && !CF_HEX_ID_RE.test(requestedAccountId)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }

  let accountId = requestedAccountId || stored?.cf_account_id || "";
  if (!accountId) {
    const inspected = await inspectCustomerCloudflare(token, undefined, fetchImpl);
    accountId = inspected.accountId;
  } else if (
    requestedAccountId &&
    (!stored?.cf_account_id || requestedAccountId.toLowerCase() !== stored.cf_account_id.toLowerCase())
  ) {
    const verifyAcc = await cfRaw<{ id?: string }>(
      token,
      "GET",
      `/accounts/${encodeURIComponent(requestedAccountId)}`,
      undefined,
      fetchImpl,
    );
    if (!verifyAcc.ok || !verifyAcc.result?.id) {
      throw forbidden("The supplied Cloudflare Account ID is not accessible by this API token.");
    }
    accountId = verifyAcc.result.id;
  }

  if (!CF_HEX_ID_RE.test(accountId)) {
    throw badRequest("Cloudflare Account ID must be a 32-character hexadecimal string.");
  }
  if (isSameHostAccount(env, accountId) && !opts.isDataPlaneOwner) {
    throw forbidden("You cannot bind or access the platform host Cloudflare account from a BYOC workspace.");
  }

  return {
    token,
    accountId,
    storedAccountId: stored?.cf_account_id ?? null,
    storedStorageMode: stored?.storage_mode ?? null,
    hasConnectionRow: Boolean(stored),
  };
}

function parseSendingLimits(result: unknown): {
  recipientMode: "verified_only" | "arbitrary" | "unknown";
  sendingQuotaDaily: number | null;
} {
  if (!isPlainRecord(result)) {
    return { recipientMode: "unknown", sendingQuotaDaily: null };
  }
  const rawMode = String(result.recipient_mode ?? result.recipients_mode ?? "").trim().toLowerCase();
  const recipientMode: "verified_only" | "arbitrary" | "unknown" =
    rawMode === "verified_only" || rawMode === "verified"
      ? "verified_only"
      : rawMode === "arbitrary" || rawMode === "any" || rawMode === "unrestricted"
        ? "arbitrary"
        : "unknown";
  const nestedQuota = isPlainRecord(result.quota) ? result.quota : null;
  const rawQuota =
    result.daily_limit ??
    result.daily_quota ??
    result.max_daily_sends ??
    result.quota_daily ??
    nestedQuota?.daily;
  const sendingQuotaDaily =
    typeof rawQuota === "number" && Number.isFinite(rawQuota) ? Math.floor(rawQuota) : null;
  return { recipientMode, sendingQuotaDaily };
}

function extractSendingDmarcIssues(
  errors: Array<{ code?: string; existing?: unknown; multiple?: unknown[] }> | undefined,
): string[] {
  if (!Array.isArray(errors)) return [];
  const out: string[] = [];
  for (const err of errors) {
    const code = err?.code ?? "";
    if (
      DMARC_CONFLICT_CODES.has(code) ||
      (code.startsWith("dmarc.") && (Boolean(err.existing) || (err.multiple?.length ?? 0) > 0))
    ) {
      out.push(code);
    }
  }
  return out;
}

async function fetchCustomDomainConflicts(
  client: CloudflareClient,
  zoneId: string,
  customHostname: string,
): Promise<Array<{ id: string; type: string; name: string; content: string }>> {
  const target = normalizeHost(customHostname);
  const [aRecs, aaaaRecs, cnameRecs] = await Promise.all([
    client.listDnsRecords(zoneId, "A", target),
    client.listDnsRecords(zoneId, "AAAA", target),
    client.listDnsRecords(zoneId, "CNAME", target),
  ]);
  const seen = new Set<string>();
  const conflicts: Array<{ id: string; type: string; name: string; content: string }> = [];
  for (const rec of [...aRecs, ...aaaaRecs, ...cnameRecs]) {
    const type = (rec.type ?? "").toUpperCase();
    if (type !== "A" && type !== "AAAA" && type !== "CNAME") continue;
    if (normalizeHost(rec.name) !== target) continue;
    const key = rec.id || `${type}:${target}:${rec.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    conflicts.push({ id: rec.id, type, name: rec.name, content: rec.content });
  }
  return conflicts;
}

export async function preflightCustomerZone(
  env: Env,
  workspaceId: string,
  input: ByocPreflightInput & { isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocPreflightResult> {
  if (!CF_HEX_ID_RE.test(input.zoneId)) {
    throw badRequest("Cloudflare Zone ID must be a 32-character hexadecimal string.");
  }
  const { token, accountId, hasConnectionRow } = await resolveByocCredentials(
    env,
    workspaceId,
    input,
    fetchImpl,
  );
  const client = createCloudflareClient({ token, accountId, fetch: fetchImpl, maxRetries: 1 });
  const encZoneId = encodeURIComponent(input.zoneId);
  const encAccountId = encodeURIComponent(accountId);

  const zoneRes = await cfRaw<CfZone>(token, "GET", `/zones/${encZoneId}`, undefined, fetchImpl);
  let zone: CfZone | null = zoneRes.ok && zoneRes.result?.id ? zoneRes.result : null;
  if (!zone) {
    const allZones = await client.listAllZones().catch(() => [] as CfZone[]);
    zone = allZones.find((z) => z.id === input.zoneId) ?? null;
  }
  if (!zone) {
    throw notFound("Selected Cloudflare zone was not found on this account.");
  }
  if (zone.account?.id) {
    if (isSameHostAccount(env, zone.account.id) && !input.isDataPlaneOwner) {
      throw forbidden("You cannot inspect a zone belonging to the platform host account.");
    }
    if (zone.account.id.toLowerCase() !== accountId.toLowerCase()) {
      throw forbidden("Selected Cloudflare zone does not belong to the active account.");
    }
  }

  const domain = normalizeHost(zone.name);
  const zoneStatus = zone.status || "unknown";
  const zoneType = zone.type || "unknown";
  const eligible = zoneStatus === "active" && zoneType === "full";
  const eligibilityReason = eligible
    ? null
    : zoneStatus !== "active"
      ? `Zone status is '${zoneStatus}' (must be 'active').`
      : `Zone type is '${zoneType}' (must be 'full' DNS setup).`;

  const customHostname = normalizeHost(input.customHostname || `mail.${domain}`);
  const workerName = input.workerName?.trim() || "mail-vault";

  const [
    mxRecords,
    txtRecords,
    dmarcRecords,
    customDomainConflicts,
    routingStatus,
    catchAll,
    sendingPreview,
    limitsRes,
  ] = await Promise.all([
    client.listDnsRecords(zone.id, "MX", domain),
    client.listDnsRecords(zone.id, "TXT", domain),
    client.listDnsRecords(zone.id, "TXT", `_dmarc.${domain}`),
    fetchCustomDomainConflicts(client, zone.id, customHostname),
    client.getEmailRoutingStatus(zone.id).catch(() => null),
    client.getCatchAll(zone.id),
    client.previewSending(zone.id, `send.${domain}`).catch(() => null),
    cfRaw<unknown>(token, "GET", `/accounts/${encAccountId}/email/sending/limits`, undefined, fetchImpl),
  ]);

  const apexMx = mxRecords.filter(
    (r) => (!r.type || r.type.toUpperCase() === "MX") && isApexDnsRecord(r.name, domain),
  );
  const cloudflareMxCount = apexMx.filter((r) => isCloudflareRoutingMx(r.content)).length;
  const foreignMx = apexMx
    .filter((r) => (r.content ?? "").trim().length > 0 && !isCloudflareRoutingMx(r.content))
    .map((r) => ({ id: r.id, name: r.name, content: r.content, priority: r.priority ?? null }));

  const spfRecords = txtRecords
    .filter(
      (r) =>
        (!r.type || r.type.toUpperCase() === "TXT") &&
        isApexDnsRecord(r.name, domain) &&
        /^"?v=spf1(?:\s|"$|$)/i.test((r.content ?? "").trim()),
    )
    .map((r) => r.content);

  const dmarcHost = `_dmarc.${domain}`;
  const hasDmarc = dmarcRecords.some(
    (r) =>
      (!r.type || r.type.toUpperCase() === "TXT") &&
      normalizeHost(r.name) === dmarcHost &&
      /^"?v=DMARC1\b/i.test((r.content ?? "").trim()),
  );

  const routingEnabled = routingStatus
    ? routingStatus.enabled === true || /ready/i.test(routingStatus.status ?? "")
    : cloudflareMxCount > 0;
  const ca = catchAll?.actions?.[0];
  const catchAllOurs = Boolean(catchAll?.enabled && ca && ca.type === "worker" && ca.value?.[0] === workerName);
  const foreignCatchAll = Boolean(
    catchAll && catchAll.enabled !== false && ca && !catchAllOurs && ca.type !== "drop",
  );
  const catchAllSummary = ca
    ? `${ca.type}${ca.value?.length ? ` -> ${ca.value.join(", ")}` : ""}`
    : null;

  let classification: string;
  if (!eligible) {
    classification =
      zoneStatus !== "active"
        ? PreflightClassification.ZoneInactive
        : PreflightClassification.UnsupportedZone;
  } else if (foreignMx.length > 0) {
    classification = PreflightClassification.MxConflict;
  } else if (foreignCatchAll) {
    classification = PreflightClassification.CatchAllConflict;
  } else if (routingEnabled && catchAllOurs) {
    classification = PreflightClassification.AlreadyConfigured;
  } else {
    classification = PreflightClassification.ReadyToProvision;
  }

  const { recipientMode, sendingQuotaDaily } = limitsRes.ok
    ? parseSendingLimits(limitsRes.result)
    : { recipientMode: "unknown" as const, sendingQuotaDaily: null };
  const sendingDmarcIssues = extractSendingDmarcIssues(sendingPreview?.errors);

  if (hasConnectionRow && (recipientMode !== "unknown" || sendingQuotaDaily !== null)) {
    await env.DB.prepare(
      `UPDATE byoc_connections
          SET recipient_mode = COALESCE(?2, recipient_mode),
              sending_quota_daily = COALESCE(?3, sending_quota_daily),
              updated_at = ?4
        WHERE workspace_id = ?1`,
    )
      .bind(
        workspaceId,
        recipientMode === "unknown" ? null : recipientMode,
        sendingQuotaDaily,
        nowIso(),
      )
      .run()
      .catch(() => null);
  }

  return {
    zoneId: zone.id,
    domain,
    zoneStatus,
    zoneType,
    eligible,
    eligibilityReason,
    classification,
    routingEnabled,
    catchAllOurs,
    foreignCatchAll,
    catchAllSummary,
    foreignMx,
    cloudflareMxCount,
    spfRecords,
    hasDmarc,
    customHostname,
    customDomainConflicts,
    recipientMode,
    sendingQuotaDaily,
    sendingDmarcIssues,
  };
}

export async function createCustomerZone(
  env: Env,
  workspaceId: string,
  input: ByocCreateZoneInput & { isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocCreateZoneResult> {
  const { token, accountId, hasConnectionRow } = await resolveByocCredentials(
    env,
    workspaceId,
    input,
    fetchImpl,
  );
  const cleanName = input.name.trim().toLowerCase();
  const res = await cfRaw<{ id?: string; name?: string; status?: string; type?: string; name_servers?: string[] }>(
    token,
    "POST",
    "/zones",
    { name: cleanName, account: { id: accountId }, type: "full" },
    fetchImpl,
  );
  if (!res.ok || !res.result?.id) {
    throw badRequest(res.error ?? "Cloudflare refused to create this zone.");
  }

  const created: ByocCreateZoneResult = {
    id: res.result.id,
    name: res.result.name?.toLowerCase() ?? cleanName,
    status: res.result.status ?? "pending",
    nameServers: Array.isArray(res.result.name_servers)
      ? res.result.name_servers.filter((ns): ns is string => typeof ns === "string")
      : [],
  };

  if (hasConnectionRow) {
    const client = createCloudflareClient({ token, accountId, fetch: fetchImpl, maxRetries: 1 });
    const latest = await client.listAllZones().catch(() => null);
    let summaries: ByocDiscoveredZoneSummary[];
    if (latest) {
      summaries = toZoneSummaries(latest);
    } else {
      const existingRow = await env.DB.prepare(
        `SELECT zones_json FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
      )
        .bind(workspaceId)
        .first<{ zones_json: string | null }>();
      const parsed = parseJsonSafe<unknown>(existingRow?.zones_json, []);
      summaries = Array.isArray(parsed) ? (parsed as ByocDiscoveredZoneSummary[]) : [];
    }
    if (!summaries.some((z) => z.id === created.id)) {
      summaries.push({
        id: created.id,
        name: created.name,
        status: created.status,
        type: res.result.type ?? "full",
        accountId,
      });
    }
    await env.DB.prepare(
      `UPDATE byoc_connections SET zones_json = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
    )
      .bind(workspaceId, JSON.stringify(summaries), nowIso())
      .run()
      .catch(() => null);
  }

  await recordByocEvent(env.DB, {
    workspaceId,
    cfZoneId: created.id,
    domainName: created.name,
    eventType: "zone_created",
    detail: { status: created.status, nameServers: created.nameServers },
  }).catch(() => null);

  return created;
}

export async function checkCustomerZoneActivation(
  env: Env,
  workspaceId: string,
  zoneId: string,
  opts: { apiToken?: string; isDataPlaneOwner?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; status: string; checked: boolean; message: string }> {
  if (!CF_HEX_ID_RE.test(zoneId)) {
    throw badRequest("Cloudflare Zone ID must be a 32-character hexadecimal string.");
  }
  const { token, hasConnectionRow } = await resolveByocCredentials(env, workspaceId, opts, fetchImpl);
  const encZoneId = encodeURIComponent(zoneId);
  const [checkRes, zoneRes] = await Promise.all([
    cfRaw<unknown>(token, "PUT", `/zones/${encZoneId}/activation_check`, {}, fetchImpl),
    cfRaw<{ id?: string; status?: string; name?: string }>(
      token,
      "GET",
      `/zones/${encZoneId}`,
      undefined,
      fetchImpl,
    ),
  ]);

  const status = zoneRes.ok && zoneRes.result?.status ? zoneRes.result.status : "pending";
  const checked = Boolean(checkRes.ok);

  if (hasConnectionRow && zoneRes.ok && zoneRes.result?.status) {
    const row = await env.DB.prepare(
      `SELECT zones_json FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
    )
      .bind(workspaceId)
      .first<{ zones_json: string | null }>();
    const parsed = parseJsonSafe<unknown>(row?.zones_json, []);
    if (Array.isArray(parsed)) {
      const updated = (parsed as ByocDiscoveredZoneSummary[]).map((z) =>
        z.id === zoneId ? { ...z, status } : z,
      );
      await env.DB.prepare(
        `UPDATE byoc_connections SET zones_json = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
      )
        .bind(workspaceId, JSON.stringify(updated), nowIso())
        .run()
        .catch(() => null);
    }
    await env.DB.prepare(
      `UPDATE byoc_domains SET zone_status = ?3, updated_at = ?4 WHERE workspace_id = ?1 AND cf_zone_id = ?2`,
    )
      .bind(workspaceId, zoneId, status, nowIso())
      .run()
      .catch(() => null);
  }

  const message =
    status === "active"
      ? "Zone is active on Cloudflare."
      : checked
        ? "Activation check queued with Cloudflare."
        : (checkRes.error ?? "Activation check could not be triggered right now.");

  return { id: zoneId, status, checked, message };
}

export async function createVerifiedRoutingAddress(
  env: Env,
  workspaceId: string,
  input: ByocRoutingAddressInput & { isDataPlaneOwner?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<{ email: string; verified: boolean; created: boolean }> {
  const { token, accountId } = await resolveByocCredentials(env, workspaceId, input, fetchImpl);
  const email = input.email.trim().toLowerCase();
  const res = await cfRaw<{ email?: string; verified?: string | boolean | null }>(
    token,
    "POST",
    `/accounts/${encodeURIComponent(accountId)}/email/routing/addresses`,
    { email },
    fetchImpl,
  );
  if (!res.ok) {
    if (res.error?.toLowerCase().includes("already")) {
      return { email, verified: false, created: false };
    }
    throw badRequest(res.error ?? "Could not create verified routing address.");
  }
  return {
    email: res.result?.email?.toLowerCase() ?? email,
    verified: Boolean(res.result?.verified),
    created: true,
  };
}

// --- Shared Provisioning Primitives ---

async function ensureCustomerD1(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: "created" | "existing" | "failed"; d1DatabaseId: string | null; detail: string }> {
  const encAccountId = encodeURIComponent(accountId);
  const d1List = await cfRaw<Array<{ uuid?: string; id?: string; name?: string }>>(
    token,
    "GET",
    `/accounts/${encAccountId}/d1/database?name=${encodeURIComponent(D1_DB_NAME)}&per_page=50`,
    undefined,
    fetchImpl,
  );
  if (!d1List.ok) {
    return {
      ok: false,
      status: "failed",
      d1DatabaseId: null,
      detail: d1List.error ?? "cannot list D1 databases",
    };
  }
  const existingD1 = (Array.isArray(d1List.result) ? d1List.result : []).find(
    (d) => d.name === D1_DB_NAME,
  );
  if (existingD1) {
    const dbId = existingD1.uuid ?? existingD1.id ?? D1_DB_NAME;
    return { ok: true, status: "existing", d1DatabaseId: dbId, detail: dbId };
  }
  const createdD1 = await cfRaw<{ uuid?: string; id?: string; name?: string }>(
    token,
    "POST",
    `/accounts/${encAccountId}/d1/database`,
    { name: D1_DB_NAME },
    fetchImpl,
  );
  if (createdD1.ok && createdD1.result) {
    const dbId = createdD1.result.uuid ?? createdD1.result.id ?? D1_DB_NAME;
    return { ok: true, status: "created", d1DatabaseId: dbId, detail: dbId };
  }
  return {
    ok: false,
    status: "failed",
    d1DatabaseId: null,
    detail: createdD1.error ?? "failed to create D1 database",
  };
}

async function ensureCustomerR2(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
): Promise<{ status: "created" | "existing" | "skipped"; r2Ready: boolean; detail: string }> {
  const encAccountId = encodeURIComponent(accountId);
  const r2List = await cfRaw<{ buckets?: Array<{ name?: string }> } | Array<{ name?: string }>>(
    token,
    "GET",
    `/accounts/${encAccountId}/r2/buckets`,
    undefined,
    fetchImpl,
  );
  if (!r2List.ok) {
    return {
      status: "skipped",
      r2Ready: false,
      detail: `${r2List.error ?? "R2 not active on account"} (messages will be stored directly in D1)`,
    };
  }
  const rawBuckets = Array.isArray(r2List.result)
    ? r2List.result
    : (r2List.result?.buckets ?? []);
  const exists = rawBuckets.some((b) => b.name === R2_STORAGE_BUCKET);
  if (exists) {
    return { status: "existing", r2Ready: true, detail: R2_STORAGE_BUCKET };
  }
  const created = await cfRaw<unknown>(
    token,
    "POST",
    `/accounts/${encAccountId}/r2/buckets`,
    { name: R2_STORAGE_BUCKET },
    fetchImpl,
  );
  if (created.ok) {
    return { status: "created", r2Ready: true, detail: `Created: ${R2_STORAGE_BUCKET}` };
  }
  return {
    status: "skipped",
    r2Ready: false,
    detail: `Optional (R2 not enabled: ${created.error ?? "error"})`,
  };
}

const BYOC_MESSAGES_MIGRATION_COLS: Array<{ name: string; ddl: string }> = [
  { name: "dedupe_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN dedupe_key TEXT;" },
  { name: "sender_name", ddl: "ALTER TABLE byoc_messages ADD COLUMN sender_name TEXT;" },
  { name: "mailbox_domain", ddl: "ALTER TABLE byoc_messages ADD COLUMN mailbox_domain TEXT;" },
  { name: "mailbox_address", ddl: "ALTER TABLE byoc_messages ADD COLUMN mailbox_address TEXT;" },
  { name: "text_body", ddl: "ALTER TABLE byoc_messages ADD COLUMN text_body TEXT;" },
  { name: "html_body", ddl: "ALTER TABLE byoc_messages ADD COLUMN html_body TEXT;" },
  { name: "otp_code", ddl: "ALTER TABLE byoc_messages ADD COLUMN otp_code TEXT;" },
  { name: "raw_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN raw_key TEXT NOT NULL DEFAULT '';" },
  { name: "direction", ddl: "ALTER TABLE byoc_messages ADD COLUMN direction TEXT NOT NULL DEFAULT 'IN';" },
  { name: "thread_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN thread_key TEXT;" },
  { name: "auth_verdict", ddl: "ALTER TABLE byoc_messages ADD COLUMN auth_verdict TEXT;" },
  { name: "auth_results_json", ddl: "ALTER TABLE byoc_messages ADD COLUMN auth_results_json TEXT;" },
  { name: "ai_decision_json", ddl: "ALTER TABLE byoc_messages ADD COLUMN ai_decision_json TEXT;" },
  { name: "in_reply_to", ddl: "ALTER TABLE byoc_messages ADD COLUMN in_reply_to TEXT;" },
  { name: "message_id_header", ddl: "ALTER TABLE byoc_messages ADD COLUMN message_id_header TEXT;" },
  { name: "is_read", ddl: "ALTER TABLE byoc_messages ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0;" },
  { name: "starred", ddl: "ALTER TABLE byoc_messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;" },
  { name: "archived", ddl: "ALTER TABLE byoc_messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;" },
  { name: "trashed", ddl: "ALTER TABLE byoc_messages ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0;" },
  { name: "is_spam", ddl: "ALTER TABLE byoc_messages ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0;" },
  { name: "has_attachments", ddl: "ALTER TABLE byoc_messages ADD COLUMN has_attachments INTEGER NOT NULL DEFAULT 0;" },
];

const BYOC_ALIASES_MIGRATION_COLS: Array<{ name: string; ddl: string }> = [
  { name: "label", ddl: "ALTER TABLE byoc_aliases ADD COLUMN label TEXT;" },
  { name: "from_name", ddl: "ALTER TABLE byoc_aliases ADD COLUMN from_name TEXT;" },
  { name: "signature_html", ddl: "ALTER TABLE byoc_aliases ADD COLUMN signature_html TEXT;" },
];

async function seedCustomerD1Alias(
  token: string,
  accountId: string,
  d1DatabaseId: string,
  primaryAlias: string,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  const result = await queryCustomerD1Raw<{status: string}>(
    token, accountId, d1DatabaseId,
    `INSERT INTO byoc_aliases(address, label, status, created_at)
     SELECT ?1, 'Primary', 'ACTIVE', ?2 WHERE EXISTS (SELECT 1 FROM byoc_aliases WHERE address=?1)
       OR (SELECT COUNT(*) FROM byoc_aliases) < ?3
     ON CONFLICT(address) DO UPDATE SET address=excluded.address RETURNING status`,
    [primaryAlias, nowIso(), limit], fetchImpl,
  );
  if (!result.ok) throw new AppError(502, "ALIAS_SETUP_FAILED", "Cannot verify the primary mailbox.");
  if (!result.rows.length) throw new AppError(402, "PLAN_LIMIT_EXCEEDED", "Alias limit reached.");
  if (result.rows[0]?.status !== "ACTIVE") throw badRequest("Primary mailbox is paused.");
}

async function bootstrapCustomerD1Schema(
  token: string,
  accountId: string,
  d1DatabaseId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; version: number; migrated: boolean; detail: string }> {
  const metaCreate = await queryCustomerD1Raw(
    token,
    accountId,
    d1DatabaseId,
    `CREATE TABLE IF NOT EXISTS byoc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
    [],
    fetchImpl,
  );
  if (!metaCreate.ok) {
    return {
      ok: false,
      version: 0,
      migrated: false,
      detail: metaCreate.error ?? "D1 query API did not complete schema bootstrap",
    };
  }

  const verRes = await queryCustomerD1Raw<{ value?: string }>(
    token,
    accountId,
    d1DatabaseId,
    `SELECT value FROM byoc_meta WHERE key = 'schema_version' LIMIT 1`,
    [],
    fetchImpl,
  );
  const currentVersion = Number.parseInt(String(verRes.rows[0]?.value ?? "0"), 10) || 0;

  if (currentVersion >= BYOC_SCHEMA_VERSION) {
    return {
      ok: true,
      version: currentVersion,
      migrated: false,
      detail: `Schema v${currentVersion} already up to date`,
    };
  }

  const existingTblRes = await queryCustomerD1Raw<{ name?: string }>(
    token,
    accountId,
    d1DatabaseId,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'byoc_messages' LIMIT 1`,
    [],
    fetchImpl,
  );
  const hadMessagesTable = existingTblRes.rows.some((r) => r.name === "byoc_messages");

  const tableSql = [
    `CREATE TABLE IF NOT EXISTS byoc_messages (
       id TEXT PRIMARY KEY,
       dedupe_key TEXT,
       sender TEXT NOT NULL,
       sender_name TEXT,
       recipient TEXT NOT NULL,
       mailbox_domain TEXT,
       mailbox_address TEXT,
       subject TEXT NOT NULL,
       preview TEXT NOT NULL,
       text_body TEXT,
       html_body TEXT,
       otp_code TEXT,
       raw_key TEXT NOT NULL DEFAULT '',
       direction TEXT NOT NULL DEFAULT 'IN',
       thread_key TEXT,
       auth_verdict TEXT,
       auth_results_json TEXT,
       ai_decision_json TEXT,
       in_reply_to TEXT,
       message_id_header TEXT,
       is_read INTEGER NOT NULL DEFAULT 0,
       starred INTEGER NOT NULL DEFAULT 0,
       archived INTEGER NOT NULL DEFAULT 0,
       trashed INTEGER NOT NULL DEFAULT 0,
       is_spam INTEGER NOT NULL DEFAULT 0,
       has_attachments INTEGER NOT NULL DEFAULT 0,
       received_at TEXT NOT NULL
     );`,
    `CREATE TABLE IF NOT EXISTS byoc_attachments (
       id TEXT PRIMARY KEY,
       message_id TEXT NOT NULL,
       filename TEXT NOT NULL,
       content_type TEXT NOT NULL,
       size_bytes INTEGER NOT NULL DEFAULT 0,
       content_id TEXT,
       is_inline INTEGER NOT NULL DEFAULT 0,
       r2_key TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL
     );`,
    `CREATE TABLE IF NOT EXISTS byoc_aliases (
       address TEXT PRIMARY KEY,
       label TEXT,
       from_name TEXT,
       signature_html TEXT,
       status TEXT NOT NULL DEFAULT 'ACTIVE',
       created_at TEXT NOT NULL
     );`,
    `CREATE TABLE IF NOT EXISTS byoc_assignments (
       message_id TEXT PRIMARY KEY,
       assignee_email TEXT,
       status TEXT NOT NULL DEFAULT 'OPEN',
       updated_by TEXT,
       updated_at TEXT NOT NULL
     );`,
    `CREATE TABLE IF NOT EXISTS byoc_internal_notes (
       id TEXT PRIMARY KEY,
       message_id TEXT NOT NULL,
       author_email TEXT NOT NULL,
       author_name TEXT,
       body TEXT NOT NULL,
       created_at TEXT NOT NULL
     );`,
  ].join("\n");

  const createRes = await queryCustomerD1Raw(token, accountId, d1DatabaseId, tableSql, [], fetchImpl);
  if (!createRes.ok) {
    return {
      ok: false,
      version: currentVersion,
      migrated: false,
      detail: createRes.error ?? "D1 query API did not create mailbox tables",
    };
  }

  let migrated = false;
  if (hadMessagesTable && currentVersion < BYOC_SCHEMA_VERSION) {
    const [msgColsRes, aliasColsRes] = await Promise.all([
      queryCustomerD1Raw<{ name?: string }>(token, accountId, d1DatabaseId, `PRAGMA table_info(byoc_messages);`, [], fetchImpl),
      queryCustomerD1Raw<{ name?: string }>(token, accountId, d1DatabaseId, `PRAGMA table_info(byoc_aliases);`, [], fetchImpl),
    ]);
    if (msgColsRes.rows.length > 0) {
      const existing = new Set(msgColsRes.rows.map((c) => (c.name ?? "").toLowerCase()));
      for (const col of BYOC_MESSAGES_MIGRATION_COLS) {
        if (!existing.has(col.name)) {
          await queryCustomerD1Raw(token, accountId, d1DatabaseId, col.ddl, [], fetchImpl);
          migrated = true;
        }
      }
    }
    if (aliasColsRes.rows.length > 0) {
      const existing = new Set(aliasColsRes.rows.map((c) => (c.name ?? "").toLowerCase()));
      for (const col of BYOC_ALIASES_MIGRATION_COLS) {
        if (!existing.has(col.name)) {
          await queryCustomerD1Raw(token, accountId, d1DatabaseId, col.ddl, [], fetchImpl);
          migrated = true;
        }
      }
    }
    const backfillSql = [
      `UPDATE byoc_messages
          SET mailbox_address = LOWER(TRIM(
            CASE
              WHEN INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '<') > 0
               AND INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '>') > INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '<')
              THEN SUBSTR(
                CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END,
                INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '<') + 1,
                INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '>') - INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, '<') - 1
              )
              ELSE CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END
            END
          ))
        WHERE mailbox_address IS NULL;`,
      `UPDATE byoc_messages
          SET mailbox_domain = LOWER(TRIM(SUBSTR(mailbox_address, INSTR(mailbox_address, '@') + 1)))
        WHERE mailbox_domain IS NULL
          AND mailbox_address IS NOT NULL
          AND INSTR(mailbox_address, '@') > 0;`,
    ].join("\n");
    await queryCustomerD1Raw(token, accountId, d1DatabaseId, backfillSql, [], fetchImpl);
  }

  const indexSql = [
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_received ON byoc_messages(received_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_thread ON byoc_messages(thread_key, received_at ASC);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_byoc_messages_dedupe ON byoc_messages(dedupe_key) WHERE dedupe_key IS NOT NULL;`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_domain_folder_rec ON byoc_messages(mailbox_domain, direction, archived, trashed, is_spam, received_at DESC, id DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_domain_unread ON byoc_messages(mailbox_domain, is_read) WHERE archived = 0 AND trashed = 0 AND is_spam = 0 AND direction = 'IN';`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_messages_addr_rec ON byoc_messages(mailbox_address, received_at DESC, id DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_attachments_msg ON byoc_attachments(message_id);`,
    `CREATE INDEX IF NOT EXISTS idx_byoc_notes_msg ON byoc_internal_notes(message_id, created_at ASC);`,
  ].join("\n");
  await queryCustomerD1Raw(token, accountId, d1DatabaseId, indexSql, [], fetchImpl);

  await queryCustomerD1Raw(
    token,
    accountId,
    d1DatabaseId,
    `INSERT OR REPLACE INTO byoc_meta (key, value) VALUES ('schema_version', ?)`,
    [String(BYOC_SCHEMA_VERSION)],
    fetchImpl,
  );


  return {
    ok: true,
    version: BYOC_SCHEMA_VERSION,
    migrated,
    detail: migrated
      ? `Migrated mailbox schema to v${BYOC_SCHEMA_VERSION}`
      : `Initialized v${BYOC_SCHEMA_VERSION} mailbox tables`,
  };
}

async function enableWorkersDevSubdomain(
  token: string,
  accountId: string,
  workerName: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const encAccountId = encodeURIComponent(accountId);
  const subRes = await cfRaw<{ subdomain?: string }>(
    token,
    "GET",
    `/accounts/${encAccountId}/workers/subdomain`,
    undefined,
    fetchImpl,
  );
  let subdomain = subRes.ok && typeof subRes.result?.subdomain === "string"
    ? subRes.result.subdomain.trim().toLowerCase()
    : "";

  if (!subdomain && (subRes.status === 404 || subRes.ok)) {
    const slug = `mv-${accountId.slice(0, 12).toLowerCase()}`;
    const putRes = await cfRaw<{ subdomain?: string }>(
      token,
      "PUT",
      `/accounts/${encAccountId}/workers/subdomain`,
      { subdomain: slug },
      fetchImpl,
    );
    if (putRes.ok) {
      subdomain = (typeof putRes.result?.subdomain === "string" ? putRes.result.subdomain : slug)
        .trim()
        .toLowerCase();
    }
  }

  if (!subdomain) return null;

  const enableRes = await cfRaw<unknown>(
    token,
    "POST",
    `/accounts/${encAccountId}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`,
    { enabled: true },
    fetchImpl,
  );
  if (!enableRes.ok) return null;
  return `https://${workerName}.${subdomain}.workers.dev`;
}

async function ensureSpfAndDmarc(
  env: Env,
  client: CloudflareClient,
  params: { workspaceId: string; deploymentId: string; zoneId: string; domainName: string },
): Promise<string[]> {
  const notes: string[] = [];
  const { workspaceId, deploymentId, zoneId, domainName } = params;
  const domain = normalizeHost(domainName);

  try {
    const txtRecords = await client.listDnsRecords(zoneId, "TXT", domain);
    const spf = txtRecords.filter(
      (r) =>
        (!r.type || r.type.toUpperCase() === "TXT") &&
        isApexDnsRecord(r.name, domain) &&
        /^"?v=spf1(?:\s|"$|$)/i.test((r.content ?? "").trim()),
    );
    if (spf.length >= 2) {
      const merged = mergeSpfRecords(spf.map((r) => r.content ?? ""));
      if (merged) {
        await recordByocEvent(env.DB, {
          workspaceId,
          deploymentId,
          cfZoneId: zoneId,
          domainName: domain,
          eventType: "spf_merge_backup",
          detail: {
            removing: spf.map((r) => ({ id: r.id, name: r.name, content: r.content })),
            creating: merged,
          },
        });
        await client.createDnsRecord(zoneId, { type: "TXT", name: domain, content: merged });
        for (const oldRec of spf) {
          if (oldRec.id) {
            await client.deleteDnsRecord(zoneId, oldRec.id);
          }
        }
        notes.push(`merged ${spf.length} SPF records`);
      }
    }
  } catch (err) {
    log.warn("byoc_spf_merge_skipped", {
      workspaceId,
      zoneId,
      error: err instanceof Error ? err.message : "spf_error",
    });
  }

  try {
    const dmarcHost = `_dmarc.${domain}`;
    const dmarcRecords = await client.listDnsRecords(zoneId, "TXT", dmarcHost);
    const hasDmarc = dmarcRecords.some(
      (r) =>
        (!r.type || r.type.toUpperCase() === "TXT") &&
        normalizeHost(r.name) === dmarcHost &&
        /^"?v=DMARC1\b/i.test((r.content ?? "").trim()),
    );
    if (!hasDmarc) {
      await client.createDnsRecord(zoneId, {
        type: "TXT",
        name: dmarcHost,
        content: `v=DMARC1; p=none; sp=none; rua=mailto:dmarc@${domain}`,
      });
      notes.push("created _dmarc");
    }
  } catch (err) {
    log.warn("byoc_dmarc_create_skipped", {
      workspaceId,
      zoneId,
      error: err instanceof Error ? err.message : "dmarc_error",
    });
  }

  return notes;
}

async function configureZoneReceiving(
  env: Env,
  client: CloudflareClient,
  params: {
    workspaceId: string;
    deploymentId: string;
    zoneId: string;
    domainName: string;
    zoneStatus: string;
    zoneType: string;
    workerName: string;
    allowTakeover: boolean;
    hostDomainId: string | null;
  },
): Promise<{
  status: "created" | "existing" | "blocked" | "failed";
  detail: string;
  backedUpMxCount?: number;
}> {
  const { workspaceId, deploymentId, zoneId, domainName, zoneStatus, zoneType, workerName, allowTakeover, hostDomainId } = params;
  const pf = await preflightZone(
    client,
    { zoneId, name: domainName, status: zoneStatus || "active", type: zoneType || "full" },
    workerName,
  );
  const canAutoTakeover =
    allowTakeover &&
    (pf.classification === PreflightClassification.MxConflict ||
      pf.classification === PreflightClassification.CatchAllConflict);

  if (pf.classification === PreflightClassification.AlreadyConfigured) {
    const dnsNotes = await ensureSpfAndDmarc(env, client, { workspaceId, deploymentId, zoneId, domainName });
    return {
      status: "existing",
      detail: dnsNotes.length > 0 ? `MX & catch-all already configured (${dnsNotes.join(", ")})` : "MX & catch-all already configured",
    };
  }

  if (pf.classification !== PreflightClassification.ReadyToProvision && !canAutoTakeover) {
    return {
      status: "blocked",
      detail: `Domain has existing MX/Catch-All (${pf.classification}) - enable Takeover confirmation to replace automatically`,
    };
  }

  if (hostDomainId && !canAutoTakeover) {
    const outcome = await provisionDomain(env.DB, client, zoneId, workerName, {});
    if (outcome.ok) {
      await ensureSpfAndDmarc(env, client, { workspaceId, deploymentId, zoneId, domainName });
    }
    return {
      status: outcome.ok ? "created" : "failed",
      detail: outcome.ok ? "Cloudflare MX & catch-all enabled" : (outcome.error ?? "failed"),
    };
  }

  let backedUpMxCount: number | undefined;
  try {
    if (canAutoTakeover) {
      const previous = await client.getCatchAll(zoneId);
      if (previous?.enabled) {
        await recordByocEvent(env.DB, {
          workspaceId, deploymentId, cfZoneId: zoneId, domainName,
          eventType: "catch_all_takeover_backup", detail: { previous },
        });
      }
    }
    // Enable-before-delete order so Cloudflare publishes route*.mx.cloudflare.net before any foreign MX is removed.
    try {
      await client.enableEmailRouting(zoneId);
    } catch (enableErr) {
      const msg = enableErr instanceof Error ? enableErr.message.toLowerCase() : "";
      if (!msg.includes("already enabled")) {
        throw enableErr;
      }
    }

    await client.setCatchAllWorker(zoneId, workerName);
    if (canAutoTakeover && pf.classification === PreflightClassification.MxConflict) {
      const currentMx = await client.listDnsRecords(zoneId, "MX", domainName);
      const apexMx = currentMx.filter(
        (rec) => (!rec.type || rec.type.toUpperCase() === "MX") && isApexDnsRecord(rec.name, domainName),
      );
      const hasCfMx = apexMx.some((rec) => isCloudflareRoutingMx(rec.content));
      const foreignMx = apexMx.filter((rec) => !isCloudflareRoutingMx(rec.content));
      if (!hasCfMx) throw new Error("Cloudflare MX pending. Previous MX records preserved.");
      if (foreignMx.length > 0) {
        await recordByocEvent(env.DB, {
          workspaceId,
          deploymentId,
          cfZoneId: zoneId,
          domainName,
          eventType: "mx_takeover_backup",
          detail: {
            deleted: foreignMx.map((r) => ({
              id: r.id,
              name: r.name,
              content: r.content,
              priority: r.priority,
              ttl: r.ttl,
            })),
          },
        });
        backedUpMxCount = foreignMx.length;
        for (const rec of foreignMx) {
          await client.deleteDnsRecord(zoneId, rec.id);
        }
      }
    }

    const dnsNotes = await ensureSpfAndDmarc(env, client, { workspaceId, deploymentId, zoneId, domainName });
    const base = canAutoTakeover
      ? `MX & catch-all -> ${workerName} (takeover confirmed)`
      : `Cloudflare MX & catch-all -> ${workerName}`;
    return {
      status: "created",
      detail: dnsNotes.length > 0 ? `${base} (${dnsNotes.join(", ")})` : base,
      backedUpMxCount,
    };
  } catch (err) {
    return {
      status: "failed",
      detail: err instanceof Error ? err.message : "failed to enable Email Routing",
      backedUpMxCount,
    };
  }
}

async function configureZoneSending(
  env: Env,
  client: CloudflareClient,
  params: {
    token: string;
    accountId: string;
    zoneId: string;
    domainName: string;
    hostDomainId: string | null;
    fetchImpl: typeof fetch;
  },
): Promise<{
  status: "created" | "existing" | "blocked" | "skipped";
  detail: string;
  sendingDomain: string | null;
  sendingStatus: string;
  recipientMode: "verified_only" | "arbitrary" | "unknown";
  sendingQuotaDaily: number | null;
}> {
  const { token, accountId, zoneId, domainName, hostDomainId, fetchImpl } = params;
  const encAccountId = encodeURIComponent(accountId);
  const sendSub = `send.${normalizeHost(domainName)}`;
  let recipientMode: "verified_only" | "arbitrary" | "unknown" = "unknown";
  let sendingQuotaDaily: number | null = null;

  try {
    const sendingDomainsRaw = await client.listSendingDomains(zoneId);
    const sendingDomains = Array.isArray(sendingDomainsRaw) ? sendingDomainsRaw : [];
    const alreadyEnabled = sendingDomains.find((s) => s.enabled);

    let via: string;
    let stepStatus: "created" | "existing";
    let tag: string | null = null;

    if (alreadyEnabled) {
      via = alreadyEnabled.name ?? sendSub;
      tag = alreadyEnabled.tag ?? null;
      stepStatus = "existing";
    } else {
      const preview = await client.previewSending(zoneId, sendSub).catch(() => null);
      const dmarcIssues = extractSendingDmarcIssues(preview?.errors);
      if (dmarcIssues.length > 0) {
        return {
          status: "blocked",
          detail: `DMARC conflict (${dmarcIssues.join(", ")}) on ${sendSub}; resolve _dmarc before enabling Email Sending`,
          sendingDomain: null,
          sendingStatus: "CONFLICT",
          recipientMode,
          sendingQuotaDaily,
        };
      }
      const createdSend = await client.enableSending(zoneId, sendSub);
      via = createdSend?.name ?? sendSub;
      tag = createdSend?.tag ?? null;
      stepStatus = "created";
    }

    if (hostDomainId) {
      await setDomainSendingVia(
        env.DB,
        hostDomainId,
        via.toLowerCase() === normalizeHost(domainName) ? null : via,
      );
      await setDomainSending(env.DB, hostDomainId, {
        sendingStatus: SendingStatus.Enabled,
        sendingTag: tag,
      });
    }

    const limitsRes = await cfRaw<unknown>(
      token,
      "GET",
      `/accounts/${encAccountId}/email/sending/limits`,
      undefined,
      fetchImpl,
    );
    if (limitsRes.ok) {
      const parsed = parseSendingLimits(limitsRes.result);
      recipientMode = parsed.recipientMode;
      sendingQuotaDaily = parsed.sendingQuotaDaily;
    }

    return {
      status: stepStatus,
      detail: via,
      sendingDomain: via,
      sendingStatus: "ENABLED",
      recipientMode,
      sendingQuotaDaily,
    };
  } catch (err) {
    return {
      status: "skipped",
      detail:
        err instanceof Error
          ? `Optional (${err.message})`
          : "Optional (Email Sending not enabled on account)",
      sendingDomain: null,
      sendingStatus: "UNAVAILABLE",
      recipientMode,
      sendingQuotaDaily,
    };
  }
}

async function markDeploymentFailed(
  db: D1Database,
  deploymentId: string,
  err: unknown,
): Promise<void> {
  const msg = err instanceof Error ? err.message.slice(0, 500) : "Deployment failed unexpectedly.";
  const now = nowIso();
  await db
    .prepare(
      `UPDATE byoc_deployments
          SET status = 'FAILED',
              error_message = COALESCE(error_message, ?2),
              updated_at = ?3,
              finished_at = COALESCE(finished_at, ?3)
        WHERE id = ?1 AND status = 'RUNNING'`,
    )
    .bind(deploymentId, msg, now)
    .run()
    .catch(() => null);
}

// Claim the workspace before saving credentials. A second tab must resume by
// explicit deployment ID, never join a different zone's deployment by accident.
async function reserveDeployment(db: D1Database, workspaceId: string, accountId?: string, zoneId?: string) {
  const id = newId();
  const now = nowIso();
  const stale = new Date(Date.now() - DEPLOYMENT_LOCK_WINDOW_MS).toISOString();
  const [, inserted] = await db.batch([
    db.prepare(`UPDATE byoc_deployments
      SET status='FAILED', error_message='Previous deployment timed out.', updated_at=?2, finished_at=?2
      WHERE workspace_id=?1 AND status='RUNNING' AND COALESCE(updated_at, started_at) <= ?3`)
      .bind(workspaceId, now, stale),
    db.prepare(`INSERT INTO byoc_deployments
        (id, workspace_id, cf_account_id, target_zone_id, status, started_at, updated_at)
      SELECT ?1, ?2, ?3, ?4, 'RUNNING', ?5, ?5 WHERE NOT EXISTS (
        SELECT 1 FROM byoc_deployments WHERE workspace_id=?2 AND status='RUNNING'
      ) RETURNING id`)
      .bind(id, workspaceId, accountId ?? "pending", zoneId ?? null, now),
  ]);
  if (!inserted?.results.length) {
    throw badRequest("A deployment is already running for this workspace. Resume it from setup.");
  }
  return id;
}

// --- Direct Stack Provisioning ---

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
  const { token, accountId, hasConnectionRow } = await resolveByocCredentials(
    env,
    workspaceId,
    input,
    fetchImpl,
  );
  if (input.zoneId && !CF_HEX_ID_RE.test(input.zoneId)) {
    throw badRequest("Cloudflare Zone ID must be a 32-character hexadecimal string.");
  }

  const deploymentId = await reserveDeployment(env.DB, workspaceId, accountId, input.zoneId);
  const steps: ByocProvisionStep[] = [];
  const resources: Record<string, unknown> = { accountId };
  let targetDomain: string | null = null;
  let finalized = false;

  try {
    if (input.provisionInfra !== false) {
      const d1 = await ensureCustomerD1(token, accountId, fetchImpl);
      if (d1.d1DatabaseId) resources.d1DatabaseId = d1.d1DatabaseId;
      steps.push({
        id: "d1",
        label: "D1 Database (mail-vault-db)",
        status: d1.status,
        detail: d1.detail,
      });

      const r2 = await ensureCustomerR2(token, accountId, fetchImpl);
      resources.r2Ready = r2.r2Ready;
      if (r2.r2Ready) resources.r2Buckets = [R2_STORAGE_BUCKET];
      steps.push({
        id: "r2",
        label: "R2 Storage Bucket (mail-vault-storage)",
        status: r2.status,
        detail: r2.detail,
      });
    }

    if (input.provisionDomain !== false && input.zoneId) {
      const client = createCloudflareClient({ token, accountId, fetch: fetchImpl, maxRetries: 1 });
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
        ? { id: hostDomain.id, name: hostDomain.name, status: hostDomain.zoneStatus, type: hostDomain.zoneType }
        : remoteZone
          ? { id: remoteZone.id, name: remoteZone.name, status: remoteZone.status || "active", type: remoteZone.type || "full" }
          : null;

      if (!domainMeta) {
        throw notFound("Selected Cloudflare zone was not found on this account.");
      }
      targetDomain = domainMeta.name;
      resources.domain = domainMeta.name;
      const workerName = input.workerName?.trim() || env.MAIL_WORKER_NAME || "mail-vault";

      const receiving = await configureZoneReceiving(env, client, {
        workspaceId,
        deploymentId,
        zoneId: input.zoneId,
        domainName: domainMeta.name,
        zoneStatus: domainMeta.status,
        zoneType: domainMeta.type,
        workerName,
        allowTakeover: Boolean(input.allowTakeover),
        hostDomainId: hostDomain?.id ?? null,
      });
      if (receiving.backedUpMxCount !== undefined) {
        resources.backedUpMxCount = receiving.backedUpMxCount;
      }
      steps.push({
        id: "receiving",
        label: `Email Routing (${domainMeta.name})`,
        status: receiving.status,
        detail: receiving.detail,
      });

      const local =
        (input.primaryLocal ?? "hello").toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
      let primaryAlias: string;
      if (hostDomain) {
        const existingAlias = await env.DB.prepare(
          `SELECT address FROM aliases WHERE domain_id = ?1 AND status = 'ACTIVE' LIMIT 1`,
        )
          .bind(hostDomain.id)
          .first<{ address: string }>();
        if (existingAlias) {
          primaryAlias = existingAlias.address;
          steps.push({ id: "alias", label: "Primary Mailbox Alias", status: "existing", detail: primaryAlias });
        } else {
          const createdAlias = await createAlias(env.DB, {
            domainId: hostDomain.id,
            domainName: hostDomain.name,
            localPart: local,
            label: "Primary",
          });
          primaryAlias = createdAlias.address;
          steps.push({ id: "alias", label: "Primary Mailbox Alias", status: "created", detail: primaryAlias });
        }
      } else {
        primaryAlias = `${local}@${domainMeta.name}`;
        steps.push({ id: "alias", label: "Primary Mailbox Alias", status: "created", detail: primaryAlias });
      }
      resources.primaryAlias = primaryAlias;

      const sending = await configureZoneSending(env, client, {
        token,
        accountId,
        zoneId: input.zoneId,
        domainName: domainMeta.name,
        hostDomainId: hostDomain?.id ?? null,
        fetchImpl,
      });
      if (sending.sendingDomain) resources.sendingDomain = sending.sendingDomain;
      if (sending.recipientMode !== "unknown") resources.recipientMode = sending.recipientMode;
      if (sending.sendingQuotaDaily !== null) resources.sendingQuotaDaily = sending.sendingQuotaDaily;
      steps.push({
        id: "sending",
        label: "Outbound Email Sending",
        status: sending.status,
        detail: sending.detail,
      });

      const mailStatus =
        receiving.status === "created" || receiving.status === "existing"
          ? "READY"
          : receiving.status === "blocked"
            ? "CONFLICT"
            : "FAILED";

      if (hasConnectionRow) {
        await upsertByocDomain(env.DB, {
          workspaceId,
          cfZoneId: input.zoneId,
          name: domainMeta.name,
          zoneStatus: domainMeta.status,
          workerName,
          mailStatus,
          sendingDomain: sending.sendingDomain,
          sendingStatus: sending.sendingStatus,
          primaryAlias,
        });
        await env.DB.prepare(
          `UPDATE byoc_connections
              SET zone_id = COALESCE(zone_id, ?2),
                  primary_domain = COALESCE(primary_domain, ?3),
                  primary_alias = COALESCE(primary_alias, ?4),
                  sending_domain = COALESCE(?5, sending_domain),
                  sending_status = COALESCE(?6, sending_status),
                  recipient_mode = COALESCE(?7, recipient_mode),
                  sending_quota_daily = COALESCE(?8, sending_quota_daily),
                  updated_at = ?9
            WHERE workspace_id = ?1`,
        )
          .bind(
            workspaceId,
            input.zoneId,
            domainMeta.name,
            primaryAlias,
            sending.sendingDomain,
            sending.sendingStatus === "UNAVAILABLE" ? null : sending.sendingStatus,
            sending.recipientMode === "unknown" ? null : sending.recipientMode,
            sending.sendingQuotaDaily,
            nowIso(),
          )
          .run()
          .catch(() => null);
      }
    }

    const hasFailed = steps.some((s) => s.status === "failed");
    const hasBlocked = steps.some((s) => s.status === "blocked");
    const status: ByocDeploymentReport["status"] = hasFailed
      ? "FAILED"
      : hasBlocked
        ? "PARTIAL"
        : "SUCCEEDED";
    const finishedAt = nowIso();

    const saved = await env.DB.prepare(
      `UPDATE byoc_deployments
          SET target_domain = ?2,
              status = ?3,
              total_steps = ?4,
              steps_json = ?5,
              resources_json = ?6,
              updated_at = ?7,
              finished_at = ?7
        WHERE id = ?1 AND status='RUNNING' RETURNING id`,
    )
      .bind(
        deploymentId,
        targetDomain,
        status,
        steps.length,
        JSON.stringify(steps),
        JSON.stringify(resources),
        finishedAt,
      )
      .first();
    if (!saved) throw badRequest("Deployment is no longer active.");
    finalized = true;

    return { deploymentId, accountId, status, steps, resources };
  } catch (err) {
    await markDeploymentFailed(env.DB, deploymentId, err);
    finalized = true;
    throw err;
  } finally {
    if (!finalized) {
      await markDeploymentFailed(env.DB, deploymentId, new Error("Deployment aborted unexpectedly."));
    }
  }
}

// --- Deployment Views & Resumable 7-Step Engine ---

interface ByocDeploymentRow {
  id: string;
  cf_account_id: string;
  target_zone_id: string | null;
  target_domain: string | null;
  status: "RUNNING" | "SUCCEEDED" | "PARTIAL" | "FAILED";
  current_step: string | null;
  total_steps: number | null;
  steps_json: string | null;
  resources_json: string | null;
  config_json: string | null;
  error_message: string | null;
  started_at: string;
  updated_at: string | null;
  finished_at: string | null;
}

/** Persisted in `byoc_deployments.config_json`. NEVER include raw apiToken or ownerAccessKey here. */
interface ByocDeploymentConfig {
  accountId: string | null;
  zoneId: string | null;
  domainName: string | null;
  zoneStatus: string | null;
  zoneType: string | null;
  primaryLocal: string;
  customHostname?: string | null;
  lang?: EmailLang;
  enforceDomainLimit?: boolean;
  preInspected?: {
    accountId: string;
    accountName: string | null;
    zones: ByocDiscoveredZoneSummary[];
    missingRequired: string[];
  } | null;
  storageMode: ByocStorageMode;
  workerName: string;
  attachCustomDomain: boolean;
  allowTakeover: boolean;
  allowCustomDomainTakeover: boolean;
  // Legacy sendTestEmail defaulted to true, so only a newly approved address proves consent.
  welcomeRecipient: string | null;
  enableSending: boolean;
  rotateAccessKey: boolean;
  isDataPlaneOwner: boolean;
}

function resolveCustomHostname(domainName: string, customHostname?: string | null): string {
  const domain = normalizeHost(domainName);
  const raw = customHostname?.trim().toLowerCase().replace(/\.+$/, "") ?? "";
  if (!raw) return `mail.${domain}`;
  if (raw !== domain && !raw.endsWith(`.${domain}`)) {
    throw badRequest(`Custom hostname '${raw}' must be a subdomain of ${domain}.`);
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(raw)) {
    throw badRequest(`Invalid custom hostname '${raw}'.`);
  }
  return raw;
}

async function probeCustomDomainTls(
  hostname: string,
  fetchImpl: typeof fetch,
): Promise<"ACTIVE" | "PROVISIONING"> {
  try {
    const res = await fetchImpl(`https://${hostname}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(2_500),
    });
    return res.ok ? "ACTIVE" : "PROVISIONING";
  } catch {
    return "PROVISIONING";
  }
}

function classifyStepError(
  stepId: ExpressStepId,
  message: string,
  fallback: ByocStepErrorCode = "CLOUDFLARE_API",
): { errorCode: ByocStepErrorCode; remediation: ByocStepRemediation } {
  const lower = message.toLowerCase();
  if (
    lower.includes("missing required permission") ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("permission") ||
    lower.includes("authentication error")
  ) {
    const permByStep: Partial<Record<ExpressStepId, string>> = {
      database: "d1",
      storage: "workers_r2",
      worker: "workers_scripts",
      domain: "dns",
      routing: "email_routing",
      sending: "email_sending",
    };
    return {
      errorCode: "MISSING_PERMISSION",
      remediation: {
        action: "update_token",
        permissionKey: permByStep[stepId] ?? "zone",
        label: "Update Cloudflare token permissions and retry",
      },
    };
  }
  if (lower.includes("dmarc")) {
    return {
      errorCode: "DMARC_CONFLICT",
      remediation: {
        action: "heal_dmarc",
        label: "Auto-heal DMARC DNS record and retry",
      },
    };
  }
  if (lower.includes("mx") || lower.includes("catch-all") || lower.includes("takeover")) {
    return {
      errorCode: "MX_CONFLICT",
      remediation: {
        action: "retry_with_takeover",
        takeoverField: "allowTakeover",
        label: "Confirm MX & Catch-All takeover",
      },
    };
  }
  return {
    errorCode: fallback,
    remediation: {
      action: "retry_step",
      label: "Retry this step",
    },
  };
}

function mapDeploymentRowToView(r: ByocDeploymentRow): ByocDeploymentView {
  const parsedSteps = parseJsonSafe<unknown>(r.steps_json, []);
  const steps = Array.isArray(parsedSteps) ? (parsedSteps as ByocProvisionStep[]) : [];
  const parsedRes = parseJsonSafe<unknown>(r.resources_json, {});
  const resources = isPlainRecord(parsedRes) ? parsedRes : {};
  return {
    id: r.id,
    cfAccountId: r.cf_account_id,
    status: r.status,
    currentStep: r.current_step ?? null,
    totalSteps: Number(r.total_steps ?? steps.length),
    steps,
    resources,
    errorMessage: r.error_message ?? null,
    createdAt: r.started_at,
    updatedAt: r.updated_at ?? r.started_at,
    completedAt: r.finished_at ?? null,
  };
}

function buildExpressResultFromView(
  view: ByocDeploymentView,
  config: ByocDeploymentConfig,
  opts: { durationMs?: number; oneTimeAccessKey?: string | null } = {},
): ByocExpressSetupResult {
  const res = view.resources;
  const domain =
    (typeof res.domain === "string" ? res.domain : null) ?? config.domainName ?? null;
  const primaryAlias =
    (typeof res.primaryAlias === "string" ? res.primaryAlias : null) ??
    (domain ? `${config.primaryLocal}@${domain}` : null);
  const customDomain = typeof res.customDomain === "string" ? res.customDomain : null;
  const workersDevUrl = typeof res.workersDevUrl === "string" ? res.workersDevUrl : null;
  const mailboxUrl = customDomain ? `https://${customDomain}` : workersDevUrl ?? null;
  const d1DatabaseId = typeof res.d1DatabaseId === "string" ? res.d1DatabaseId : null;
  const recipientMode = typeof res.recipientMode === "string" ? res.recipientMode : null;
  const accountId =
    (typeof res.accountId === "string" && res.accountId) || config.accountId || view.cfAccountId;
  const startedMs = Date.parse(view.createdAt);
  const durationMs =
    opts.durationMs ?? (Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0);

  return {
    deploymentId: view.id,
    accountId,
    status: view.status,
    durationMs,
    domain,
    primaryAlias,
    mailboxUrl,
    workersDevUrl,
    d1DatabaseId,
    storageMode: config.storageMode,
    oneTimeAccessKey: opts.oneTimeAccessKey ?? null,
    recipientMode,
    steps: view.steps,
    resources: view.resources,
  };
}

function createInitialExpressSteps(
  domainName: string | null,
  customHostname?: string | null,
): ByocProvisionStep[] {
  const effectiveCustomHost = domainName
    ? (() => {
        try {
          return resolveCustomHostname(domainName, customHostname);
        } catch {
          return `mail.${normalizeHost(domainName)}`;
        }
      })()
    : null;
  return EXPRESS_STEP_DEFS.map((def) => ({
    id: def.id,
    label:
      def.id === "domain" && effectiveCustomHost
        ? `Attach custom domain ${effectiveCustomHost}`
        : def.id === "sending" && domainName
          ? `Configure Email Sending (send.${domainName}) & check sending limits`
          : def.label,
    status: "pending",
    detail: "",
  }));
}

function computeFinalDeploymentStatus(
  steps: ByocProvisionStep[],
): "SUCCEEDED" | "PARTIAL" | "FAILED" {
  const coreFailed = steps.some(
    (s) => CORE_STEP_IDS.has(s.id) && (s.status === "failed" || s.status === "blocked"),
  );
  if (coreFailed) return "FAILED";
  const anyIssue = steps.some((s) => s.status === "failed" || s.status === "blocked");
  if (anyIssue) return "PARTIAL";
  return "SUCCEEDED";
}

export async function getByocDeployment(
  db: D1Database,
  workspaceId: string,
  deploymentId: string,
): Promise<ByocDeploymentView> {
  const row = await db
    .prepare(
      `SELECT id, cf_account_id, target_zone_id, target_domain, status, current_step, total_steps,
              steps_json, resources_json, config_json, error_message, started_at, updated_at, finished_at
         FROM byoc_deployments
        WHERE id = ?1 AND workspace_id = ?2
        LIMIT 1`,
    )
    .bind(deploymentId, workspaceId)
    .first<ByocDeploymentRow>();

  if (!row) {
    throw notFound("Deployment not found.");
  }
  return mapDeploymentRowToView(row);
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
    currentStep: string | null;
    totalSteps: number;
    steps: ByocProvisionStep[];
    resources: Record<string, unknown>;
    startedAt: string;
    updatedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    completedAt: string | null;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT id, cf_account_id, target_zone_id, target_domain, status, current_step, total_steps,
              steps_json, resources_json, config_json, error_message, started_at, updated_at, finished_at
         FROM byoc_deployments
        WHERE workspace_id = ?1
        ORDER BY started_at DESC LIMIT 20`,
    )
    .bind(workspaceId)
    .all<ByocDeploymentRow>();

  return (results ?? []).map((r) => {
    const view = mapDeploymentRowToView(r);
    return {
      id: view.id,
      cfAccountId: view.cfAccountId,
      targetDomain: r.target_domain ?? null,
      status: view.status,
      currentStep: view.currentStep,
      totalSteps: view.totalSteps,
      steps: view.steps,
      resources: view.resources,
      startedAt: r.started_at,
      updatedAt: view.updatedAt ?? r.started_at,
      finishedAt: r.finished_at ?? null,
      createdAt: view.createdAt,
      completedAt: view.completedAt,
    };
  });
}

function updateStepLabelsForDomain(
  steps: ByocProvisionStep[],
  domainName: string | null,
  customHostname?: string | null,
): void {
  if (!domainName) return;
  let effectiveCustomHost = `mail.${normalizeHost(domainName)}`;
  if (customHostname) {
    try {
      effectiveCustomHost = resolveCustomHostname(domainName, customHostname);
    } catch {
      /* keep default */
    }
  }
  for (const s of steps) {
    if (s.id === "domain") s.label = `Attach custom domain ${effectiveCustomHost}`;
    if (s.id === "sending") s.label = `Configure Email Sending (send.${domainName}) & check sending limits`;
  }
}

export async function runByocDeploymentStep(
  env: Env,
  workspaceId: string,
  deploymentId: string,
  opts: ByocStepInput = {},
  fetchImpl: typeof fetch = fetch,
): Promise<
  ByocDeploymentView & {
    done: boolean;
    oneTimeAccessKey?: string | null;
    result?: ByocExpressSetupResult;
  }
> {
  const row = await env.DB.prepare(
    `SELECT id, cf_account_id, target_zone_id, target_domain, status, current_step, total_steps,
            steps_json, resources_json, config_json, error_message, started_at, updated_at, finished_at
       FROM byoc_deployments
      WHERE id = ?1 AND workspace_id = ?2
      LIMIT 1`,
  )
    .bind(deploymentId, workspaceId)
    .first<ByocDeploymentRow>();

  if (!row) {
    throw notFound("Deployment not found.");
  }

  const view = mapDeploymentRowToView(row);
  const parsedCfg = parseJsonSafe<Partial<ByocDeploymentConfig>>(row.config_json, {});
  const config: ByocDeploymentConfig = {
    accountId: parsedCfg.accountId ?? (row.cf_account_id !== "pending" ? row.cf_account_id : null),
    zoneId: parsedCfg.zoneId ?? row.target_zone_id ?? null,
    domainName: parsedCfg.domainName ?? row.target_domain ?? null,
    zoneStatus: parsedCfg.zoneStatus ?? null,
    zoneType: parsedCfg.zoneType ?? "full",
    primaryLocal: parsedCfg.primaryLocal || "hello",
    customHostname: parsedCfg.customHostname ?? null,
    lang: parsedCfg.lang,
    enforceDomainLimit: Boolean(parsedCfg.enforceDomainLimit),
    preInspected: parsedCfg.preInspected ?? null,
    storageMode: parsedCfg.storageMode === "EPHEMERAL" ? "EPHEMERAL" : "MANAGED",
    workerName: parsedCfg.workerName || "mail-vault",
    attachCustomDomain: parsedCfg.attachCustomDomain !== false,
    allowTakeover: parsedCfg.allowTakeover === true,
    allowCustomDomainTakeover: parsedCfg.allowCustomDomainTakeover === true,
    welcomeRecipient: parsedCfg.welcomeRecipient ?? null,
    enableSending: parsedCfg.enableSending !== false,
    rotateAccessKey: Boolean(parsedCfg.rotateAccessKey),
    isDataPlaneOwner: Boolean(parsedCfg.isDataPlaneOwner),
  };
  const { steps } = view;
  if (!row.config_json || steps.length !== EXPRESS_STEP_DEFS.length || steps.some(s => s.status === "running")) {
    throw new AppError(409, "DEPLOYMENT_BUSY", "A deployment step is already running or not ready.");
  }
  if (row.status === "FAILED" && !opts.retryStepId) {
    throw badRequest("Retry a failed step explicitly or start a new deployment.");
  }
  const resources: Record<string, unknown> = { ...view.resources };

  let targetIdx = -1;
  if (opts.retryStepId) {
    targetIdx = steps.findIndex((s) => s.id === opts.retryStepId);
    if (targetIdx < 0) {
      throw badRequest(`Unknown deployment step: ${opts.retryStepId}`);
    }
    const existingStatus = steps[targetIdx]!.status;
    if (existingStatus !== "failed" && existingStatus !== "blocked") {
      throw badRequest(`Step '${opts.retryStepId}' cannot be retried from status '${existingStatus}'.`);
    }
  } else {
    targetIdx = steps.findIndex((s) => s.status === "pending");
  }

  if (targetIdx < 0) {
    const finalStatus =
      row.status === "RUNNING" ? computeFinalDeploymentStatus(steps) : row.status;
    if (row.status === "RUNNING") {
      const doneAt = nowIso();
      await env.DB.prepare(
        `UPDATE byoc_deployments
            SET status = ?2, current_step = NULL, updated_at = ?3, finished_at = ?3
          WHERE id = ?1`,
      )
        .bind(deploymentId, finalStatus, doneAt)
        .run();
      view.status = finalStatus;
      view.currentStep = null;
      view.updatedAt = doneAt;
      view.completedAt = doneAt;
    }
    return {
      ...view,
      done: true,
      result: buildExpressResultFromView(view, config),
    };
  }

  const targetStep = steps[targetIdx]!;
  const stepId = targetStep.id as ExpressStepId;

  // Only explicit, matching retry approvals apply. Never copy them into config_json.
  const retryField = targetStep.remediation?.action === "retry_with_takeover"
    ? targetStep.remediation.takeoverField : undefined;
  const allowTakeover = stepId === "routing" && (opts.retryStepId
    ? targetStep.errorCode === "MX_CONFLICT" && retryField === "allowTakeover" && opts.allowTakeover === true
    : config.allowTakeover);
  const allowCustomDomainTakeover = stepId === "domain" && (opts.retryStepId
    ? targetStep.errorCode === "CLOUDFLARE_API" && retryField === "allowCustomDomainTakeover" && opts.allowCustomDomainTakeover === true
    : config.allowCustomDomainTakeover);

  if (config.enforceDomainLimit && config.zoneId && stepId !== "inspect") {
    await reserveWorkspaceDomain(env, workspaceId, config.zoneId, null);
  } else {
    await checkOperation(env.DB, workspaceId, "dns");
  }
  targetStep.status = "running";
  // Consume before touching DNS. Drop stale legacy flags before unblocking downstream steps.
  config.allowTakeover &&= steps.some((s) => s.id === "routing" && s.status === "pending");
  config.allowCustomDomainTakeover &&= steps.some((s) => s.id === "domain" && s.status === "pending");
  targetStep.detail = "";
  delete targetStep.errorCode;
  delete targetStep.remediation;
  const touchStart = nowIso();

  const claimed = await env.DB.prepare(
    `UPDATE byoc_deployments
        SET status = 'RUNNING',
            current_step = ?2,
            steps_json = ?3,
            config_json = ?4,
            updated_at = ?5
      WHERE id = ?1 AND steps_json IS ?6 AND config_json IS ?7 AND status = ?8 AND updated_at IS ?9
        AND NOT EXISTS (SELECT 1 FROM byoc_deployments
          WHERE workspace_id = ?10 AND id <> ?1 AND (status = 'RUNNING' OR started_at > ?11))
      RETURNING id`,
  )
    .bind(
      deploymentId,
      stepId,
      JSON.stringify(steps),
      JSON.stringify(config),
      touchStart,
      row.steps_json,
      row.config_json,
      row.status,
      row.updated_at,
      workspaceId,
      row.started_at,
    )
    .first();
  if (!claimed) throw new AppError(409, "DEPLOYMENT_CHANGED", "Refresh the deployment before retrying.");

  let oneTimeAccessKey: string | null = null;
  let errorMessage: string | null = row.error_message ?? null;
  let fatalError: unknown = null;

  const inspectStep = steps.find((s) => s.id === "inspect");
  const inspectFailed =
    inspectStep?.status === "failed" || inspectStep?.status === "blocked";

  const resolveStepToken = async (): Promise<string> => {
    const supplied = opts.apiToken?.trim() ?? "";
    if (supplied) return supplied;
    const saved = await getValidByocToken(env, workspaceId, fetchImpl);
    if (saved) return saved;
    throw badRequest(
      "Re-enter your Cloudflare API token because this connection runs in zero-retention mode.",
    );
  };

  try {
    if (stepId === "inspect") {
      const applyInspectedZone = async (
        accountId: string,
        accountLabel: string | null,
        zones: ByocDiscoveredZoneSummary[],
      ): Promise<void> => {
        config.accountId = accountId;
        resources.accountId = accountId;
        const chosen =
          (config.zoneId
            ? zones.find((z) => z.id === config.zoneId)
            : zones.find((z) => z.status === "active") ?? zones[0]) ?? null;
        if (chosen) {
          if (config.enforceDomainLimit) {
            await reserveWorkspaceDomain(env, workspaceId, chosen.id, null);
          }
          config.zoneId = chosen.id;
          config.domainName = chosen.name;
          config.zoneStatus = chosen.status;
          config.zoneType = chosen.type || "full";
          resources.zoneId = chosen.id;
          resources.domain = chosen.name;
          resources.zoneStatus = chosen.status;
          updateStepLabelsForDomain(steps, chosen.name, config.customHostname);
        }
        targetStep.status = "ok";
        targetStep.detail = `${accountLabel ?? accountId}${chosen ? ` (${chosen.name})` : ""}`;
      };

      if (!opts.retryStepId && !opts.apiToken?.trim() && config.preInspected?.accountId) {
        // Reuse the upfront connectCustomerCloudflare inspection snapshot (avoids a duplicate API fan-out).
        const snap = config.preInspected;
        config.preInspected = null;
        if (isSameHostAccount(env, snap.accountId) && !config.isDataPlaneOwner) {
          throw forbidden("You cannot bind a BYOC workspace to the platform host Cloudflare account.");
        }
        if (snap.missingRequired.length > 0) {
          targetStep.status = "failed";
          targetStep.detail = `Missing required permissions: ${snap.missingRequired.join(", ")}`;
          targetStep.errorCode = "MISSING_PERMISSION";
          targetStep.remediation = {
            action: "update_token",
            permissionKey: snap.missingRequired[0],
            label: "Update Cloudflare token permissions and retry",
          };
          errorMessage = targetStep.detail;
        } else {
          await applyInspectedZone(snap.accountId, snap.accountName, snap.zones);
        }
      } else {
        const token = await resolveStepToken();
        if (opts.apiToken?.trim()) {
          const summary = await connectCustomerCloudflare(
            env,
            workspaceId,
            {
              apiToken: token,
              accountId: config.accountId ?? undefined,
              storageMode: config.storageMode,
              isDataPlaneOwner: config.isDataPlaneOwner,
            },
            fetchImpl,
          );
          config.preInspected = null;
          if (summary.saved === false && (summary.missingRequired?.length ?? 0) > 0) {
            targetStep.status = "failed";
            targetStep.detail = `Missing required permissions: ${summary.missingRequired!.join(", ")}`;
            targetStep.errorCode = "MISSING_PERMISSION";
            targetStep.remediation = {
              action: "update_token",
              permissionKey: summary.missingRequired![0],
              label: "Update Cloudflare token permissions and retry",
            };
            errorMessage = targetStep.detail;
          } else {
            await applyInspectedZone(
              summary.cfAccountId ?? config.accountId ?? "",
              summary.cfAccountName,
              summary.zones,
            );
          }
        } else {
          const inspected = await inspectCustomerCloudflare(
            token,
            config.accountId ?? undefined,
            fetchImpl,
          );
          if (isSameHostAccount(env, inspected.accountId) && !config.isDataPlaneOwner) {
            throw forbidden("You cannot bind a BYOC workspace to the platform host Cloudflare account.");
          }
          const missingRequired = inspected.capabilities
            .filter((c) => c.required && !c.ok)
            .map((c) => c.capability);
          if (missingRequired.length > 0) {
            targetStep.status = "failed";
            targetStep.detail = `Missing required permissions: ${missingRequired.join(", ")}`;
            targetStep.errorCode = "MISSING_PERMISSION";
            targetStep.remediation = {
              action: "update_token",
              permissionKey: missingRequired[0],
              label: "Update Cloudflare token permissions and retry",
            };
            errorMessage = targetStep.detail;
          } else {
            const zoneSummaries = toZoneSummaries(inspected.zones);
            await env.DB.prepare(
              `UPDATE byoc_connections
                  SET capabilities_json = ?2, zones_json = ?3, last_verified_at = ?4, updated_at = ?4
                WHERE workspace_id = ?1`,
            )
              .bind(
                workspaceId,
                JSON.stringify(inspected.capabilities),
                JSON.stringify(zoneSummaries),
                nowIso(),
              )
              .run()
              .catch(() => null);
            await applyInspectedZone(inspected.accountId, inspected.accountName, zoneSummaries);
          }
        }
      }
    } else if (stepId === "database") {
      if (inspectFailed || !config.accountId) {
        targetStep.status = "blocked";
        targetStep.detail = "Skipped because token inspection did not succeed";
        targetStep.errorCode = "MISSING_PERMISSION";
        targetStep.remediation = {
          action: "update_token",
          permissionKey: "d1",
          label: "Fix token inspection and retry",
        };
      } else {
        const token = await resolveStepToken();
        const d1 = await ensureCustomerD1(token, config.accountId, fetchImpl);
        if (!d1.ok || !d1.d1DatabaseId) {
          targetStep.status = "failed";
          targetStep.detail = d1.detail;
          const classified = classifyStepError("database", d1.detail);
          targetStep.errorCode = classified.errorCode;
          targetStep.remediation = classified.remediation;
          errorMessage = d1.detail;
        } else {
          resources.d1DatabaseId = d1.d1DatabaseId;
          const schema = await bootstrapCustomerD1Schema(
            token,
            config.accountId,
            d1.d1DatabaseId,
            fetchImpl,
          );
          if (!schema.ok) {
            targetStep.status = "failed";
            targetStep.detail = `${d1.d1DatabaseId}; schema error: ${schema.detail}`;
            const classified = classifyStepError("database", schema.detail);
            targetStep.errorCode = classified.errorCode;
            targetStep.remediation = classified.remediation;
            errorMessage = schema.detail;
          } else {
            resources.schemaVersion = schema.version;
            await env.DB.prepare(
              `UPDATE byoc_connections
                  SET d1_database_id = ?2, schema_version = ?3, updated_at = ?4
                WHERE workspace_id = ?1`,
            )
              .bind(workspaceId, d1.d1DatabaseId, schema.version, nowIso())
              .run()
              .catch(() => null);
            targetStep.status = d1.status;
            targetStep.detail = `${d1.d1DatabaseId} (${schema.detail})`;
          }
        }
      }
    } else if (stepId === "storage") {
      if (inspectFailed || !config.accountId) {
        targetStep.status = "skipped";
        targetStep.detail = "Skipped because token inspection did not succeed";
      } else {
        const token = await resolveStepToken();
        const r2 = await ensureCustomerR2(token, config.accountId, fetchImpl);
        resources.r2Ready = r2.r2Ready;
        if (r2.r2Ready) resources.r2Buckets = [R2_STORAGE_BUCKET];
        await env.DB.prepare(
          `UPDATE byoc_connections SET r2_ready = ?2, updated_at = ?3 WHERE workspace_id = ?1`,
        )
          .bind(workspaceId, r2.r2Ready ? 1 : 0, nowIso())
          .run()
          .catch(() => null);
        targetStep.status = r2.status;
        targetStep.detail = r2.detail;
      }
    } else if (stepId === "worker") {
      const d1DatabaseId = typeof resources.d1DatabaseId === "string" ? resources.d1DatabaseId : null;
      if (inspectFailed || !config.accountId || !d1DatabaseId) {
        targetStep.status = "blocked";
        targetStep.detail = "Skipped because D1 database provisioning did not succeed";
        targetStep.errorCode = "CLOUDFLARE_API";
        targetStep.remediation = {
          action: "retry_step",
          label: "Retry D1 database step first",
        };
      } else {
        const token = await resolveStepToken();
        const isEphemeral = config.storageMode === "EPHEMERAL";
        let existingPlainKey: string | null = null;
        if (!isEphemeral && !config.rotateAccessKey) {
          const existingConnKey = await env.DB.prepare(
            `SELECT encrypted_node_key FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
          )
            .bind(workspaceId)
            .first<{ encrypted_node_key: string | null }>()
            .catch(() => null);
          if (existingConnKey?.encrypted_node_key) {
            existingPlainKey = await decryptSecret(
              env,
              existingConnKey.encrypted_node_key,
              byocNodeKeyAad(workspaceId),
            ).catch(() => null);
          }
        }
        const generatedNewKey = !existingPlainKey;
        const ownerAccessKey = existingPlainKey ?? randomToken(24);
        const r2Ready = Boolean(resources.r2Ready);

        const deployOutcome = await deployWorkerBundleToCustomer(
          env,
          workspaceId,
          {
            apiToken: token,
            accountId: config.accountId,
            workerName: config.workerName,
            d1DatabaseId,
            attachR2: r2Ready,
            r2BucketName: R2_STORAGE_BUCKET,
            ownerAccessKey,
            isDataPlaneOwner: config.isDataPlaneOwner,
          },
          fetchImpl,
        );

        resources.workerUploaded = deployOutcome.scriptUploaded;
        resources.workerName = config.workerName;
        resources.workerVersion = deployOutcome.version;

        const workersDevUrl = await enableWorkersDevSubdomain(
          token,
          config.accountId,
          config.workerName,
          fetchImpl,
        ).catch(() => null);
        if (workersDevUrl) {
          resources.workersDevUrl = workersDevUrl;
        }

        const encryptedNodeKey = isEphemeral
          ? null
          : await encryptSecret(env, ownerAccessKey, byocNodeKeyAad(workspaceId));
        await env.DB.prepare(
          `UPDATE byoc_connections
              SET worker_name = COALESCE(worker_name, ?2),
                  workers_dev_url = COALESCE(?3, workers_dev_url),
                  encrypted_node_key = CASE WHEN ?4 = 1 THEN NULL ELSE COALESCE(?5, encrypted_node_key) END,
                  updated_at = ?6
            WHERE workspace_id = ?1`,
        )
          .bind(
            workspaceId,
            config.workerName,
            workersDevUrl,
            isEphemeral ? 1 : 0,
            encryptedNodeKey,
            nowIso(),
          )
          .run()
          .catch(() => null);

        if (config.zoneId && config.domainName) {
          await upsertByocDomain(env.DB, {
            workspaceId,
            cfZoneId: config.zoneId,
            name: config.domainName,
            zoneStatus: config.zoneStatus ?? "active",
            workerName: config.workerName,
            workersDevUrl,
          }).catch(() => null);
        }

        // Return oneTimeAccessKey ONCE in memory; never persist to resources_json or config_json.
        if (generatedNewKey || isEphemeral) {
          oneTimeAccessKey = ownerAccessKey;
        }

        targetStep.status = "created";
        targetStep.detail = workersDevUrl
          ? `v${deployOutcome.version} uploaded (${config.workerName}) -> ${workersDevUrl}`
          : `v${deployOutcome.version} uploaded (${config.workerName})`;
      }
    } else if (stepId === "domain") {
      const workerUploaded = resources.workerUploaded === true;
      if (!config.attachCustomDomain || !config.domainName || !config.zoneId || !config.accountId) {
        targetStep.status = "skipped";
        targetStep.detail = "Custom domain attachment disabled or no zone selected";
      } else if (!workerUploaded) {
        targetStep.status = "blocked";
        targetStep.detail = "Skipped because Worker upload did not succeed";
        targetStep.errorCode = "CLOUDFLARE_API";
        targetStep.remediation = {
          action: "retry_step",
          label: "Retry Worker deployment first",
        };
      } else {
        const token = await resolveStepToken();
        const client = createCloudflareClient({
          token,
          accountId: config.accountId,
          fetch: fetchImpl,
          maxRetries: 1,
        });
        const customHostname = resolveCustomHostname(config.domainName, config.customHostname);
        const encAccountId = encodeURIComponent(config.accountId);
        const workersDevUrl = typeof resources.workersDevUrl === "string" ? resources.workersDevUrl : null;
        const conflicts = await fetchCustomDomainConflicts(client, config.zoneId, customHostname);

        let alreadyAttachedToUs = false;
        if (conflicts.length > 0) {
          const domList = await cfRaw<Array<{ hostname?: string; service?: string }>>(
            token,
            "GET",
            `/accounts/${encAccountId}/workers/domains?hostname=${encodeURIComponent(customHostname)}`,
            undefined,
            fetchImpl,
          );
          if (domList.ok && Array.isArray(domList.result)) {
            alreadyAttachedToUs = domList.result.some(
              (d) =>
                normalizeHost(d.hostname) === customHostname &&
                (d.service ?? "").toLowerCase() === config.workerName.toLowerCase(),
            );
          }
        }

        if (conflicts.length > 0 && !alreadyAttachedToUs && !allowCustomDomainTakeover) {
          resources.customDomainConflicts = conflicts;
          targetStep.status = "blocked";
          const summary = conflicts.map((c) => `${c.type} ${c.content}`).join(", ");
          targetStep.detail = workersDevUrl
            ? `Conflicting DNS on ${customHostname} (${summary}); falling back to ${workersDevUrl}`
            : `Conflicting DNS on ${customHostname} (${summary}); enable custom domain takeover to replace`;
          targetStep.errorCode = "CLOUDFLARE_API";
          targetStep.remediation = {
            action: "retry_with_takeover",
            takeoverField: "allowCustomDomainTakeover",
            label: `Replace conflicting DNS on ${customHostname}`,
          };
        } else {
          if (conflicts.length > 0 && !alreadyAttachedToUs && allowCustomDomainTakeover) {
            await recordByocEvent(env.DB, {
              workspaceId,
              deploymentId,
              cfZoneId: config.zoneId,
              domainName: config.domainName,
              eventType: "custom_domain_takeover_backup",
              detail: { hostname: customHostname, deleted: conflicts },
            });
            for (const rec of conflicts) {
              if (rec.id) {
                await client.deleteDnsRecord(config.zoneId, rec.id);
              }
            }
          }

          const attachRes = await cfRaw<unknown>(
            token,
            "PUT",
            `/accounts/${encAccountId}/workers/domains`,
            {
              hostname: customHostname,
              service: config.workerName,
              zone_id: config.zoneId,
            },
            fetchImpl,
          );
          if (attachRes.ok) {
            const tlsStatus = await probeCustomDomainTls(customHostname, fetchImpl);
            resources.customDomain = customHostname;
            resources.tlsStatus = tlsStatus;
            // `resources_json` is merged with json_patch below so a missing key does not
            // remove a stale conflict list from an earlier blocked attempt. A null patch
            // explicitly deletes that key while preserving concurrent welcome-email claims.
            resources.customDomainConflicts = null;
            const now = nowIso();
            await env.DB.prepare(
              `UPDATE byoc_connections SET custom_domain = COALESCE(custom_domain, ?2), updated_at = ?3 WHERE workspace_id = ?1`,
            )
              .bind(workspaceId, customHostname, now)
              .run()
              .catch(() => null);
            await env.DB.prepare(
              `UPDATE fleet_nodes SET custom_domain = COALESCE(custom_domain, ?2), updated_at = ?3 WHERE workspace_id = ?1`,
            )
              .bind(workspaceId, customHostname, now)
              .run()
              .catch(() => null);
            await upsertByocDomain(env.DB, {
              workspaceId,
              cfZoneId: config.zoneId,
              name: config.domainName,
              zoneStatus: config.zoneStatus ?? "active",
              workerName: config.workerName,
              customDomain: customHostname,
              workersDevUrl,
              tlsStatus,
            }).catch(() => null);
            targetStep.status = alreadyAttachedToUs ? "existing" : "created";
            targetStep.detail =
              tlsStatus === "ACTIVE"
                ? `https://${customHostname} (TLS active)`
                : `https://${customHostname} (TLS provisioning)`;
          } else {
            const errText = attachRes.error ?? `Could not attach ${customHostname}`;
            targetStep.status = "blocked";
            targetStep.detail = workersDevUrl
              ? `Could not attach ${customHostname} (${errText}); falling back to ${workersDevUrl}`
              : errText;
            const classified = classifyStepError("domain", errText);
            targetStep.errorCode = classified.errorCode;
            targetStep.remediation = classified.remediation;
          }
        }
      }
    } else if (stepId === "routing") {
      const workerUploaded = resources.workerUploaded === true;
      if (!config.zoneId || !config.domainName || !config.accountId) {
        targetStep.status = "skipped";
        targetStep.detail = "No Cloudflare zone selected";
      } else if (!workerUploaded) {
        targetStep.status = "blocked";
        targetStep.detail = "Skipped because Worker upload did not succeed";
        targetStep.errorCode = "CLOUDFLARE_API";
        targetStep.remediation = {
          action: "retry_step",
          label: "Retry Worker deployment first",
        };
      } else {
        const token = await resolveStepToken();
        const client = createCloudflareClient({
          token,
          accountId: config.accountId,
          fetch: fetchImpl,
          maxRetries: 1,
        });
        const sameHost = Boolean(config.isDataPlaneOwner && isSameHostAccount(env, config.accountId));
        const hostDomain = sameHost ? await getDomainByZoneId(env.DB, config.zoneId) : null;

        const receiving = await configureZoneReceiving(env, client, {
          workspaceId,
          deploymentId,
          zoneId: config.zoneId,
          domainName: config.domainName,
          zoneStatus: config.zoneStatus ?? "active",
          zoneType: config.zoneType ?? "full",
          workerName: config.workerName,
          allowTakeover,
          hostDomainId: hostDomain?.id ?? null,
        });
        if (receiving.backedUpMxCount !== undefined) {
          resources.backedUpMxCount = receiving.backedUpMxCount;
        }

        const primaryAlias = `${config.primaryLocal}@${normalizeHost(config.domainName)}`;
        const routingOk = receiving.status === "created" || receiving.status === "existing";
        if (routingOk) {
          if (hostDomain) {
            const existingAlias = await env.DB.prepare(
              `SELECT address FROM aliases WHERE domain_id = ?1 AND status = 'ACTIVE' LIMIT 1`,
            )
              .bind(hostDomain.id)
              .first<{ address: string }>();
            if (!existingAlias) {
              await createAlias(env.DB, {
                domainId: hostDomain.id,
                domainName: hostDomain.name,
                localPart: config.primaryLocal,
                label: "Primary",
              }).catch(() => null);
            }
          }
          const d1DatabaseId = typeof resources.d1DatabaseId === "string" ? resources.d1DatabaseId : null;
          if (d1DatabaseId) {
            const resolved = await getEffectiveWorkspaceEntitlements(env, workspaceId);
            // Provisioning has no Actor object, but this flag was authenticated by the route.
            // Preserve the operator exemption for self-hosted workspaces instead of seeding a
            // five-alias FREE quota into an operator-owned customer database.
            const aliasLimit =
              config.isDataPlaneOwner && resolved.mode === "SELF_HOSTED"
                ? SELF_HOSTED_OPERATOR_ENTITLEMENTS.aliasesLimit
                : resolved.entitlements.aliasesLimit;
            await seedCustomerD1Alias(token, config.accountId, d1DatabaseId, primaryAlias, aliasLimit, fetchImpl);
          }
          resources.primaryAlias = primaryAlias;
          await env.DB.prepare(
            `UPDATE byoc_connections
                SET zone_id = COALESCE(zone_id, ?2),
                    primary_domain = COALESCE(primary_domain, ?3),
                    primary_alias = COALESCE(primary_alias, ?4),
                    updated_at = ?5
              WHERE workspace_id = ?1`,
          )
            .bind(workspaceId, config.zoneId, normalizeHost(config.domainName), primaryAlias, nowIso())
            .run()
            .catch(() => null);
        }

        const mailStatus = routingOk
          ? "READY"
          : receiving.status === "blocked"
            ? "CONFLICT"
            : "FAILED";
        await upsertByocDomain(env.DB, {
          workspaceId,
          cfZoneId: config.zoneId,
          name: config.domainName,
          zoneStatus: config.zoneStatus ?? "active",
          workerName: config.workerName,
          customDomain: typeof resources.customDomain === "string" ? resources.customDomain : null,
          workersDevUrl: typeof resources.workersDevUrl === "string" ? resources.workersDevUrl : null,
          mailStatus,
          primaryAlias: routingOk ? primaryAlias : null,
        }).catch(() => null);

        targetStep.status = receiving.status;
        targetStep.detail = routingOk ? `${receiving.detail}; alias ${primaryAlias}` : receiving.detail;
        if (receiving.status === "blocked") {
          targetStep.errorCode = "MX_CONFLICT";
          targetStep.remediation = {
            action: "retry_with_takeover",
            takeoverField: "allowTakeover",
            label: "Confirm MX & Catch-All takeover",
          };
        } else if (receiving.status === "failed") {
          const classified = classifyStepError("routing", receiving.detail);
          targetStep.errorCode = classified.errorCode;
          targetStep.remediation = classified.remediation;
        }
      }
    } else if (stepId === "sending") {
      if (inspectFailed || !config.enableSending || !config.zoneId || !config.domainName || !config.accountId) {
        targetStep.status = "skipped";
        targetStep.detail = "Email Sending disabled or no zone selected";
      } else {
        const token = await resolveStepToken();
        const client = createCloudflareClient({
          token,
          accountId: config.accountId,
          fetch: fetchImpl,
          maxRetries: 1,
        });
        const sameHost = Boolean(config.isDataPlaneOwner && isSameHostAccount(env, config.accountId));
        const hostDomain = sameHost ? await getDomainByZoneId(env.DB, config.zoneId) : null;

        const sending = await configureZoneSending(env, client, {
          token,
          accountId: config.accountId,
          zoneId: config.zoneId,
          domainName: config.domainName,
          hostDomainId: hostDomain?.id ?? null,
          fetchImpl,
        });
        if (sending.sendingDomain) resources.sendingDomain = sending.sendingDomain;
        resources.sendingStatus = sending.sendingStatus;
        if (sending.recipientMode !== "unknown") resources.recipientMode = sending.recipientMode;
        if (sending.sendingQuotaDaily !== null) resources.sendingQuotaDaily = sending.sendingQuotaDaily;

        await env.DB.prepare(
          `UPDATE byoc_connections
              SET sending_domain = COALESCE(?2, sending_domain),
                  sending_status = COALESCE(?3, sending_status),
                  recipient_mode = COALESCE(?4, recipient_mode),
                  sending_quota_daily = COALESCE(?5, sending_quota_daily),
                  updated_at = ?6
            WHERE workspace_id = ?1`,
        )
          .bind(
            workspaceId,
            sending.sendingDomain,
            sending.sendingStatus === "UNAVAILABLE" ? null : sending.sendingStatus,
            sending.recipientMode === "unknown" ? null : sending.recipientMode,
            sending.sendingQuotaDaily,
            nowIso(),
          )
          .run()
          .catch(() => null);

        await upsertByocDomain(env.DB, {
          workspaceId,
          cfZoneId: config.zoneId,
          name: config.domainName,
          zoneStatus: config.zoneStatus ?? "active",
          workerName: config.workerName,
          sendingDomain: sending.sendingDomain,
          sendingStatus: sending.sendingStatus,
        }).catch(() => null);

        targetStep.status = sending.status;
        targetStep.detail = sending.detail;
        if (sending.status === "blocked") {
          targetStep.errorCode = "DMARC_CONFLICT";
          targetStep.remediation = {
            action: "heal_dmarc",
            label: "Auto-heal DMARC DNS record and retry",
          };
        } else if (sending.sendingStatus === "UNAVAILABLE") {
          targetStep.errorCode = "SENDING_UNAVAILABLE";
          targetStep.remediation = {
            action: "update_token",
            permissionKey: "email_sending",
            label: "Grant Email Sending permission or enable it in Cloudflare",
          };
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Step execution failed";
    targetStep.status = "failed";
    targetStep.detail = msg;
    const classified = classifyStepError(stepId, msg);
    targetStep.errorCode = classified.errorCode;
    targetStep.remediation = classified.remediation;
    errorMessage = msg;
    if (err instanceof AppError && (err.status === 402 || (err.status === 403 && stepId === "inspect"))) {
      fatalError = err;
    }
  }

  // When a retried step succeeds, unblock downstream steps that were previously blocked on it
  // so the resumable loop completes worker -> domain -> routing -> sending cleanly.
  const finalStepStatus = targetStep.status as ByocProvisionStep["status"];
  const stepSucceeded =
    finalStepStatus === "ok" ||
    finalStepStatus === "created" ||
    finalStepStatus === "existing" ||
    finalStepStatus === "skipped";
  if (opts.retryStepId && stepSucceeded && !fatalError) {
    for (let i = targetIdx + 1; i < steps.length; i += 1) {
      const downstream = steps[i]!;
      if (downstream.status === "blocked") {
        downstream.status = "pending";
        downstream.detail = "";
        delete downstream.errorCode;
        delete downstream.remediation;
      }
    }
  }

  const nextPending = steps.find((s) => s.status === "pending");
  const done = !nextPending || Boolean(fatalError);

  const finalStatus: ByocDeploymentView["status"] = fatalError
    ? "FAILED"
    : done
      ? computeFinalDeploymentStatus(steps)
      : "RUNNING";

  if (finalStatus === "SUCCEEDED" && config.welcomeRecipient && !resources.welcomeEmailAttempted) {
    const routingStep = steps.find((s) => s.id === "routing");
    const routingSucceeded = routingStep?.status === "created" || routingStep?.status === "existing";
    const resolvedDomain =
      (typeof resources.domain === "string" ? resources.domain : null) ?? config.domainName;
    const resolvedAlias = resources.primaryAlias;
    const customDomain = typeof resources.customDomain === "string" ? resources.customDomain : null;
    const workersDevUrl = typeof resources.workersDevUrl === "string" ? resources.workersDevUrl : null;
    const mailboxUrl = customDomain ? `https://${customDomain}` : workersDevUrl ?? null;

    if (routingSucceeded && resolvedAlias === config.welcomeRecipient && resolvedDomain && config.zoneStatus === "active") {
      // Claim before the external side effect. A retry or a concurrent final-step request
      // must observe the durable marker even if the process dies after dispatch.
      const claim = await env.DB.prepare(
        `UPDATE byoc_deployments
            SET resources_json = json_set(COALESCE(resources_json, '{}'), '$.welcomeEmailAttempted', 1),
                updated_at = ?2
          WHERE id = ?1 AND status = 'RUNNING' AND current_step = ?3
            AND COALESCE(json_extract(resources_json, '$.welcomeEmailAttempted'), 0) <> 1
          RETURNING id`,
      )
        .bind(deploymentId, nowIso(), stepId)
        .first<{ id: string }>();
      if (claim) {
        resources.welcomeEmailAttempted = true;
        const testSent = await sendByocWelcomeTestEmail(env, {
          to: resolvedAlias,
          domainName: resolvedDomain,
          mailboxUrl,
          lang: config.lang,
        }).catch(() => false);
        resources.welcomeEmailSent = testSent;
      }
    }
  }
  const now = nowIso();
  const effectiveAccountId = config.accountId ?? row.cf_account_id;

  const saved = await env.DB.prepare(
    `UPDATE byoc_deployments
        SET cf_account_id = ?2,
            target_zone_id = COALESCE(?3, target_zone_id),
            target_domain = COALESCE(?4, target_domain),
            status = ?5,
            current_step = ?6,
            total_steps = ?7,
            steps_json = ?8,
            resources_json = json_patch(COALESCE(resources_json, '{}'), ?9),
            config_json = ?10,
            error_message = ?11,
            updated_at = ?12,
            finished_at = CASE WHEN ?13 = 1 THEN ?12 ELSE NULL END
      WHERE id = ?1 AND status = 'RUNNING' AND current_step = ?14 RETURNING id`,
  )
    .bind(
      deploymentId,
      effectiveAccountId,
      config.zoneId,
      config.domainName,
      finalStatus,
      done ? null : nextPending!.id,
      steps.length,
      JSON.stringify(steps),
      JSON.stringify(resources),
      JSON.stringify(config),
      errorMessage ? errorMessage.slice(0, 500) : null,
      now,
      done ? 1 : 0,
      stepId,
    )
    .first();
  if (!saved) throw new AppError(409, "DEPLOYMENT_CHANGED", "Deployment is no longer active.");

  if (fatalError) {
    throw fatalError;
  }

  const updatedView: ByocDeploymentView = {
    id: deploymentId,
    cfAccountId: effectiveAccountId,
    status: finalStatus,
    currentStep: done ? null : nextPending!.id,
    totalSteps: steps.length,
    steps,
    resources,
    errorMessage,
    createdAt: row.started_at,
    updatedAt: now,
    completedAt: done ? now : null,
  };

  return {
    ...updatedView,
    done,
    ...(oneTimeAccessKey ? { oneTimeAccessKey } : {}),
    ...(done ? { result: buildExpressResultFromView(updatedView, config, { oneTimeAccessKey }) } : {}),
  };
}

export async function expressSetupCustomerByoc(
  env: Env,
  workspaceId: string,
  input: ByocExpressSetupInput & {
    isDataPlaneOwner?: boolean;
    actorEmailVerified?: boolean;
    enforceDomainLimit?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocExpressSetupResult> {
  const startedAtMs = Date.now();
  const now = nowIso();

  const deploymentId = await reserveDeployment(env.DB, workspaceId, input.accountId, input.zoneId);
  try {
    const rawToken = input.apiToken?.trim() ?? "";
    let existingSummary = await getByocConnectionSummary(env.DB, workspaceId);
    let preInspected: ByocDeploymentConfig["preInspected"] = null;

    if (input.resumable && rawToken) {
      // Store encrypted token (MANAGED) or account/zone metadata only (EPHEMERAL) before returning
      // because config_json must never contain a raw API token.
      const connected = await connectCustomerCloudflare(
        env,
        workspaceId,
        {
          apiToken: rawToken,
          accountId: input.accountId?.trim() || undefined,
          storageMode: input.storageMode,
          isDataPlaneOwner: input.isDataPlaneOwner,
        },
        fetchImpl,
      );
      if (connected.saved === false && (connected.missingRequired?.length ?? 0) > 0) {
        throw badRequest(
          `Cloudflare API token is missing required permissions: ${connected.missingRequired!.join(", ")}.`,
          { missingRequired: connected.missingRequired },
        );
      }
      existingSummary = connected;
      if (connected.cfAccountId) {
        preInspected = {
          accountId: connected.cfAccountId,
          accountName: connected.cfAccountName,
          zones: connected.zones,
          missingRequired: connected.missingRequired ?? [],
        };
      }
    } else if (!rawToken) {
      if (!existingSummary.connected) {
        throw badRequest("Paste your Cloudflare API token to launch the 60-second automatic setup.");
      }
      const storedToken = await getValidByocToken(env, workspaceId, fetchImpl);
      if (!storedToken) {
        throw badRequest(
          "Re-enter your Cloudflare API token because this connection runs in zero-retention mode.",
        );
      }
    }

    const chosenZone =
      (input.zoneId
        ? existingSummary.zones.find((z) => z.id === input.zoneId)
        : existingSummary.zones.find((z) => z.status === "active") ?? existingSummary.zones[0]) ?? null;

    if (input.enforceDomainLimit && chosenZone) {
      await reserveWorkspaceDomain(env, workspaceId, chosenZone.id, null);
    }

    const customHostnameInput = input.customHostname?.trim()
      ? chosenZone?.name
        ? resolveCustomHostname(chosenZone.name, input.customHostname)
        : input.customHostname.trim().toLowerCase().replace(/\.+$/, "")
      : null;
    const workerName = input.workerName?.trim() || "mail-vault";
    const localPart =
      (input.primaryLocal ?? "hello").toLowerCase().replace(/[^a-z0-9._-]/g, "") || "hello";
    const storageMode: ByocStorageMode =
      input.storageMode === "EPHEMERAL" ? "EPHEMERAL" : "MANAGED";
    const initialAccountId =
      input.accountId?.trim() || existingSummary.cfAccountId || null;

    const config: ByocDeploymentConfig = {
      accountId: initialAccountId,
      zoneId: chosenZone?.id ?? input.zoneId ?? null,
      domainName: chosenZone?.name ?? null,
      zoneStatus: chosenZone?.status ?? null,
      zoneType: chosenZone?.type ?? "full",
      primaryLocal: localPart,
      customHostname: customHostnameInput,
      lang: input.lang,
      enforceDomainLimit: Boolean(input.enforceDomainLimit),
      preInspected,
      storageMode,
      workerName,
      attachCustomDomain: input.attachCustomDomain !== false,
      allowTakeover: Boolean(input.allowTakeover),
      allowCustomDomainTakeover: Boolean(input.allowCustomDomainTakeover),
      welcomeRecipient:
        input.sendTestEmail === true &&
        input.actorEmailVerified === true &&
        chosenZone?.status === "active"
        ? `${localPart}@${normalizeHost(chosenZone.name)}`
        : null,
      enableSending: input.enableSending !== false,
      rotateAccessKey: Boolean(input.rotateAccessKey),
      isDataPlaneOwner: Boolean(input.isDataPlaneOwner),
    };

    const initialSteps = createInitialExpressSteps(config.domainName, config.customHostname);
    const initialResources: Record<string, unknown> = {
      ...(initialAccountId ? { accountId: initialAccountId } : {}),
      ...(config.zoneId ? { zoneId: config.zoneId } : {}),
      ...(config.domainName ? { domain: config.domainName } : {}),
    };

    const prepared = await env.DB.prepare(
      `UPDATE byoc_deployments SET cf_account_id=?2, target_zone_id=?3, target_domain=?4,
          current_step='inspect', total_steps=?5, steps_json=?6, resources_json=?7, config_json=?8, updated_at=?9
       WHERE id=?1 AND status='RUNNING' RETURNING id`,
    )
      .bind(
        deploymentId,
        initialAccountId ?? "pending",
        config.zoneId,
        config.domainName,
        EXPRESS_STEP_DEFS.length,
        JSON.stringify(initialSteps),
        JSON.stringify(initialResources),
        JSON.stringify(config),
        nowIso(),
      )
      .first();
    if (!prepared) throw badRequest("Deployment is no longer active.");

    if (input.resumable) {
      const view: ByocDeploymentView = {
        id: deploymentId,
        cfAccountId: initialAccountId ?? "pending",
        status: "RUNNING",
        currentStep: "inspect",
        totalSteps: EXPRESS_STEP_DEFS.length,
        steps: initialSteps,
        resources: initialResources,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      return buildExpressResultFromView(view, config, { durationMs: Date.now() - startedAtMs });
    }

    let capturedOneTimeKey: string | null = null;
    let lastView: ByocDeploymentView | null = null;

    for (let i = 0; i < EXPRESS_STEP_DEFS.length; i += 1) {
      const stepOutcome = await runByocDeploymentStep(
        env,
        workspaceId,
        deploymentId,
        { ...(rawToken ? { apiToken: rawToken } : {}) },
        fetchImpl,
      );
      if (stepOutcome.oneTimeAccessKey) {
        capturedOneTimeKey = stepOutcome.oneTimeAccessKey;
      }
      lastView = stepOutcome;
      if (stepOutcome.done) break;
    }

    const finalView = lastView ?? (await getByocDeployment(env.DB, workspaceId, deploymentId));
    const latestRow = await env.DB.prepare(
      `SELECT config_json FROM byoc_deployments WHERE id = ?1 LIMIT 1`,
    )
      .bind(deploymentId)
      .first<{ config_json: string | null }>();
    const latestCfg = { ...config, ...parseJsonSafe<Partial<ByocDeploymentConfig>>(latestRow?.config_json, {}) };
    const result = buildExpressResultFromView(finalView, latestCfg, {
      durationMs: Date.now() - startedAtMs,
      oneTimeAccessKey: capturedOneTimeKey,
    });

    return result;
  } catch (err) {
    await markDeploymentFailed(env.DB, deploymentId, err);
    throw err;
  }
}

// --- Unified BYOC Deliverability Grader, Drift Detection & 1-Click Auto-Heal ---

const CLOUDFLARE_DEFAULT_MX = [
  { content: "route1.mx.cloudflare.net", priority: 86 },
  { content: "route2.mx.cloudflare.net", priority: 62 },
  { content: "route3.mx.cloudflare.net", priority: 17 },
] as const;

async function resolveByocDomainTarget(
  db: D1Database,
  workspaceId: string,
  zoneIdOrId: string,
): Promise<{
  zoneId: string;
  domain: string;
  accountId: string;
  workerName: string;
  customDomain: string | null;
  workersDevUrl: string | null;
  sendingDomain: string | null;
  sendingStatus: string;
  zoneStatus: string;
}> {
  const conn = await db
    .prepare(
      `SELECT cf_account_id, zone_id, primary_domain, worker_name, custom_domain, workers_dev_url,
              sending_domain, sending_status
         FROM byoc_connections
        WHERE workspace_id = ?1
        LIMIT 1`,
    )
    .bind(workspaceId)
    .first<{
      cf_account_id: string;
      zone_id: string | null;
      primary_domain: string | null;
      worker_name: string | null;
      custom_domain: string | null;
      workers_dev_url: string | null;
      sending_domain: string | null;
      sending_status: string | null;
    }>();

  if (!conn?.cf_account_id) {
    throw badRequest("Connect a Cloudflare account first.");
  }

  const domRow = await db
    .prepare(
      `SELECT cf_zone_id, name, zone_status, worker_name, custom_domain, workers_dev_url,
              sending_domain, sending_status
         FROM byoc_domains
        WHERE workspace_id = ?1 AND (cf_zone_id = ?2 OR id = ?2)
        LIMIT 1`,
    )
    .bind(workspaceId, zoneIdOrId)
    .first<{
      cf_zone_id: string;
      name: string;
      zone_status: string;
      worker_name: string;
      custom_domain: string | null;
      workers_dev_url: string | null;
      sending_domain: string | null;
      sending_status: string;
    }>();

  if (domRow) {
    return {
      zoneId: domRow.cf_zone_id,
      domain: normalizeHost(domRow.name),
      accountId: conn.cf_account_id,
      workerName: domRow.worker_name || conn.worker_name || "mail-vault",
      customDomain: domRow.custom_domain ?? conn.custom_domain ?? null,
      workersDevUrl: domRow.workers_dev_url ?? conn.workers_dev_url ?? null,
      sendingDomain: domRow.sending_domain ?? null,
      sendingStatus: domRow.sending_status || "UNCONFIGURED",
      zoneStatus: domRow.zone_status || "active",
    };
  }

  if (conn.zone_id && conn.primary_domain && conn.zone_id === zoneIdOrId) {
    return {
      zoneId: conn.zone_id,
      domain: normalizeHost(conn.primary_domain),
      accountId: conn.cf_account_id,
      workerName: conn.worker_name || "mail-vault",
      customDomain: conn.custom_domain ?? null,
      workersDevUrl: conn.workers_dev_url ?? null,
      sendingDomain: conn.sending_domain ?? null,
      sendingStatus: conn.sending_status || "UNCONFIGURED",
      zoneStatus: "active",
    };
  }

  throw notFound("BYOC domain not found in this workspace.");
}

export async function enableByocDeliveryEvents(env:Env,workspaceId:string,zoneId:string,fetchImpl:typeof fetch=fetch) {
  const t = await resolveByocDomainTarget(env.DB,workspaceId,zoneId);
  if (!env.CF_ACCOUNT_ID || isSameHostAccount(env,t.accountId)) throw forbidden("A separate customer account is required.");
  const domain = t.sendingDomain?.toLowerCase();
  if (!domain || !(domain === t.domain || domain.endsWith("." + t.domain)) || !["ENABLED","READY"].includes(t.sendingStatus))
    throw badRequest("Enable sending for this domain first.");
  const node = await env.DB.prepare(`SELECT n.id FROM fleet_nodes n JOIN byoc_domains d ON d.workspace_id=n.workspace_id
    JOIN byoc_connections c ON d.byoc_connection_id=c.id AND c.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.cf_account_id=? AND n.worker_name=? AND n.current_version=?
      AND n.rollout_status='HEALTHY' AND d.cf_zone_id=? AND c.status='CONNECTED'`)
    .bind(workspaceId,t.accountId,t.workerName,SOVEREIGN_WORKER_VERSION,t.zoneId).first();
  if (!node) throw new AppError(409,"UPDATE_WORKER","Upgrade the connected Sovereign Worker first.");
  const token = await getValidByocToken(env,workspaceId,fetchImpl);
  if (!token) throw badRequest("A managed customer token is required.");
  const client = createCloudflareClient({token,accountId:t.accountId,fetch:fetchImpl,maxRetries:0});
  const zone = await client.getZone!(t.zoneId);
  if (zone.account?.id !== t.accountId || zone.id!==t.zoneId || zone.name.toLowerCase()!==t.domain ||
      zone.status!=="active") throw forbidden("Verify the customer account and active zone.");
  const root = `/accounts/${encodeURIComponent(t.accountId)}`;
  const unavailable = () => new AppError(424,"DELIVERY_CONFIG","Check Queues and Event Subscriptions permissions and retry.");
  const conflict = () => new AppError(409,"DELIVERY_CONFLICT","Existing queue or subscription differs. No takeover performed.");
  const name = `mv-${t.workerName}-delivery`;
  const subscriptions: CfEventSubscription[] = [];
  for (let page=1; ; page++) {
    const res = await cfRaw<CfEventSubscription[]>(token,"GET",root+`/event_subscriptions/subscriptions?page=${page}&per_page=50`,undefined,fetchImpl);
    if (!res.ok || !Array.isArray(res.result)) throw unavailable();
    subscriptions.push(...res.result);
    if (page >= (res.resultInfo?.total_pages ?? 1)) break;
    if (page>=20) throw unavailable();
  }
  const matches = subscriptions.filter(s=>s.source?.type==="email.sending" &&
    s.source.zone_id===t.zoneId && s.source.domain?.toLowerCase()===domain);
  const existing = matches[0];
  const list = await cfRaw<CfQueueSummary[]>(token,"GET",root+"/queues?name="+encodeURIComponent(name),undefined,fetchImpl);
  if (!list.ok || !Array.isArray(list.result)) throw unavailable();
  let queue = list.result.find(q=>q.queue_name===name);
  if (existing && (!queue || matches.length!==1 || existing.enabled!==true || existing.destination?.type!=="queues.queue"
      || existing.destination.queue_id!==queue.queue_id || !DEFAULT_DELIVERY_EVENTS.every(e=>existing.events?.includes(e)))) throw conflict();
  if (!queue) {
    const res = await cfRaw<CfQueueSummary>(token,"POST",root+"/queues",{queue_name:name},fetchImpl);
    if (!res.ok || res.result?.queue_name!==name) throw unavailable();
    queue=res.result;
  }
  if (!queue.queue_id) throw unavailable();
  const path = root+`/queues/${encodeURIComponent(queue.queue_id)}/consumers`;
  const consumers = await cfRaw<{type:string;script_name?:string;environment_name?:string}[]>(token,"GET",path,undefined,fetchImpl);
  if (!consumers.ok || !Array.isArray(consumers.result)) throw unavailable();
  if (consumers.result.length===0) {
    const created = await cfRaw(token,"POST",path,{type:"worker",script_name:t.workerName,environment_name:"",
      settings:{batch_size:20,max_retries:5}},fetchImpl);
    if (!created.ok) throw unavailable();
  } else if (consumers.result.length!==1 || consumers.result.some(c=>c.type!=="worker" ||
      c.script_name!==t.workerName || (c.environment_name && c.environment_name!=="production"))) throw conflict();
  const sub = existing ?? await client.createEventSubscription!(t.accountId,{
    name:`mailvault-${t.zoneId}`,zoneId:t.zoneId,domain,queueId:queue.queue_id,
  });
  if (!sub?.id || sub.enabled!==true || sub.destination?.queue_id!==queue.queue_id ||
      sub.source?.zone_id!==t.zoneId || sub.source.domain!==domain ||
      !DEFAULT_DELIVERY_EVENTS.every(e=>sub.events?.includes(e))) throw unavailable();
  const saved = await env.DB.prepare(`UPDATE byoc_domains SET event_subscription_id=?,updated_at=?
    WHERE workspace_id=? AND cf_zone_id=? AND sending_domain=? RETURNING id`)
    .bind(sub.id,nowIso(),workspaceId,t.zoneId,domain).first();
  if (!saved) throw conflict();
  return {subscriptionId:sub.id,queue:name};
}

export async function auditByocDomainDeliverability(
  env: Env,
  workspaceId: string,
  zoneIdOrId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ByocDeliverabilityResult> {
  const target = await resolveByocDomainTarget(env.DB, workspaceId, zoneIdOrId);
  const token = await getValidByocToken(env, workspaceId, fetchImpl);
  if (!token) {
    throw badRequest("No stored Cloudflare token available to audit deliverability.");
  }

  const client = createCloudflareClient({
    token,
    accountId: target.accountId,
    fetch: fetchImpl,
    maxRetries: 1,
  });
  const encZoneId = encodeURIComponent(target.zoneId);
  const encAccountId = encodeURIComponent(target.accountId);

  const [dnsRecords, routingSettingsRes, catchAll, sendingDomains, workerDomainsRes, tlsStatus] =
    await Promise.all([
      client.listDnsRecords(target.zoneId).catch(() => [] as CfDnsRecord[]),
      cfRaw<{ enabled?: boolean }>(
        token,
        "GET",
        `/zones/${encZoneId}/email/routing`,
        undefined,
        fetchImpl,
      ),
      client.getCatchAll(target.zoneId).catch(() => null),
      client.listSendingDomains(target.zoneId).catch(() => []),
      cfRaw<Array<{ hostname?: string; service?: string }>>(
        token,
        "GET",
        `/accounts/${encAccountId}/workers/domains?zone_id=${encZoneId}`,
        undefined,
        fetchImpl,
      ),
      target.customDomain
        ? probeCustomDomainTls(target.customDomain, fetchImpl)
        : Promise.resolve<"UNCONFIGURED">("UNCONFIGURED"),
    ]);

  const sendingDomainsList = Array.isArray(sendingDomains) ? sendingDomains : [];
  const enabledSending = sendingDomainsList.find((s) => s.enabled) ?? null;
  const effectiveSendingDomain = enabledSending?.name ?? target.sendingDomain;
  const effectiveSendingStatus = enabledSending ? "ENABLED" : target.sendingStatus;

  const report = assessEmailAuthAlignment({
    domain: target.domain,
    sendingVia: effectiveSendingDomain,
    records: dnsRecords.map((r) => ({
      type: r.type,
      name: r.name,
      content: r.content,
      priority: r.priority ?? null,
    })),
  });

  const catchAllActive = Boolean(
    catchAll?.enabled &&
      catchAll.actions?.some(
        (a) =>
          a.type === "worker" &&
          (a.value ?? []).some((v) => v.toLowerCase() === target.workerName.toLowerCase()),
      ),
  );
  const routingEnabled = routingSettingsRes.ok
    ? Boolean(routingSettingsRes.result?.enabled)
    : catchAllActive || dnsRecords.some((r) => r.type.toUpperCase() === "MX" && isCloudflareRoutingMx(r.content));

  const workerDomains = workerDomainsRes.ok && Array.isArray(workerDomainsRes.result) ? workerDomainsRes.result : [];
  const hasMtaStsTxt = dnsRecords.some(
    (r) =>
      r.type.toUpperCase() === "TXT" &&
      normalizeHost(r.name) === `_mta-sts.${target.domain}` &&
      /^"?v=STSv1\b/i.test((r.content ?? "").trim()),
  );
  const hasMtaStsDomain = workerDomains.some(
    (d) =>
      normalizeHost(d.hostname) === `mta-sts.${target.domain}` &&
      (d.service ?? "").toLowerCase() === target.workerName.toLowerCase(),
  );
  const mtaStsActive = hasMtaStsTxt && hasMtaStsDomain;

  const driftItems: DeliverabilityDriftItem[] = [];
  for (const check of report.checks) {
    if (check.status === "fail" || check.status === "warn") {
      driftItems.push({
        id: check.id,
        severity: check.status,
        summary: check.summary,
        ...(check.recommendation ? { recommendation: check.recommendation } : {}),
      });
    }
  }
  if (!routingEnabled) {
    driftItems.push({
      id: "email_routing",
      severity: "fail",
      summary: "Cloudflare Email Routing is disabled on this zone.",
      recommendation: "Run 1-Click Auto-Heal to enable Email Routing.",
    });
  }
  if (!catchAllActive) {
    driftItems.push({
      id: "catch_all",
      severity: "fail",
      summary: `Email Routing catch-all is not forwarding to Worker '${target.workerName}'.`,
      recommendation: `Run 1-Click Auto-Heal to point catch-all to '${target.workerName}'.`,
    });
  }
  if (!target.customDomain) {
    driftItems.push({
      id: "custom_domain",
      severity: "warn",
      summary: `Custom mailbox domain mail.${target.domain} is not attached.`,
      recommendation: `Attach mail.${target.domain} to Worker '${target.workerName}'.`,
    });
  } else if (tlsStatus !== "ACTIVE") {
    driftItems.push({
      id: "tls",
      severity: "warn",
      summary: `Custom domain https://${target.customDomain} TLS status is ${tlsStatus}.`,
      recommendation: "Wait for Cloudflare edge TLS issuance or re-run Auto-Heal.",
    });
  }
  if (!mtaStsActive) {
    driftItems.push({
      id: "mta_sts",
      severity: "warn",
      summary: hasMtaStsTxt
        ? `mta-sts.${target.domain} Workers Custom Domain is not bound to '${target.workerName}'.`
        : `_mta-sts.${target.domain} TXT policy and mta-sts.${target.domain} host are not fully active.`,
      recommendation: "Run 1-Click Auto-Heal to publish _mta-sts TXT and bind mta-sts.<domain>.",
    });
  }

  return {
    domain: target.domain,
    zoneId: target.zoneId,
    sendingIdentity: report.sendingIdentity,
    score: report.score,
    grade: report.grade,
    spfLookups: report.spfLookups,
    dmarcPolicy: report.dmarcPolicy,
    checks: report.checks,
    recommendations: report.recommendations,
    driftItems,
    tlsStatus,
    routingEnabled,
    catchAllActive,
    sendingStatus: effectiveSendingStatus,
    mtaStsActive,
  };
}

export async function healByocDomain(
  env: Env,
  workspaceId: string,
  zoneIdOrId: string,
  opts: { allowTakeover?: boolean } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ByocHealResult> {
  const target = await resolveByocDomainTarget(env.DB, workspaceId, zoneIdOrId);
  const token = await getValidByocToken(env, workspaceId, fetchImpl);
  if (!token) {
    throw badRequest("No stored Cloudflare token available to heal this domain.");
  }

  const client = createCloudflareClient({
    token,
    accountId: target.accountId,
    fetch: fetchImpl,
    maxRetries: 1,
  });
  const encAccountId = encodeURIComponent(target.accountId);
  const encZoneId = encodeURIComponent(target.zoneId);
  const repaired: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  // Enabling Email Routing can itself change MX. Read both before any mutation.
  const [priorMx, catchAll] = await Promise.all([
    client.listDnsRecords(target.zoneId, "MX", target.domain),
    client.getCatchAll(target.zoneId),
  ]);
  const foreign = priorMx.filter(r => r.type === "MX" && isApexDnsRecord(r.name, target.domain)
    && !isCloudflareRoutingMx(r.content));
  const action = catchAll?.actions?.[0];
  const catchAllOurs = catchAll?.enabled && action?.type === "worker" &&
    action.value?.[0]?.toLowerCase() === target.workerName.toLowerCase();
  const conflict = catchAll && catchAll.enabled !== false && action && action.type !== "drop" && !catchAllOurs;
  if (foreign.length || conflict) {
    if (!opts.allowTakeover)
      throw new AppError(409, "ROUTING_CONFLICT", "Review existing MX and catch-all routing before takeover.");
    await recordByocEvent(env.DB, {
      workspaceId, cfZoneId: target.zoneId, domainName: target.domain,
      eventType: "heal_routing_backup", detail: { mx: foreign, catchAll },
    });
  }

  try {
    await client.enableEmailRouting(target.zoneId);
  } catch (err) {
    if (!(err instanceof Error && /already enabled/i.test(err.message))) throw err;
  }
  if (!catchAllOurs) {
    await client.setCatchAllWorker(target.zoneId, target.workerName);
    repaired.push("email_routing_catch_all");
  } else {
    skipped.push("email_routing_catch_all");
  }
  const allRecords = await client.listDnsRecords(target.zoneId);

  // 2. Ensure Cloudflare MX records are present (preserve foreign MX unless allowTakeover is set)
  try {
    const apexMx = allRecords.filter(
      (r) => r.type.toUpperCase() === "MX" && isApexDnsRecord(r.name, target.domain),
    );
    const cfMxSet = new Set(
      apexMx
        .filter((r) => isCloudflareRoutingMx(r.content))
        .map((r) => normalizeHost(r.content)),
    );
    const foreignMx = apexMx.filter((r) => !isCloudflareRoutingMx(r.content));

    if (foreignMx.length > 0 && !opts.allowTakeover) {
      skipped.push("mx_foreign_preserved");
    } else {
      let createdAnyMx = false;
      for (const mx of CLOUDFLARE_DEFAULT_MX) {
        if (!cfMxSet.has(mx.content)) {
          await client.createDnsRecord(target.zoneId, {
            type: "MX",
            name: target.domain,
            content: mx.content,
            priority: mx.priority,
          });
          createdAnyMx = true;
        }
      }
      if (createdAnyMx) {
        repaired.push("mx_records");
      } else {
        skipped.push("mx_records");
      }
      if (foreignMx.length > 0 && opts.allowTakeover) {
        await recordByocEvent(env.DB, {
          workspaceId,
          cfZoneId: target.zoneId,
          domainName: target.domain,
          eventType: "heal_mx_backup",
          detail: { deleted: foreignMx },
        });
        for (const rec of foreignMx) {
          if (rec.id) await client.deleteDnsRecord(target.zoneId, rec.id);
        }
        repaired.push("mx_foreign_removed");
      }
    }
  } catch (err) {
    errors.push(`mx: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 3. Merge duplicate apex SPF records or create baseline SPF
  try {
    const spf = allRecords.filter(
      (r) =>
        r.type.toUpperCase() === "TXT" &&
        isApexDnsRecord(r.name, target.domain) &&
        /^"?v=spf1(?:\s|"$|$)/i.test((r.content ?? "").trim()),
    );
    if (spf.length >= 2) {
      const mergedRaw = mergeSpfRecords(spf.map((r) => r.content ?? ""));
      const merged = mergedRaw
        ? /include:_spf\.mx\.cloudflare\.net/i.test(mergedRaw)
          ? mergedRaw
          : mergedRaw.replace(/\s+([+\-~?]?all)\s*$/i, " include:_spf.mx.cloudflare.net $1")
        : "v=spf1 include:_spf.mx.cloudflare.net ~all";
      await recordByocEvent(env.DB, {
        workspaceId,
        cfZoneId: target.zoneId,
        domainName: target.domain,
        eventType: "heal_spf_merge_backup",
        detail: { removing: spf, creating: merged },
      });
      await client.createDnsRecord(target.zoneId, { type: "TXT", name: target.domain, content: merged });
      for (const oldRec of spf) {
        if (oldRec.id) await client.deleteDnsRecord(target.zoneId, oldRec.id);
      }
      repaired.push("spf_merged");
    } else if (spf.length === 0) {
      await client.createDnsRecord(target.zoneId, {
        type: "TXT",
        name: target.domain,
        content: "v=spf1 include:_spf.mx.cloudflare.net ~all",
      });
      repaired.push("spf_created");
    } else {
      skipped.push("spf");
    }
  } catch (err) {
    errors.push(`spf: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 4. Publish _dmarc.<domain> TXT if missing
  try {
    const dmarcHost = `_dmarc.${target.domain}`;
    const hasDmarc = allRecords.some(
      (r) =>
        r.type.toUpperCase() === "TXT" &&
        normalizeHost(r.name) === dmarcHost &&
        /^"?v=DMARC1\b/i.test((r.content ?? "").trim()),
    );
    if (!hasDmarc) {
      await client.createDnsRecord(target.zoneId, {
        type: "TXT",
        name: dmarcHost,
        content: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${target.domain}; adkim=r; aspf=r; pct=100`,
      });
      repaired.push("dmarc_txt");
    } else {
      skipped.push("dmarc_txt");
    }
  } catch (err) {
    errors.push(`dmarc: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 5. Publish _mta-sts.<domain> TXT + bind mta-sts.<domain> Workers Custom Domain
  const workerDomainsRes = await cfRaw<Array<{ hostname?: string; service?: string }>>(
    token,
    "GET",
    `/accounts/${encAccountId}/workers/domains?zone_id=${encZoneId}`,
    undefined,
    fetchImpl,
  );
  const existingWorkerDomains =
    workerDomainsRes.ok && Array.isArray(workerDomainsRes.result) ? workerDomainsRes.result : [];

  try {
    const mtaStsTxtHost = `_mta-sts.${target.domain}`;
    const hasMtaStsTxt = allRecords.some(
      (r) =>
        r.type.toUpperCase() === "TXT" &&
        normalizeHost(r.name) === mtaStsTxtHost &&
        /^"?v=STSv1\b/i.test((r.content ?? "").trim()),
    );
    if (!hasMtaStsTxt) {
      const stsId = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
      await client.createDnsRecord(target.zoneId, {
        type: "TXT",
        name: mtaStsTxtHost,
        content: `v=STSv1; id=${stsId}`,
      });
      repaired.push("mta_sts_txt");
    } else {
      skipped.push("mta_sts_txt");
    }

    const mtaStsHost = `mta-sts.${target.domain}`;
    const mtaStsBound = existingWorkerDomains.some(
      (d) =>
        normalizeHost(d.hostname) === mtaStsHost &&
        (d.service ?? "").toLowerCase() === target.workerName.toLowerCase(),
    );
    if (!mtaStsBound) {
      const attachSts = await cfRaw<unknown>(
        token,
        "PUT",
        `/accounts/${encAccountId}/workers/domains`,
        { hostname: mtaStsHost, service: target.workerName, zone_id: target.zoneId },
        fetchImpl,
      );
      if (attachSts.ok) {
        repaired.push("mta_sts_domain");
      } else {
        errors.push(`mta_sts_domain: ${attachSts.error ?? "failed to bind mta-sts custom domain"}`);
      }
    } else {
      skipped.push("mta_sts_domain");
    }
  } catch (err) {
    errors.push(`mta_sts: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 6. Publish _smtp._tls.<domain> TLS-RPT TXT if missing
  try {
    const tlsRptHost = `_smtp._tls.${target.domain}`;
    const hasTlsRpt = allRecords.some(
      (r) =>
        r.type.toUpperCase() === "TXT" &&
        normalizeHost(r.name) === tlsRptHost &&
        /^"?v=TLSRPTv1\b/i.test((r.content ?? "").trim()),
    );
    if (!hasTlsRpt) {
      await client.createDnsRecord(target.zoneId, {
        type: "TXT",
        name: tlsRptHost,
        content: `v=TLSRPTv1; rua=mailto:tls-rpt@${target.domain}`,
      });
      repaired.push("tls_rpt_txt");
    } else {
      skipped.push("tls_rpt_txt");
    }
  } catch (err) {
    errors.push(`tls_rpt: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 7. Ensure mail.<domain> (or configured customDomain) Workers Custom Domain is bound
  const desiredCustomDomain = target.customDomain || `mail.${target.domain}`;
  try {
    const customBound = existingWorkerDomains.some(
      (d) =>
        normalizeHost(d.hostname) === normalizeHost(desiredCustomDomain) &&
        (d.service ?? "").toLowerCase() === target.workerName.toLowerCase(),
    );
    if (!customBound) {
      const attachMail = await cfRaw<unknown>(
        token,
        "PUT",
        `/accounts/${encAccountId}/workers/domains`,
        { hostname: desiredCustomDomain, service: target.workerName, zone_id: target.zoneId },
        fetchImpl,
      );
      if (attachMail.ok) {
        repaired.push("custom_domain");
        const now = nowIso();
        await env.DB.prepare(
          `UPDATE byoc_connections SET custom_domain = COALESCE(custom_domain, ?2), updated_at = ?3 WHERE workspace_id = ?1`,
        )
          .bind(workspaceId, desiredCustomDomain, now)
          .run()
          .catch(() => null);
        await upsertByocDomain(env.DB, {
          workspaceId,
          cfZoneId: target.zoneId,
          name: target.domain,
          zoneStatus: target.zoneStatus,
          workerName: target.workerName,
          customDomain: desiredCustomDomain,
        }).catch(() => null);
      } else {
        errors.push(`custom_domain: ${attachMail.error ?? "failed to bind custom domain"}`);
      }
    } else {
      skipped.push("custom_domain");
    }
  } catch (err) {
    errors.push(`custom_domain: ${err instanceof Error ? err.message : "failed"}`);
  }

  // 8. Retry Email Sending activation if supported
  try {
    const sending = await configureZoneSending(env, client, {
      token,
      accountId: target.accountId,
      zoneId: target.zoneId,
      domainName: target.domain,
      hostDomainId: null,
      fetchImpl,
    });
    if (sending.status === "created") {
      repaired.push("email_sending");
    } else {
      skipped.push(`email_sending:${sending.sendingStatus.toLowerCase()}`);
    }
    await upsertByocDomain(env.DB, {
      workspaceId,
      cfZoneId: target.zoneId,
      name: target.domain,
      zoneStatus: target.zoneStatus,
      workerName: target.workerName,
      sendingDomain: sending.sendingDomain,
      sendingStatus: sending.sendingStatus,
    }).catch(() => null);
    if (sending.sendingStatus === "ENABLED") {
      await env.DB.prepare(
        `UPDATE byoc_connections
            SET sending_domain = COALESCE(?2, sending_domain),
                sending_status = 'ENABLED',
                updated_at = ?3
          WHERE workspace_id = ?1`,
      )
        .bind(workspaceId, sending.sendingDomain, nowIso())
        .run()
        .catch(() => null);
    }
  } catch (err) {
    errors.push(`email_sending: ${err instanceof Error ? err.message : "failed"}`);
  }

  // Re-audit after healing to compute live post-heal score and update DB state
  const deliverability = await auditByocDomainDeliverability(env, workspaceId, target.zoneId, fetchImpl);
  await upsertByocDomain(env.DB, {
    workspaceId,
    cfZoneId: target.zoneId,
    name: target.domain,
    zoneStatus: target.zoneStatus,
    workerName: target.workerName,
    customDomain: desiredCustomDomain,
    mailStatus: deliverability.routingEnabled && deliverability.catchAllActive ? "READY" : "NEEDS_ATTENTION",
    tlsStatus: deliverability.tlsStatus,
  }).catch(() => null);

  await recordByocEvent(env.DB, {
    workspaceId,
    cfZoneId: target.zoneId,
    domainName: target.domain,
    eventType: "domain_healed",
    detail: { repaired, skipped, errors, score: deliverability.score, grade: deliverability.grade },
  }).catch(() => null);

  return {
    ok: errors.length === 0,
    domain: target.domain,
    zoneId: target.zoneId,
    repaired,
    skipped,
    errors,
    deliverability,
  };
}

// --- Live BYOC Bidirectional Delivery Probe ---

function parseByocProbeAuthResults(rawJson: string | null | undefined): ByocProbeAuthResults | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const norm = (val: unknown): string => {
      if (typeof val === "string" && val.trim()) return val.trim().toLowerCase();
      if (val && typeof val === "object" && typeof (val as { status?: unknown }).status === "string") {
        return ((val as { status: string }).status).trim().toLowerCase();
      }
      return "none";
    };
    return {
      spf: norm(parsed.spf),
      dkim: norm(parsed.dkim),
      dmarc: norm(parsed.dmarc),
      raw: typeof parsed.raw === "string" ? parsed.raw : null,
    };
  } catch {
    return null;
  }
}

async function resolveProbeSender(env: Env): Promise<{ sendingAddress: string; replyTo: string }> {
  const configured = authEmailFrom(env);
  const atIdx = configured.lastIndexOf("@");
  if (atIdx <= 0) return { sendingAddress: configured, replyTo: configured };
  const local = configured.slice(0, atIdx);
  const host = configured.slice(atIdx + 1).toLowerCase();
  if (host.startsWith("send.")) {
    return { sendingAddress: `${local}@${host}`, replyTo: `${local}@${host.slice("send.".length)}` };
  }
  const domainRow = env.DB
    ? await env.DB.prepare(
        `SELECT sending_via FROM domains WHERE LOWER(name) = ?1 AND sending_status = 'ENABLED' LIMIT 1`,
      )
        .bind(host)
        .first<{ sending_via: string | null }>()
        .catch(() => null)
    : null;
  const via = domainRow?.sending_via?.trim();
  if (via) {
    return { sendingAddress: `${local}@${via}`, replyTo: `${local}@${host}` };
  }
  return { sendingAddress: configured, replyTo: configured };
}

export async function sendByocProbe(
  env: Env,
  workspaceId: string,
  toOrOpts?: string | { to?: string; mode?: ByocProbeMode },
  fetchImpl: typeof fetch = fetch,
): Promise<ByocProbeResult> {
  const to = typeof toOrOpts === "string" ? toOrOpts : toOrOpts?.to;
  const requestedMode = typeof toOrOpts === "string" ? undefined : toOrOpts?.mode;

  const conn = await env.DB.prepare(
    `SELECT primary_domain, primary_alias, custom_domain, workers_dev_url,
            encrypted_node_key, sending_status, sending_domain
       FROM byoc_connections
      WHERE workspace_id = ?1
      LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{
      primary_domain: string | null;
      primary_alias: string | null;
      custom_domain: string | null;
      workers_dev_url: string | null;
      encrypted_node_key: string | null;
      sending_status: string | null;
      sending_domain: string | null;
    }>();
  const domains = await listByocDomains(env.DB, workspaceId).catch(() => []);
  const allowedDomains = new Set<string>();
  if (conn?.primary_domain) allowedDomains.add(normalizeHost(conn.primary_domain));
  for (const d of domains) allowedDomains.add(normalizeHost(d.name));

  const fallbackAlias =
    conn?.primary_alias?.toLowerCase() ??
    (conn?.primary_domain ? `hello@${normalizeHost(conn.primary_domain)}` : null) ??
    domains[0]?.primaryAlias?.toLowerCase() ??
    (domains[0]?.name ? `hello@${normalizeHost(domains[0].name)}` : null);

  if (allowedDomains.size === 0 || !fallbackAlias) {
    throw badRequest("No configured domain found for this BYOC workspace.");
  }

  const target = to?.trim().toLowerCase() || fallbackAlias;
  const atIdx = target.lastIndexOf("@");
  const targetDomain = atIdx > 0 ? target.slice(atIdx + 1) : "";
  if (!targetDomain || !allowedDomains.has(targetDomain)) {
    throw badRequest("Probe recipient must belong to a domain configured in your workspace.");
  }

  const targetDomMeta = domains.find((d) => normalizeHost(d.name) === targetDomain) ?? null;
  const customerSendingEnabled =
    targetDomMeta?.sendingStatus === "ENABLED" || conn?.sending_status === "ENABLED";
  const nodeBaseUrl = conn?.custom_domain
    ? `https://${conn.custom_domain}`
    : conn?.workers_dev_url?.replace(/\/+$/, "") ?? null;
  const nodeKey =
    conn?.encrypted_node_key && nodeBaseUrl
      ? await decryptSecret(env, conn.encrypted_node_key, byocNodeKeyAad(workspaceId)).catch(() => null)
      : null;

  const probeId = randomToken(12);
  const sentAt = nowIso();

  const tryCustomerLoopback = async (
    modeLabel: ByocProbeMode,
  ): Promise<{ ok: boolean; error?: string; mode: ByocProbeMode }> => {
    if (!nodeBaseUrl || !nodeKey) {
      return { ok: false, error: "Customer Sovereign Worker endpoint or access key is unavailable.", mode: modeLabel };
    }
    try {
      const res = await fetchImpl(`${nodeBaseUrl}/api/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${nodeKey}`,
        },
        body: JSON.stringify({
          from: target,
          to: [target],
          subject: `[MailVault Probe ${probeId}]`,
          text: `MailVault ${modeLabel} delivery probe ${probeId} sent at ${sentAt}.`,
          html: `<p>MailVault ${modeLabel} delivery probe <code>${probeId}</code> sent at ${sentAt}.</p>`,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        return {
          ok: false,
          error: `Customer Worker /api/send returned HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 120)}` : ""}`,
          mode: modeLabel,
        };
      }
      return { ok: true, mode: modeLabel };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to call customer Worker /api/send",
        mode: modeLabel,
      };
    }
  };

  const recordDispatch = async (mode: ByocProbeMode): Promise<void> => {
    await recordByocEvent(env.DB, {
      workspaceId,
      cfZoneId: targetDomMeta?.cfZoneId ?? null,
      domainName: targetDomain,
      eventType: "probe_dispatched",
      detail: { probeId, mode, to: target, sentAt },
    }).catch(() => null);
  };

  // Mode resolution:
  // 1. Explicit outbound_loopback -> Sovereign Worker /api/send -> self
  // 2. Default or bidirectional when customer sending is enabled -> Sovereign Worker /api/send -> self
  //    (labelled "outbound_loopback" when host env.EMAIL is unbound, or "bidirectional" when both outbound & inbound are tested)
  // 3. Otherwise (or fallback) -> host env.EMAIL inbound probe
  if (
    requestedMode === "outbound_loopback" ||
    ((requestedMode === undefined || requestedMode === "bidirectional") &&
      customerSendingEnabled &&
      nodeBaseUrl &&
      nodeKey)
  ) {
    const chosenMode: ByocProbeMode =
      requestedMode === "outbound_loopback"
        ? "outbound_loopback"
        : env.EMAIL
          ? "bidirectional"
          : "outbound_loopback";
    const loopback = await tryCustomerLoopback(chosenMode);
    if (loopback.ok) {
      await recordDispatch(chosenMode);
      return {
        probeId,
        to: target,
        recipient: target,
        sent: true,
        arrived: false,
        mode: chosenMode,
        detail: `Probe dispatched via ${nodeBaseUrl}/api/send (${chosenMode}) to ${target}`,
      };
    }
    if (requestedMode === "outbound_loopback" || !env.EMAIL) {
      return {
        probeId,
        to: target,
        recipient: target,
        sent: false,
        arrived: false,
        mode: chosenMode,
        detail: loopback.error ?? "Customer outbound loopback probe failed.",
      };
    }
    // Fall through to host inbound probe when host env.EMAIL is available
  }

  if (!env.EMAIL) {
    return {
      probeId,
      to: target,
      recipient: target,
      sent: false,
      arrived: false,
      mode: requestedMode ?? "inbound",
      detail: "Email Sending binding is not configured in this environment.",
    };
  }

  const { sendingAddress, replyTo } = await resolveProbeSender(env);
  try {
    await env.EMAIL.send({
      from: { email: sendingAddress, name: "MailVault" },
      to: [target],
      replyTo,
      subject: `[MailVault Probe ${probeId}]`,
      text: `MailVault live delivery probe ${probeId} sent at ${sentAt}.`,
      html: `<p>MailVault live delivery probe <code>${probeId}</code> sent at ${sentAt}.</p>`,
    });
    await recordDispatch("inbound");
    return {
      probeId,
      to: target,
      recipient: target,
      sent: true,
      arrived: false,
      mode: "inbound",
      detail: `Probe email dispatched to ${target}`,
    };
  } catch (err) {
    return {
      probeId,
      to: target,
      recipient: target,
      sent: false,
      arrived: false,
      mode: "inbound",
      detail: err instanceof Error ? err.message : "Failed to dispatch probe email",
    };
  }
}

export async function checkByocProbe(
  env: Env,
  workspaceId: string,
  probeId: string,
  optsOrFetch?: { cleanup?: boolean } | typeof fetch,
  maybeFetch?: typeof fetch,
): Promise<ByocProbeResult> {
  const cleanup = typeof optsOrFetch === "object" && optsOrFetch !== null ? Boolean(optsOrFetch.cleanup) : false;
  const fetchImpl = typeof optsOrFetch === "function" ? optsOrFetch : (maybeFetch ?? fetch);

  const cleanId = probeId.trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(cleanId)) {
    throw badRequest("Invalid probe ID.");
  }
  const conn = await env.DB.prepare(
    `SELECT cf_account_id, d1_database_id, primary_alias FROM byoc_connections WHERE workspace_id = ?1 LIMIT 1`,
  )
    .bind(workspaceId)
    .first<{ cf_account_id: string; d1_database_id: string | null; primary_alias: string | null }>();

  if (!conn || !conn.d1_database_id) {
    throw badRequest("BYOC D1 database is not configured yet.");
  }
  const token = await getValidByocToken(env, workspaceId, fetchImpl);
  if (!token) {
    throw badRequest("No stored Cloudflare token available to query your D1 mailbox.");
  }

  const escaped = cleanId.replace(/[\\%_]/g, "\\$&");
  type ProbeMsgRow = {
    id?: string;
    recipient?: string;
    received_at?: string;
    auth_verdict?: string | null;
    auth_results_json?: string | null;
  };
  let res = await queryCustomerD1Raw<ProbeMsgRow>(
    token,
    conn.cf_account_id,
    conn.d1_database_id,
    `SELECT id, recipient, received_at, auth_verdict, auth_results_json FROM byoc_messages WHERE subject LIKE ?1 ESCAPE '\\' ORDER BY received_at DESC LIMIT 1`,
    [`%${escaped}%`],
    fetchImpl,
  );
  if (!res.ok && /no such column/i.test(res.error ?? "")) {
    // Safe fallback for v2 customer D1 schemas that predate auth_results_json.
    res = await queryCustomerD1Raw<ProbeMsgRow>(
      token,
      conn.cf_account_id,
      conn.d1_database_id,
      `SELECT id, recipient, received_at FROM byoc_messages WHERE subject LIKE ?1 ESCAPE '\\' ORDER BY received_at DESC LIMIT 1`,
      [`%${escaped}%`],
      fetchImpl,
    );
  }
  if (!res.ok) {
    throw new AppError(502, "BYOC_D1_ERROR", res.error ?? "Failed to query customer D1 database.");
  }

  // Best-effort lookup of probe dispatch metadata for mode & latency calculation
  let dispatchMode: ByocProbeMode | undefined;
  let dispatchSentAt: string | null = null;
  let dispatchTo: string | null = null;
  try {
    const evRows = await env.DB.prepare(
      `SELECT detail_json, created_at FROM byoc_provisioning_events
        WHERE workspace_id = ?1 AND event_type = 'probe_dispatched'
        ORDER BY created_at DESC LIMIT 10`,
    )
      .bind(workspaceId)
      .all<{ detail_json: string; created_at: string }>();
    for (const ev of evRows.results ?? []) {
      const parsed = parseJsonSafe<Record<string, unknown>>(ev.detail_json, {});
      if (parsed.probeId === cleanId) {
        if (
          parsed.mode === "bidirectional" ||
          parsed.mode === "outbound_loopback" ||
          parsed.mode === "inbound"
        ) {
          dispatchMode = parsed.mode;
        }
        dispatchSentAt = typeof parsed.sentAt === "string" ? parsed.sentAt : ev.created_at;
        dispatchTo = typeof parsed.to === "string" ? parsed.to : null;
        break;
      }
    }
  } catch {
    /* optional telemetry */
  }

  const row = res.rows[0];
  const recipient = row?.recipient ?? dispatchTo ?? conn.primary_alias ?? "";
  const authResults = parseByocProbeAuthResults(row?.auth_results_json);
  const authVerdict =
    row?.auth_verdict ??
    (authResults
      ? authResults.dmarc === "pass" || (authResults.spf === "pass" && authResults.dkim === "pass")
        ? "pass"
        : authResults.dmarc === "fail" || authResults.spf === "fail"
          ? "fail"
          : "neutral"
      : null);

  let latencyMs: number | null = null;
  if (row?.received_at && dispatchSentAt) {
    const diff = Date.parse(row.received_at) - Date.parse(dispatchSentAt);
    if (Number.isFinite(diff)) latencyMs = Math.max(0, diff);
  }

  let cleanedUp: boolean | undefined;
  if (cleanup && row?.id) {
    const delRes = await queryCustomerD1Raw(
      token,
      conn.cf_account_id,
      conn.d1_database_id,
      `DELETE FROM byoc_messages WHERE id = ?1`,
      [row.id],
      fetchImpl,
    );
    cleanedUp = delRes.ok;
  }

  return {
    probeId: cleanId,
    to: recipient,
    recipient,
    sent: true,
    arrived: Boolean(row),
    ...(dispatchMode ? { mode: dispatchMode } : {}),
    latencyMs,
    authVerdict,
    authResults,
    messageId: row?.id ?? null,
    receivedAt: row?.received_at ?? null,
    ...(cleanedUp !== undefined ? { cleanedUp } : {}),
  };
}
