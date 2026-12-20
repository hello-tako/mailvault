import { z } from "zod";
import { SAAS_PLAN_CATALOG, type PlanEntitlements } from "./constants";
import { CF_HEX_ID_RE, WorkspacePlanSchema } from "./saas";

// ── Commercial SaaS Plans & Billing (Dodo Payments / SePay VietQR) ─────────

export const SaasPlanTierSchema = WorkspacePlanSchema;
export type SaasPlanTier = z.infer<typeof SaasPlanTierSchema>;

export const PaidPlanTierSchema = z.enum(["PRO", "TEAM", "AGENCY"]);
export type PaidPlanTier = z.infer<typeof PaidPlanTierSchema>;

/** Only active, fully verified payment providers are exposed on the public API. */
export const BillingProviderSchema = z.enum(["dodo", "sepay"]);
export type BillingProvider = z.infer<typeof BillingProviderSchema>;

/** Historical provider union preserved for reading legacy invoice rows. */
export const StoredBillingProviderSchema = z.enum(["dodo", "sepay", "stripe", "polar"]);
export type StoredBillingProvider = z.infer<typeof StoredBillingProviderSchema>;

export { SAAS_PLAN_CATALOG, type PlanEntitlements };

export const BillingCheckoutInputSchema = z.object({
  plan: PaidPlanTierSchema,
  provider: BillingProviderSchema,
  returnUrl: z.string().url().max(512).optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});
export type BillingCheckoutInput = z.infer<typeof BillingCheckoutInputSchema>;

export const BillingInvoiceSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  provider: StoredBillingProviderSchema,
  providerRef: z.string().nullable(),
  plan: SaasPlanTierSchema,
  amountCents: z.number().int().nonnegative(),
  currency: z.string(),
  status: z.enum(["PENDING", "PAID", "FAILED", "REFUNDED", "EXPIRED"]),
  paymentCode: z.string().nullable(),
  checkoutUrl: z.string().nullable(),
  qrUrl: z.string().nullable(),
  expiresAt: z.string().nullable().optional(),
  paidAt: z.string().nullable(),
  createdAt: z.string(),
  /** Present on checkout response: `"changed"` when an existing subscription switched plans inline. */
  mode: z.enum(["redirect", "qr", "changed"]).optional(),
});
export type BillingInvoice = z.infer<typeof BillingInvoiceSchema>;

export interface WorkspaceBillingSummary {
  plan: SaasPlanTier;
  effectivePlan: SaasPlanTier;
  provider: "manual" | StoredBillingProvider;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  hasCustomerPortal: boolean;
  canCancel: boolean;
  isSelfHostedExempt: boolean;
  entitlements: PlanEntitlements;
  usage: {
    seats: number;
    domains: number;
    sendsToday: number;
    aiRequestsToday: number;
    aliases?: {
      used: number;
      limit: number;
    };
  };
  providersConfigured: {
    dodo: boolean;
    sepay: boolean;
  };
  sepayBank: {
    bankCode: string;
    accountNumber: string;
    accountName: string | null;
  } | null;
  invoices: BillingInvoice[];
}

// ── BYOC Fleet Worker Bundle Uploader & Rolling Auto-Updater ────────────────

export const PublishFleetReleaseInputSchema = z.object({
  version: z
    .string()
    .trim()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?$/i, "Expected SemVer like 2.1.0"),
  channel: z.enum(["stable", "beta", "canary"]).default("stable"),
  scriptSource: z.string().min(200).max(5_000_000),
  changelog: z.string().max(4000).optional(),
  signature: z.string().trim().min(32).max(512).optional(),
});
export type PublishFleetReleaseInput = z.infer<typeof PublishFleetReleaseInputSchema>;

export const FleetDeployInputSchema = z.object({
  version: z.string().trim().min(1).max(64).optional(),
  workerName: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}$/, "Lowercase letters, numbers, and hyphens")
    .default("mail-vault"),
  customDomain: z.string().trim().max(253).optional(),
  zoneId: z.string().trim().regex(CF_HEX_ID_RE, "Expected 32-character hex Cloudflare zone ID").optional(),
  apiToken: z.string().trim().min(10).max(512).optional(),
  accountId: z.string().trim().regex(CF_HEX_ID_RE, "Expected 32-character hex Cloudflare account ID").optional(),
  d1DatabaseId: z.string().trim().max(128).optional(),
  r2BucketName: z.string().trim().max(128).default("mail-vault-storage"),
  attachR2: z.boolean().optional(),
  rotateAccessKey: z.boolean().optional(),
});
export type FleetDeployInput = z.infer<typeof FleetDeployInputSchema>;

