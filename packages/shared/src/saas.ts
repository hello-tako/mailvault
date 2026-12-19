import { z } from "zod";
import { SEND_LIMITS } from "./constants";
import type { MessageAiDecision } from "./ai";

export const CF_HEX_ID_RE = /^[a-f0-9]{32}$/i;
export const CfHexIdSchema = z
  .string()
  .trim()
  .regex(CF_HEX_ID_RE, "Expected a 32-character hexadecimal Cloudflare ID");

export const WorkspacePlanSchema = z.enum(["FREE", "PRO", "TEAM", "AGENCY"]);
export type WorkspacePlan = z.infer<typeof WorkspacePlanSchema>;

export const WorkspaceRoleSchema = z.enum(["owner", "admin", "member"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const ByocStorageModeSchema = z.enum(["MANAGED", "EPHEMERAL"]);
export type ByocStorageMode = z.infer<typeof ByocStorageModeSchema>;

export const EmailLangSchema = z.enum(["en", "vi"]);
export type EmailLang = z.infer<typeof EmailLangSchema>;

export const SaasRegisterInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(120).optional(),
  workspaceName: z.string().trim().min(1).max(120).optional(),
  lang: EmailLangSchema.optional(),
});
export type SaasRegisterInput = z.infer<typeof SaasRegisterInputSchema>;

export const SaasLoginInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});
export type SaasLoginInput = z.infer<typeof SaasLoginInputSchema>;

export const SaasForgotPasswordInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  lang: EmailLangSchema.optional(),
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
  displayName: z.string().trim().max(120).optional(),
  role: z.enum(["admin", "member"]).default("member"),
  lang: EmailLangSchema.optional(),
});
export type WorkspaceInviteMemberInput = z.infer<typeof WorkspaceInviteMemberSchema>;

export interface WorkspaceInvitationPreview {
  valid: boolean;
  expired: boolean;
  workspaceName: string | null;
  invitedEmail: string | null;
  role: "admin" | "member" | null;
  existingAccount: boolean;
}

export const WorkspaceAcceptInviteSchema = z.object({
  token: z.string().trim().min(20).max(256),
  password: z.string().min(8).max(128).optional(),
  displayName: z.string().trim().min(1).max(120).optional(),
});
export type WorkspaceAcceptInviteInput = z.infer<typeof WorkspaceAcceptInviteSchema>;

export const WorkspaceUpdateMemberRoleSchema = z.object({
  role: WorkspaceRoleSchema,
});
export type WorkspaceUpdateMemberRoleInput = z.infer<typeof WorkspaceUpdateMemberRoleSchema>;

export interface WorkspaceInvitationView {
  id: string;
  email: string;
  displayName: string | null;
  role: "admin" | "member";
  expiresAt: string;
  createdAt: string;
  /** Returned only when created and no email binding dispatched it (or in local/dev). */
  inviteUrl?: string;
}

export interface SaasSessionItem {
  id: string;
  current: boolean;
  userAgent: string | null;
  ipHint: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export const ByocConnectInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512),
  accountId: CfHexIdSchema.optional(),
  storageMode: ByocStorageModeSchema.default("MANAGED"),
});
export type ByocConnectInput = z.infer<typeof ByocConnectInputSchema>;

export const ByocProvisionInputSchema = z.object({
  /** Required when connection runs in EPHEMERAL zero-retention mode; optional in MANAGED mode. */
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: CfHexIdSchema.optional(),
  zoneId: CfHexIdSchema.optional(),
  primaryLocal: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Invalid email local part")
    .optional(),
  provisionInfra: z.boolean().default(true),
  provisionDomain: z.boolean().default(true),
  allowTakeover: z.boolean().default(false),
});
export type ByocProvisionInput = z.infer<typeof ByocProvisionInputSchema>;

