import { z } from "zod";

// ── Commercial SaaS Plans & Billing (Dodo Payments / SePay VietQR / Stripe / Polar) ─────────

export const SaasPlanTierSchema = z.enum(["FREE", "PRO", "TEAM", "AGENCY"]);
export type SaasPlanTier = z.infer<typeof SaasPlanTierSchema>;

export const BillingProviderSchema = z.enum(["dodo", "sepay", "stripe", "polar"]);
export type BillingProvider = z.infer<typeof BillingProviderSchema>;

export interface PlanEntitlements {
  tier: SaasPlanTier;
  name: string;
  priceUsdMonthly: number;
  priceVndMonthly: number;
  seatsLimit: number;
  domainsLimit: number;
  sendsPerDayLimit: number;
  byocFleetAutoUpdate: boolean;
  sharedInbox: boolean;
  doSqliteSharding: boolean;
}

export const SAAS_PLAN_CATALOG: Record<SaasPlanTier, PlanEntitlements> = {
  FREE: {
    tier: "FREE",
    name: "Starter BYOC",
    priceUsdMonthly: 0,
    priceVndMonthly: 0,
    seatsLimit: 1,
    domainsLimit: 1,
    sendsPerDayLimit: 50,
    byocFleetAutoUpdate: false,
    sharedInbox: false,
    doSqliteSharding: false,
  },
  PRO: {
    tier: "PRO",
    name: "Pro Sovereign",
    priceUsdMonthly: 9,
    priceVndMonthly: 229_000,
    seatsLimit: 3,
    domainsLimit: 5,
    sendsPerDayLimit: 300,
    byocFleetAutoUpdate: true,
    sharedInbox: true,
    doSqliteSharding: false,
  },
  TEAM: {
    tier: "TEAM",
    name: "Team Shared Mail",
    priceUsdMonthly: 29,
    priceVndMonthly: 729_000,
    seatsLimit: 15,
    domainsLimit: 25,
    sendsPerDayLimit: 1000,
    byocFleetAutoUpdate: true,
    sharedInbox: true,
    doSqliteSharding: true,
  },
  AGENCY: {
    tier: "AGENCY",
    name: "Agency Fleet Enterprise",
    priceUsdMonthly: 79,
    priceVndMonthly: 1_990_000,
    seatsLimit: 100,
    domainsLimit: 250,
    sendsPerDayLimit: 1000,
    byocFleetAutoUpdate: true,
    sharedInbox: true,
    doSqliteSharding: true,
  },
};

export const BillingCheckoutInputSchema = z.object({
  plan: z.enum(["PRO", "TEAM", "AGENCY"]),
  provider: BillingProviderSchema,
  returnUrl: z.string().url().optional(),
});
export type BillingCheckoutInput = z.infer<typeof BillingCheckoutInputSchema>;

export const BillingInvoiceSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  provider: BillingProviderSchema,
  providerRef: z.string().nullable(),
  plan: SaasPlanTierSchema,
  amountCents: z.number().int().nonnegative(),
  currency: z.string(),
  status: z.enum(["PENDING", "PAID", "FAILED", "REFUNDED"]),
  paymentCode: z.string().nullable(),
  checkoutUrl: z.string().nullable(),
  qrUrl: z.string().nullable(),
  paidAt: z.string().nullable(),
  createdAt: z.string(),
});
export type BillingInvoice = z.infer<typeof BillingInvoiceSchema>;

export interface WorkspaceBillingSummary {
  plan: SaasPlanTier;
  provider: "manual" | BillingProvider;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED";
  currentPeriodEnd: string | null;
  entitlements: PlanEntitlements;
  providersConfigured: {
    dodo: boolean;
    stripe: boolean;
    polar: boolean;
    sepay: boolean;
  };
  invoices: BillingInvoice[];
}

// ── BYOC Fleet Worker Bundle Uploader & Rolling Auto-Updater ────────────────

export const PublishFleetReleaseInputSchema = z.object({
  version: z
    .string()
    .trim()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?$/i, "Expected SemVer like 2.1.0"),
  channel: z.enum(["stable", "beta", "canary"]).default("stable"),
  scriptSource: z.string().min(20).max(5_000_000),
  changelog: z.string().max(4000).optional(),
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
  apiToken: z.string().trim().min(10).max(512).optional(),
  accountId: z.string().trim().min(8).max(64).optional(),
  d1DatabaseId: z.string().trim().max(128).optional(),
  r2BucketName: z.string().trim().max(128).default("mail-vault-storage"),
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

// ── Shared Team Inbox (Assignments & Internal Notes) ────────────────────────

export const SharedTicketStatusSchema = z.enum(["OPEN", "PENDING", "RESOLVED"]);
export type SharedTicketStatus = z.infer<typeof SharedTicketStatusSchema>;

export const MessageAssignmentInputSchema = z.object({
  assigneeEmail: z.string().trim().toLowerCase().email().nullable().optional(),
  status: SharedTicketStatusSchema.optional(),
});
export type MessageAssignmentInput = z.infer<typeof MessageAssignmentInputSchema>;

export const InternalNoteInputSchema = z.object({
  body: z.string().trim().min(1).max(4000),
});
export type InternalNoteInput = z.infer<typeof InternalNoteInputSchema>;

export interface MessageAssignment {
  messageId: string;
  assigneeEmail: string | null;
  status: SharedTicketStatus;
  assignedBy: string | null;
  updatedAt: string;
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
