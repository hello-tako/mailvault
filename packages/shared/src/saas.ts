import { z } from "zod";

export const WorkspacePlanSchema = z.enum(["FREE", "PRO", "TEAM", "AGENCY"]);
export type WorkspacePlan = z.infer<typeof WorkspacePlanSchema>;

export const WorkspaceRoleSchema = z.enum(["owner", "admin", "member"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const ByocStorageModeSchema = z.enum(["MANAGED", "EPHEMERAL"]);
export type ByocStorageMode = z.infer<typeof ByocStorageModeSchema>;

export const SaasRegisterInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(120).optional(),
  workspaceName: z.string().trim().min(1).max(120).optional(),
});
export type SaasRegisterInput = z.infer<typeof SaasRegisterInputSchema>;

export const SaasLoginInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});
export type SaasLoginInput = z.infer<typeof SaasLoginInputSchema>;

export const SaasForgotPasswordInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
});
export type SaasForgotPasswordInput = z.infer<typeof SaasForgotPasswordInputSchema>;

export const SaasResetPasswordInputSchema = z.object({
  token: z.string().trim().min(20).max(256),
  newPassword: z.string().min(8).max(128),
});
export type SaasResetPasswordInput = z.infer<typeof SaasResetPasswordInputSchema>;

export const SaasVerifyEmailInputSchema = z.object({
  token: z.string().trim().min(20).max(256),
});
export type SaasVerifyEmailInput = z.infer<typeof SaasVerifyEmailInputSchema>;

export const SaasChangePasswordInputSchema = z.object({
  currentPassword: z.string().min(1).max(128).optional(),
  newPassword: z.string().min(8).max(128),
});
export type SaasChangePasswordInput = z.infer<typeof SaasChangePasswordInputSchema>;

export const WorkspaceInviteMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8).max(128).optional(),
  displayName: z.string().trim().max(120).optional(),
  role: WorkspaceRoleSchema.default("member"),
});
export type WorkspaceInviteMemberInput = z.infer<typeof WorkspaceInviteMemberSchema>;

export const ByocConnectInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512),
  accountId: z.string().trim().max(64).optional(),
  storageMode: ByocStorageModeSchema.default("MANAGED"),
});
export type ByocConnectInput = z.infer<typeof ByocConnectInputSchema>;

export const ByocProvisionInputSchema = z.object({
  /** Required when connection runs in EPHEMERAL zero-retention mode; optional in MANAGED mode. */
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: z.string().trim().max(64).optional(),
  zoneId: z.string().trim().min(1).max(64).optional(),
  primaryLocal: z.string().trim().min(1).max(64).optional(),
  provisionInfra: z.boolean().default(true),
  provisionDomain: z.boolean().default(true),
});
export type ByocProvisionInput = z.infer<typeof ByocProvisionInputSchema>;

export const ByocExpressSetupInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: z.string().trim().max(64).optional(),
  zoneId: z.string().trim().min(1).max(64).optional(),
  primaryLocal: z.string().trim().min(1).max(64).default("hello"),
  storageMode: ByocStorageModeSchema.default("MANAGED"),
  workerName: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}$/, "Lowercase letters, numbers, and hyphens")
    .default("mail-vault"),
  attachCustomDomain: z.boolean().default(true),
  allowTakeover: z.boolean().default(true),
  sendTestEmail: z.boolean().default(true),
});
export type ByocExpressSetupInput = z.infer<typeof ByocExpressSetupInputSchema>;

export interface ByocExpressSetupResult {
  deploymentId: string;
  accountId: string;
  status: "SUCCEEDED" | "PARTIAL" | "FAILED";
  durationMs: number;
  domain: string | null;
  primaryAlias: string | null;
  mailboxUrl: string | null;
  d1DatabaseId?: string | null;
  steps: ByocProvisionStep[];
  resources: Record<string, unknown>;
}

export interface ByocMailboxMessage {
  id: string;
  sender: string;
  senderName: string | null;
  recipient: string;
  subject: string;
  preview: string;
  textBody?: string | null;
  htmlBody?: string | null;
  otpCode: string | null;
  rawKey?: string | null;
  isRead: boolean;
  starred: boolean;
  archived: boolean;
  trashed: boolean;
  receivedAt: string;
}

export interface ByocMailboxAlias {
  address: string;
  label: string | null;
  status: string;
  createdAt: string;
}

export const ByocCreateAliasInputSchema = z.object({
  localPart: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Letters, numbers, dots, underscores, or hyphens"),
  label: z.string().trim().max(80).optional(),
});
export type ByocCreateAliasInput = z.infer<typeof ByocCreateAliasInputSchema>;

export const ByocPatchMessageInputSchema = z.object({
  isRead: z.boolean().optional(),
  starred: z.boolean().optional(),
  archived: z.boolean().optional(),
  trashed: z.boolean().optional(),
});
export type ByocPatchMessageInput = z.infer<typeof ByocPatchMessageInputSchema>;

export interface ByocCapabilityCheck {
  capability:
    | "account"
    | "zones"
    | "workers"
    | "d1"
    | "r2"
    | "queues"
    | "vectorize"
    | "dns"
    | "email_routing"
    | "email_sending";
  ok: boolean;
  permission: string;
  detail?: string;
}

export interface ByocDiscoveredZoneSummary {
  id: string;
  name: string;
  status: string;
  type: string;
}

export interface ByocProvisionStep {
  id: string;
  label: string;
  status: "ok" | "created" | "existing" | "skipped" | "blocked" | "failed";
  detail: string;
}

export interface ByocConnectionSummary {
  connected: boolean;
  cfAccountId: string | null;
  cfAccountName: string | null;
  storageMode: ByocStorageMode | null;
  hasStoredToken: boolean;
  tokenHint: string | null;
  status: string | null;
  d1DatabaseId?: string | null;
  workerName?: string | null;
  customDomain?: string | null;
  primaryDomain?: string | null;
  primaryAlias?: string | null;
  r2Ready?: boolean;
  capabilities: ByocCapabilityCheck[];
  zones: ByocDiscoveredZoneSummary[];
  lastVerifiedAt: string | null;
}

export interface SaasSessionView {
  authenticated: boolean;
  authMode: "cloudflare-access" | "saas-session" | "dev-bypass" | "unauthenticated";
  saasRegistrationOpen: boolean;
  controlPlaneOnly?: boolean;
  googleOAuthEnabled?: boolean;
  emailSendingAvailable?: boolean;
  user: {
    id: string;
    email: string;
    displayName: string | null;
    emailVerified?: boolean;
    avatarUrl?: string | null;
  } | null;
  workspace: {
    id: string;
    slug: string;
    name: string;
    plan: WorkspacePlan;
    role: WorkspaceRole;
    mode: "BYOC" | "SELF_HOSTED";
  } | null;
  byoc: ByocConnectionSummary | null;
}