export const ByocExpressSetupInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: CfHexIdSchema.optional(),
  zoneId: CfHexIdSchema.optional(),
  primaryLocal: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Invalid email local part")
    .default("hello"),
  storageMode: ByocStorageModeSchema.default("MANAGED"),
  workerName: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}$/, "Lowercase letters, numbers, and hyphens")
    .default("mail-vault"),
  attachCustomDomain: z.boolean().default(true),
  /** Optional custom hostname for the Sovereign Worker (defaults to `mail.<domain>`). */
  customHostname: z.string().trim().toLowerCase().max(253).optional(),
  /** Must be explicitly opt-in after previewing conflicting MX/catch-all records. */
  allowTakeover: z.boolean().default(false),
  allowCustomDomainTakeover: z.boolean().default(false),
  // External welcome mail is opt-in. Omitted input must never send to a customer.
  sendTestEmail: z.boolean().default(false),
  enableSending: z.boolean().default(true),
  /** When true, creates a PENDING/RUNNING deployment and returns immediately for step-by-step execution via POST /deployments/:id/step. */
  resumable: z.boolean().default(false),
  /** Rotate OWNER_ACCESS_KEY instead of reusing the stored key on retry. */
  rotateAccessKey: z.boolean().default(false),
  lang: EmailLangSchema.optional(),
});
export type ByocExpressSetupInput = z.infer<typeof ByocExpressSetupInputSchema>;

export const ByocSelectAccountInputSchema = z.object({
  accountId: CfHexIdSchema,
});
export type ByocSelectAccountInput = z.infer<typeof ByocSelectAccountInputSchema>;

export const ByocProbeModeSchema = z.enum(["bidirectional", "outbound_loopback", "inbound"]);
export type ByocProbeMode = z.infer<typeof ByocProbeModeSchema>;

export const ByocProbeInputSchema = z.object({
  to: z.string().trim().email().max(320).optional(),
  mode: ByocProbeModeSchema.optional(),
});
export type ByocProbeInput = z.infer<typeof ByocProbeInputSchema>;

export const FleetRotateKeyInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  workerName: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}$/, "Lowercase letters, numbers, and hyphens")
    .optional(),
});
export type FleetRotateKeyInput = z.infer<typeof FleetRotateKeyInputSchema>;

export const ByocPreflightInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: CfHexIdSchema.optional(),
  zoneId: CfHexIdSchema,
  workerName: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}$/)
    .default("mail-vault"),
  customHostname: z.string().trim().toLowerCase().max(253).optional(),
});
export type ByocPreflightInput = z.infer<typeof ByocPreflightInputSchema>;

export const ByocCreateZoneInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: CfHexIdSchema.optional(),
  name: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/, "Enter a valid domain name"),
});
export type ByocCreateZoneInput = z.infer<typeof ByocCreateZoneInputSchema>;

export const ByocStepInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  allowTakeover: z.boolean().optional(),
  allowCustomDomainTakeover: z.boolean().optional(),
  retryStepId: z.string().trim().min(1).max(64).optional(),
});
export type ByocStepInput = z.infer<typeof ByocStepInputSchema>;

export const ByocRoutingAddressInputSchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
  accountId: CfHexIdSchema.optional(),
  email: z.string().trim().toLowerCase().email().max(320),
});
export type ByocRoutingAddressInput = z.infer<typeof ByocRoutingAddressInputSchema>;

export interface ByocTokenGuide {
  dashboardUrl: string;
  templates: {
    user: { free: string; full: string };
    account: { free: string; full: string };
  };
  oauthAvailable?: boolean;
  accountPermissions: string[];
  zonePermissions: string[];
  notes: string[];
}

export interface ByocPreflightResult {
  zoneId: string;
  domain: string;
  zoneStatus: string;
  zoneType: string;
  eligible: boolean;
  eligibilityReason: string | null;
  classification: string;
  routingEnabled: boolean;
  catchAllOurs: boolean;
  foreignCatchAll: boolean;
  catchAllSummary: string | null;
  foreignMx: Array<{ id?: string; name: string; content: string; priority?: number | null }>;
  cloudflareMxCount: number;
  spfRecords: string[];
  hasDmarc: boolean;
  customHostname: string;
  customDomainConflicts: Array<{ id: string; type: string; name: string; content: string }>;
  recipientMode: "verified_only" | "arbitrary" | "unknown";
  sendingQuotaDaily: number | null;
  sendingDmarcIssues: string[];
}

export interface ByocCreateZoneResult {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
}

export interface ByocDeploymentView {
  id: string;
  cfAccountId: string;
  status: "RUNNING" | "SUCCEEDED" | "PARTIAL" | "FAILED";
  currentStep: string | null;
  totalSteps: number;
  steps: ByocProvisionStep[];
  resources: Record<string, unknown>;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  completedAt: string | null;
}