export const FleetRolloutInputSchema = z.object({
  targetVersion: z.string().trim().min(1).max(64),
  batchSize: z.number().int().min(1).max(50).default(10),
  dryRun: z.boolean().default(false),
});
export type FleetRolloutInput = z.infer<typeof FleetRolloutInputSchema>;

export interface FleetRelease {
  version: string;
  channel: "stable" | "beta" | "canary";
  sha256: string;
  sizeBytes: number;
  changelog: string | null;
  publishedAt: string;
}

export interface FleetNode {
  id: string;
  workspaceId: string;
  cfAccountId: string;
  workerName: string;
  customDomain: string | null;
  currentVersion: string | null;
  targetVersion: string | null;
  rolloutStatus: "IDLE" | "DEPLOYING" | "HEALTHY" | "FAILED";
  lastDeployedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

// ── Shared Team Inbox (Assignments, SLA, Presence, Per-Alias RBAC & Notes) ──

export const SharedTicketStatusSchema = z.enum(["OPEN", "PENDING", "RESOLVED"]);
export type SharedTicketStatus = z.infer<typeof SharedTicketStatusSchema>;

export const SharedTicketPrioritySchema = z.enum(["NORMAL", "HIGH", "URGENT"]);
export type SharedTicketPriority = z.infer<typeof SharedTicketPrioritySchema>;

export const MessageAssignmentInputSchema = z.object({
  assigneeEmail: z.string().trim().toLowerCase().email().nullable().optional(),
  status: SharedTicketStatusSchema.optional(),
  priority: SharedTicketPrioritySchema.optional(),
  slaDueAt: z.string().datetime().nullable().optional(),
});
export type MessageAssignmentInput = z.infer<typeof MessageAssignmentInputSchema>;

export const MessagePresenceInputSchema = z.object({
  mode: z.enum(["viewing", "replying"]).default("viewing"),
});
export type MessagePresenceInput = z.infer<typeof MessagePresenceInputSchema>;

export const AliasMemberRoleSchema = z.enum(["viewer", "responder", "manager"]);
export type AliasMemberRole = z.infer<typeof AliasMemberRoleSchema>;

export const AliasMemberPermissionInputSchema = z.object({
  memberEmail: z.string().trim().toLowerCase().email(),
  role: AliasMemberRoleSchema.default("responder"),
});
export type AliasMemberPermissionInput = z.infer<typeof AliasMemberPermissionInputSchema>;

export const InternalNoteInputSchema = z.object({
  body: z.string().trim().min(1).max(4000),
});
export type InternalNoteInput = z.infer<typeof InternalNoteInputSchema>;

export interface MessageAssignment {
  messageId: string;
  assigneeEmail: string | null;
  status: SharedTicketStatus;
  priority?: SharedTicketPriority;
  slaDueAt?: string | null;
  assignedBy: string | null;
  updatedAt: string;
}

export interface MessagePresenceViewer {
  actorEmail: string;
  mode: "viewing" | "replying";
  updatedAt: string;
}

export interface AliasMemberPermission {
  aliasId: string;
  memberEmail: string;
  role: AliasMemberRole;
  createdAt: string;
}

export interface MessageInternalNote {
  id: string;
  messageId: string;
  authorEmail: string;
  body: string;
  createdAt: string;
}

// ── SQLite Durable Objects Per-Mailbox Sharding ─────────────────────────────

export interface MailboxShardInfo {
  id: string;
  workspaceId: string;
  ownerEmail: string;
  shardName: string;
  engine: "D1" | "DO_SQLITE";
  status: "ACTIVE" | "MIGRATING" | "READY";
  messageCount: number;
  bytesEstimated: number;
  lastSyncedSeq: number;
  updatedAt: string;
}
