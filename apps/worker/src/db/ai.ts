import type {
  AiConfigStatus,
  AiGenerationMode,
  MessageAiDecision,
  UpdateAiConfigInput,
} from "@mailvault/shared";
import type { Env } from "../env";
import { saasPublicHosts, saasPublicSignupEnabled } from "../env";
import { nowIso } from "../lib/util";
import { decryptSecret, encryptSecret, maskSecretHint } from "../saas/crypto";
import { bumpMessagesSync } from "./sync";

export const DEFAULT_FPT_BASE_URL = "https://token-api.fpt.ai/v1";
export const DEFAULT_FPT_MODEL = "DeepSeek-V4.1-Flash-1214";
export const DEFAULT_TYPESAFE_BASE_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_TYPESAFE_MODEL = "jev-latest";

interface WorkspaceAiConfigRow {
  workspace_id: string;
  generation_mode: AiGenerationMode;
  fpt_base_url: string;
  fpt_model: string;
  encrypted_fpt_key: string | null;
  fpt_key_hint: string | null;
  decision_enabled: number;
  typesafe_base_url: string;
  typesafe_model: string;
  encrypted_typesafe_key: string | null;
  typesafe_key_hint: string | null;
  auto_triage_inbound: number;
  updated_at: string;
}

export interface ResolvedAiRuntimeConfig {
  workspaceId: string;
  generationMode: AiGenerationMode;
  workersAiAvailable: boolean;
  fptBaseUrl: string;
  fptModel: string;
  fptApiKey: string | null;
  fptKeyHint: string | null;
  decisionEnabled: boolean;
  typesafeBaseUrl: string;
  typesafeModel: string;
  typesafeApiKey: string | null;
  typesafeKeyHint: string | null;
  autoTriageInbound: boolean;
}

function fptAad(workspaceId: string): string {
  return `workspace:${workspaceId}:fpt-ai`;
}

function typesafeAad(workspaceId: string): string {
  return `workspace:${workspaceId}:typesafe-ai`;
}