export interface ByocProvisioningEventView {
  id: string;
  deploymentId: string | null;
  cfZoneId: string | null;
  domainName: string | null;
  eventType: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface ByocProbeAuthResults {
  spf: string;
  dkim: string;
  dmarc: string;
  raw?: string | null;
}

export interface ByocProbeResult {
  probeId: string;
  to: string;
  recipient?: string;
  sent: boolean;
  arrived: boolean;
  mode?: ByocProbeMode;
  latencyMs?: number | null;
  authVerdict?: string | null;
  authResults?: ByocProbeAuthResults | null;
  messageId?: string | null;
  receivedAt?: string | null;
  cleanedUp?: boolean;
  detail?: string | null;
}

export interface DeliverabilityCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "info";
  summary: string;
  records?: string[];
  recommendation?: string;
}

export interface DeliverabilityDriftItem {
  id: string;
  severity: "warn" | "fail";
  summary: string;
  recommendation?: string;
}

export interface ByocDeliverabilityResult {
  domain: string;
  zoneId: string;
  sendingIdentity?: string;
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  spfLookups?: number;
  dmarcPolicy?: string | null;
  checks: DeliverabilityCheckItem[];
  recommendations?: string[];
  driftItems: DeliverabilityDriftItem[];
  tlsStatus: "ACTIVE" | "PROVISIONING" | "UNCONFIGURED";
  routingEnabled: boolean;
  catchAllActive: boolean;
  sendingStatus: string;
  mtaStsActive: boolean;
}

export interface ByocHealResult {
  ok: boolean;
  domain: string;
  zoneId: string;
  repaired: string[];
  skipped: string[];
  errors: string[];
  deliverability: ByocDeliverabilityResult;
}

export interface FleetNodeHealthResult {
  reachable: boolean;
  tlsOk: boolean;
  url: string | null;
  version: string | null;
  latestVersion: string;
  updateAvailable: boolean;
  changelog: string | null;
  bindings: {
    d1: boolean;
    r2: boolean;
    ai: boolean;
    email: boolean;
  };
  error?: string | null;
}

export interface ByocExpressSetupResult {
  deploymentId: string;
  accountId: string;
  status: "RUNNING" | "SUCCEEDED" | "PARTIAL" | "FAILED";
  durationMs: number;
  domain: string | null;
  primaryAlias: string | null;
  mailboxUrl: string | null;
  workersDevUrl?: string | null;
  d1DatabaseId?: string | null;
  storageMode?: ByocStorageMode;
  /** Shown once upon initial generation or explicit rotation; never emailed or put in URLs. */
  oneTimeAccessKey?: string | null;
  recipientMode?: string | null;
  steps: ByocProvisionStep[];
  resources: Record<string, unknown>;
}

export interface ByocMailboxAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface ByocMailboxThreadItem {
  id: string;
  sender: string;
  senderName: string | null;
  subject: string;
  preview: string;
  direction: "IN" | "OUT";
  isRead: boolean;
  receivedAt: string;
}

export interface ByocMailboxCounts {
  inbox: number;
  unread: number;
  starred: number;
  sent: number;
  archived: number;
  spam: number;
  trash: number;
}

export type ByocAuthStatus =
  | "pass"
  | "fail"
  | "softfail"
  | "neutral"
  | "none"
  | "temperror"
  | "permerror";

export interface ByocAuthResults {
  spf: ByocAuthStatus;
  dkim: ByocAuthStatus;
  dmarc: ByocAuthStatus;
  raw: string | null;
}

export interface ByocMailboxDomainStat {
  domain: string;
  mailStatus: string;
  sendingStatus: string;
  primaryAlias: string | null;
  customDomain: string | null;
  accentColor: string | null;
  displayLabel: string | null;
  total: number;
  unread: number;
}

export interface ByocAliasCount {
  address: string;
  unread: number;
}

export interface ByocAssignment {
  messageId: string;
  assigneeEmail: string | null;
  status: "OPEN" | "PENDING" | "RESOLVED";
  updatedBy: string | null;
  updatedAt: string;
}

export interface ByocInternalNote {
  id: string;
  messageId: string;
  authorEmail: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export interface ByocCorrespondent {
  address: string;
  name: string | null;
  lastSeen: string;
  outgoing: boolean;
}

export interface ByocMailboxMessage {
  deliveries?: { address: string; status: string }[];
  id: string;
  sender: string;
  senderName: string | null;
  recipient: string;
  mailboxDomain?: string | null;
  mailboxAddress?: string | null;
  subject: string;
  preview: string;
  textBody?: string | null;
  htmlBody?: string | null;
  otpCode: string | null;
  rawKey?: string | null;
  direction?: "IN" | "OUT";
  threadKey?: string | null;
  threadCount?: number;
  authVerdict?: string | null;
  authResults?: ByocAuthResults | null;
  aiDecision?: MessageAiDecision | null;
  assignment?: ByocAssignment | null;
  notes?: ByocInternalNote[];
  hasAttachments?: boolean;
  isRead: boolean;
  starred: boolean;
  archived: boolean;
  trashed: boolean;
  isSpam?: boolean;
  messageIdHeader?: string | null;
  inReplyTo?: string | null;
  attachments?: ByocMailboxAttachment[];
  thread?: ByocMailboxThreadItem[];
  receivedAt: string;
}

export interface ByocMailboxAlias {
  address: string;
  label: string | null;
  fromName?: string | null;
  signatureHtml?: string | null;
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
  domain: z.string().trim().toLowerCase().max(253).optional(),
  label: z.string().trim().max(80).optional(),
  fromName: z.string().trim().max(120).nullable().optional(),
  signatureHtml: z.string().max(16_000).nullable().optional(),
});
export type ByocCreateAliasInput = z.infer<typeof ByocCreateAliasInputSchema>;

export const ByocPatchAliasInputSchema = z.object({
  label: z.string().trim().max(80).nullable().optional(),
  fromName: z.string().trim().max(120).nullable().optional(),
  signatureHtml: z.string().max(16_000).nullable().optional(),
  status: z.enum(["ACTIVE", "PAUSED"]).optional(),
});
export type ByocPatchAliasInput = z.infer<typeof ByocPatchAliasInputSchema>;

export const ByocPatchDomainInputSchema = z.object({
  accentColor: z
    .union([
      z.null(),
      z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Expected a #rrggbb hex color"),
    ])
    .optional(),
  displayLabel: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(48, "Display label must be 48 characters or fewer")
        .transform((v) => (v.length === 0 ? null : v)),
    ])
    .optional(),
  setPrimary: z.boolean().optional(),
});
export type ByocPatchDomainInput = z.infer<typeof ByocPatchDomainInputSchema>;

export const ByocMarkAllReadInputSchema = z.object({
  folder: z
    .enum(["inbox", "unread", "starred", "sent", "archived", "spam", "trash", "all"])
    .default("inbox"),
  domain: z.string().trim().toLowerCase().max(253).optional(),
  alias: z.string().trim().toLowerCase().max(320).optional(),
  q: z.string().trim().max(200).optional(),
});
export type ByocMarkAllReadInput = z.infer<typeof ByocMarkAllReadInputSchema>;

export const ByocPatchMessageInputSchema = z.object({
  isRead: z.boolean().optional(),
  starred: z.boolean().optional(),
  archived: z.boolean().optional(),
  trashed: z.boolean().optional(),
  isSpam: z.boolean().optional(),
});
export type ByocPatchMessageInput = z.infer<typeof ByocPatchMessageInputSchema>;

export const ByocBulkMessagesInputSchema = z.object({
  ids: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
  action: z.enum(["read", "unread", "star", "unstar", "archive", "unarchive", "trash", "untrash", "spam", "not_spam", "delete"]),
});
export type ByocBulkMessagesInput = z.infer<typeof ByocBulkMessagesInputSchema>;

export const ByocSendEmailInputSchema = z.object({
  from: z.string().trim().toLowerCase().email().max(320),
  fromName: z.string().trim().max(120).optional(),
  to: z.array(z.string().trim().email().max(320)).min(1).max(50),
  cc: z.array(z.string().trim().email().max(320)).max(50).optional(),
  bcc: z.array(z.string().trim().email().max(320)).max(50).optional(),
  subject: z.string().trim().min(1).max(500),
  text: z.string().max(500_000).optional(),
  html: z.string().max(500_000).optional(),
  inReplyTo: z.string().trim().max(512).optional(),
  references: z.array(z.string().trim().max(512)).max(20).optional(),
}).refine(
  ({ to, cc, bcc }) => to.length + (cc?.length ?? 0) + (bcc?.length ?? 0) <= SEND_LIMITS.maxRecipients,
  "Too many recipients across To, Cc and Bcc",
);
export type ByocSendEmailInput = z.infer<typeof ByocSendEmailInputSchema>;