function isMultiTenantPublic(env: Env): boolean {
  return saasPublicSignupEnabled(env) || saasPublicHosts(env).length > 0;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

export async function resolveWorkspaceAiConfig(
  env: Env,
  workspaceId: string,
  opts: { allowHostFallback?: boolean } = {},
): Promise<ResolvedAiRuntimeConfig> {
  const row = await env.DB
    .prepare(`SELECT * FROM workspace_ai_configs WHERE workspace_id = ?1 LIMIT 1`)
    .bind(workspaceId)
    .first<WorkspaceAiConfigRow>();

  const defaultFptBaseUrl = env.FPT_AI_BASE_URL?.trim() || DEFAULT_FPT_BASE_URL;
  const fptBaseUrl = row?.fpt_base_url?.trim() || defaultFptBaseUrl;
  const defaultTypesafeBaseUrl = env.TYPESAFE_BASE_URL?.trim() || DEFAULT_TYPESAFE_BASE_URL;
  const typesafeBaseUrl = row?.typesafe_base_url?.trim() || defaultTypesafeBaseUrl;

  // Never send host-owned API keys to a workspace-overridden endpoint, and on multi-tenant
  // public instances restrict host fallback keys to verified data-plane owners only.
  const canUseHostKeys = opts.allowHostFallback ?? !isMultiTenantPublic(env);
  const fptUsesDefaultUrl = normalizeBaseUrl(fptBaseUrl) === normalizeBaseUrl(defaultFptBaseUrl);
  const typesafeUsesDefaultUrl =
    normalizeBaseUrl(typesafeBaseUrl) === normalizeBaseUrl(defaultTypesafeBaseUrl);

  let fptApiKey: string | null = null;
  let fptKeyHint: string | null = row?.fpt_key_hint ?? null;
  if (row?.encrypted_fpt_key) {
    fptApiKey = await decryptSecret(env, row.encrypted_fpt_key, fptAad(workspaceId));
  } else if (canUseHostKeys && fptUsesDefaultUrl && env.FPT_AI_API_KEY?.trim()) {
    fptApiKey = env.FPT_AI_API_KEY.trim();
    fptKeyHint = maskSecretHint(fptApiKey);
  }

  let typesafeApiKey: string | null = null;
  let typesafeKeyHint: string | null = row?.typesafe_key_hint ?? null;
  if (row?.encrypted_typesafe_key) {
    typesafeApiKey = await decryptSecret(env, row.encrypted_typesafe_key, typesafeAad(workspaceId));
  } else if (canUseHostKeys && typesafeUsesDefaultUrl && env.TYPESAFE_API_KEY?.trim()) {
    typesafeApiKey = env.TYPESAFE_API_KEY.trim();
    typesafeKeyHint = maskSecretHint(typesafeApiKey);
  }

  return {
    workspaceId,
    generationMode: row?.generation_mode ?? "fpt-primary",
    workersAiAvailable: canUseHostKeys && Boolean(env.AI),
    fptBaseUrl,
    fptModel: row?.fpt_model?.trim() || env.FPT_AI_MODEL?.trim() || DEFAULT_FPT_MODEL,
    fptApiKey,
    fptKeyHint,
    decisionEnabled: row ? row.decision_enabled === 1 : true,
    typesafeBaseUrl,
    typesafeModel:
      row?.typesafe_model?.trim() || env.TYPESAFE_MODEL?.trim() || DEFAULT_TYPESAFE_MODEL,
    typesafeApiKey,
    typesafeKeyHint,
    autoTriageInbound: row ? row.auto_triage_inbound === 1 : true,
  };
}

export function toAiConfigStatus(cfg: ResolvedAiRuntimeConfig): AiConfigStatus {
  return {
    generationMode: cfg.generationMode,
    workersAiAvailable: cfg.workersAiAvailable,
    fptConfigured: Boolean(cfg.fptApiKey),
    fptKeyHint: cfg.fptKeyHint,
    fptBaseUrl: cfg.fptBaseUrl,
    fptModel: cfg.fptModel,
    decisionEnabled: cfg.decisionEnabled,
    typesafeConfigured: Boolean(cfg.typesafeApiKey),
    typesafeKeyHint: cfg.typesafeKeyHint,
    typesafeBaseUrl: cfg.typesafeBaseUrl,
    typesafeModel: cfg.typesafeModel,
    autoTriageInbound: cfg.autoTriageInbound,
  };
}

export async function updateWorkspaceAiConfig(
  env: Env,
  workspaceId: string,
  input: UpdateAiConfigInput,
  opts: { allowHostFallback?: boolean } = {},
): Promise<AiConfigStatus> {
  const existing = await env.DB
    .prepare(`SELECT * FROM workspace_ai_configs WHERE workspace_id = ?1 LIMIT 1`)
    .bind(workspaceId)
    .first<WorkspaceAiConfigRow>();

  let encryptedFptKey = existing?.encrypted_fpt_key ?? null;
  let fptKeyHint = existing?.fpt_key_hint ?? null;
  if (input.fptApiKey !== undefined) {
    const trimmed = input.fptApiKey.trim();
    if (!trimmed) {
      encryptedFptKey = null;
      fptKeyHint = null;
    } else {
      encryptedFptKey = await encryptSecret(env, trimmed, fptAad(workspaceId));
      fptKeyHint = maskSecretHint(trimmed);
    }
  }

  let encryptedTypesafeKey = existing?.encrypted_typesafe_key ?? null;
  let typesafeKeyHint = existing?.typesafe_key_hint ?? null;
  if (input.typesafeApiKey !== undefined) {
    const trimmed = input.typesafeApiKey.trim();
    if (!trimmed) {
      encryptedTypesafeKey = null;
      typesafeKeyHint = null;
    } else {
      encryptedTypesafeKey = await encryptSecret(env, trimmed, typesafeAad(workspaceId));
      typesafeKeyHint = maskSecretHint(trimmed);
    }
  }

  const generationMode: AiGenerationMode =
    input.generationMode ?? existing?.generation_mode ?? "fpt-primary";
  const fptBaseUrl =
    input.fptBaseUrl?.trim() ||
    existing?.fpt_base_url ||
    env.FPT_AI_BASE_URL?.trim() ||
    DEFAULT_FPT_BASE_URL;
  const fptModel =
    input.fptModel?.trim() ||
    existing?.fpt_model ||
    env.FPT_AI_MODEL?.trim() ||
    DEFAULT_FPT_MODEL;
  const decisionEnabled =
    input.decisionEnabled !== undefined
      ? input.decisionEnabled
        ? 1
        : 0
      : (existing?.decision_enabled ?? 1);
  const typesafeBaseUrl =
    input.typesafeBaseUrl?.trim() ||
    existing?.typesafe_base_url ||
    env.TYPESAFE_BASE_URL?.trim() ||
    DEFAULT_TYPESAFE_BASE_URL;
  const typesafeModel =
    input.typesafeModel?.trim() ||
    existing?.typesafe_model ||
    env.TYPESAFE_MODEL?.trim() ||
    DEFAULT_TYPESAFE_MODEL;
  const autoTriageInbound =
    input.autoTriageInbound !== undefined
      ? input.autoTriageInbound
        ? 1
        : 0
      : (existing?.auto_triage_inbound ?? 1);
  const now = nowIso();

  await env.DB
    .prepare(
      `INSERT INTO workspace_ai_configs (
         workspace_id, generation_mode, fpt_base_url, fpt_model, encrypted_fpt_key, fpt_key_hint,
         decision_enabled, typesafe_base_url, typesafe_model, encrypted_typesafe_key, typesafe_key_hint,
         auto_triage_inbound, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       ON CONFLICT(workspace_id) DO UPDATE SET
         generation_mode = excluded.generation_mode,
         fpt_base_url = excluded.fpt_base_url,
         fpt_model = excluded.fpt_model,
         encrypted_fpt_key = excluded.encrypted_fpt_key,
         fpt_key_hint = excluded.fpt_key_hint,
         decision_enabled = excluded.decision_enabled,
         typesafe_base_url = excluded.typesafe_base_url,
         typesafe_model = excluded.typesafe_model,
         encrypted_typesafe_key = excluded.encrypted_typesafe_key,
         typesafe_key_hint = excluded.typesafe_key_hint,
         auto_triage_inbound = excluded.auto_triage_inbound,
         updated_at = excluded.updated_at`,
    )
    .bind(
      workspaceId,
      generationMode,
      fptBaseUrl,
      fptModel,
      encryptedFptKey,
      fptKeyHint,
      decisionEnabled,
      typesafeBaseUrl,
      typesafeModel,
      encryptedTypesafeKey,
      typesafeKeyHint,
      autoTriageInbound,
      now,
    )
    .run();

  return toAiConfigStatus(await resolveWorkspaceAiConfig(env, workspaceId, opts));
}

/**
 * Resolve active inbound auto-triage configuration only when TypeSafe AI Jev is actually
 * configured (either via workspace vault or environment variable). Returning null when
 * unconfigured keeps unconfigured instances and fast test harnesses free of background jobs.
 */
export async function resolveAutoTriageAiConfig(
  env: Env,
): Promise<ResolvedAiRuntimeConfig | null> {
  // On multi-tenant public instances (either SAAS_PUBLIC_SIGNUP or SAAS_PUBLIC_HOSTS),
  // never let an external BYOC tenant's workspace_ai_configs override or disable host inbound
  // triage; only inspect SELF_HOSTED workspace configs. Do NOT filter out disabled toggles so
  // an explicit UI toggle (decision_enabled = 0 or auto_triage_inbound = 0) stops triage
  // instead of silently falling through to env.TYPESAFE_API_KEY.
  const row = isMultiTenantPublic(env)
    ? await env.DB
        .prepare(
          `SELECT c.* FROM workspace_ai_configs c
             JOIN workspaces w ON w.id = c.workspace_id
            WHERE w.mode = 'SELF_HOSTED'
            ORDER BY c.updated_at DESC LIMIT 1`,
        )
        .first<WorkspaceAiConfigRow>()
        .catch(() => null)
    : await env.DB
        .prepare(
          `SELECT * FROM workspace_ai_configs
            ORDER BY updated_at DESC LIMIT 1`,
        )
        .first<WorkspaceAiConfigRow>()
        .catch(() => null);

  if (row) {
    if (row.decision_enabled === 0 || row.auto_triage_inbound === 0) return null;
    const resolved = await resolveWorkspaceAiConfig(env, row.workspace_id, {
      allowHostFallback: true,
    });
    return resolved.decisionEnabled && resolved.autoTriageInbound && resolved.typesafeApiKey
      ? resolved
      : null;
  }

  const envKey = env.TYPESAFE_API_KEY?.trim();
  if (!envKey) return null;

  return {
    workspaceId: "default",
    generationMode: "fpt-primary",
    workersAiAvailable: Boolean(env.AI),
    fptBaseUrl: env.FPT_AI_BASE_URL?.trim() || DEFAULT_FPT_BASE_URL,
    fptModel: env.FPT_AI_MODEL?.trim() || DEFAULT_FPT_MODEL,
    fptApiKey: env.FPT_AI_API_KEY?.trim() || null,
    fptKeyHint: env.FPT_AI_API_KEY?.trim() ? maskSecretHint(env.FPT_AI_API_KEY) : null,
    decisionEnabled: true,
    typesafeBaseUrl: env.TYPESAFE_BASE_URL?.trim() || DEFAULT_TYPESAFE_BASE_URL,
    typesafeModel: env.TYPESAFE_MODEL?.trim() || DEFAULT_TYPESAFE_MODEL,
    typesafeApiKey: envKey,
    typesafeKeyHint: maskSecretHint(envKey),
    autoTriageInbound: true,
  };
}

export async function saveMessageAiDecision(
  db: D1Database,
  messageId: string,
  decision: MessageAiDecision,
): Promise<void> {
  const autoQuarantineSpam = decision.category === "spam" || decision.phishingProb >= 0.85 ? 1 : 0;
  await db
    .prepare(
      `UPDATE messages
          SET ai_category = ?2,
              ai_urgency = ?3,
              ai_phishing_prob = ?4,
              ai_needs_reply = ?5,
              ai_decisions_json = ?6,
              is_spam = CASE WHEN direction = 'IN' AND ?7 = 1 THEN 1 ELSE is_spam END
        WHERE id = ?1`,
    )
    .bind(
      messageId,
      decision.category,
      decision.urgencyScore,
      decision.phishingProb,
      decision.needsReply ? 1 : 0,
      JSON.stringify(decision),
      autoQuarantineSpam,
    )
    .run();
  await bumpMessagesSync(db, [messageId], "upsert").catch(() => undefined);
}