export interface ByocCapabilityCheck {
  capability:
    | "account"
    | "zones"
    | "zone_settings"
    | "workers"
    | "d1"
    | "r2"
    | "queues"
    | "vectorize"
    | "dns"
    | "email_routing"
    | "email_sending";
  ok: boolean;
  required?: boolean;
  /** Indicates whether the probe verified read access only (write is verified on deploy). */
  verifiedScope?: "read" | "write" | "unknown";
  permission: string;
  detail?: string;
}

export interface ByocDiscoveredZoneSummary {
  id: string;
  name: string;
  status: string;
  type: string;
  accountId?: string;
}

export interface ByocAccountSummary {
  id: string;
  name: string;
}

export interface ByocDomainSummary {
  id: string;
  cfZoneId: string;
  name: string;
  zoneStatus: string;
  workerName: string;
  customDomain: string | null;
  workersDevUrl: string | null;
  mailStatus: string;
  sendingDomain: string | null;
  sendingStatus: string;
  eventSubscriptionId: string | null;
  tlsStatus: string;
  primaryAlias: string | null;
  accentColor?: string | null;
  displayLabel?: string | null;
  updatedAt: string;
}

export type ByocStepErrorCode =
  | "MISSING_PERMISSION"
  | "MX_CONFLICT"
  | "DMARC_CONFLICT"
  | "SENDING_UNAVAILABLE"
  | "CLOUDFLARE_API";

export interface ByocStepRemediation {
  action: string;
  permissionKey?: string;
  takeoverField?: "allowTakeover" | "allowCustomDomainTakeover";
  label?: string;
}

export interface ByocProvisionStep {
  id: string;
  label: string;
  status: "pending" | "running" | "ok" | "created" | "existing" | "skipped" | "blocked" | "failed";
  detail: string;
  errorCode?: ByocStepErrorCode;
  remediation?: ByocStepRemediation;
}

export interface ByocConnectionSummary {
  connected: boolean;
  cfAccountId: string | null;
  cfAccountName: string | null;
  authType?: "api_token" | "oauth" | null;
  storageMode: ByocStorageMode | null;
  hasStoredToken: boolean;
  tokenHint: string | null;
  status: string | null;
  d1DatabaseId?: string | null;
  workerName?: string | null;
  customDomain?: string | null;
  workersDevUrl?: string | null;
  zoneId?: string | null;
  primaryDomain?: string | null;
  primaryAlias?: string | null;
  sendingDomain?: string | null;
  sendingStatus?: string | null;
  recipientMode?: string | null;
  sendingQuotaDaily?: number | null;
  r2Ready?: boolean;
  tokenVerified?: boolean;
  tokenType?: "user" | "account" | "unknown";
  missingRequired?: string[];
  saved?: boolean;
  capabilities: ByocCapabilityCheck[];
  accounts?: ByocAccountSummary[];
  zones: ByocDiscoveredZoneSummary[];
  domains?: ByocDomainSummary[];
  lastVerifiedAt: string | null;
}

export interface WorkspaceListItem {
  id: string;
  slug: string;
  name: string;
  plan: WorkspacePlan;
  effectivePlan: WorkspacePlan;
  role: WorkspaceRole;
  mode: "BYOC" | "SELF_HOSTED";
  domainsCount: number;
  active: boolean;
}

export interface SaasSessionView {
  authenticated: boolean;
  authMode: "cloudflare-access" | "saas-session" | "dev-bypass" | "unauthenticated";
  saasRegistrationOpen: boolean;
  controlPlaneOnly?: boolean;
  isOperator?: boolean;
  googleOAuthEnabled?: boolean;
  cloudflareOAuthEnabled?: boolean;
  emailSendingAvailable?: boolean;
  user: {
    id: string;
    email: string;
    displayName: string | null;
    emailVerified?: boolean;
    hasPassword?: boolean;
    avatarUrl?: string | null;
  } | null;
  workspace: {
    id: string;
    slug: string;
    name: string;
    plan: WorkspacePlan;
    effectivePlan?: WorkspacePlan;
    role: WorkspaceRole;
    mode: "BYOC" | "SELF_HOSTED";
  } | null;
  workspaces?: WorkspaceListItem[];
  byoc: ByocConnectionSummary | null;
}
