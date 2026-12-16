import { z } from "zod";

export const InboxCategoryTabSchema = z.enum([
  "primary",
  "updates",
  "finance",
  "promotions",
  "social",
]);
export type InboxCategoryTab = z.infer<typeof InboxCategoryTabSchema>;

export const MessageFolderSchema = z.enum(["inbox", "trash", "spam", "snoozed", "all"]);
export type MessageFolder = z.infer<typeof MessageFolderSchema>;

export const LabelColorRegex = /^#[0-9a-fA-F]{6}$/;

export const LabelTagSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  color: z.string(),
});
export type LabelTag = z.infer<typeof LabelTagSchema>;

export const LabelSchema = LabelTagSchema.extend({
  description: z.string().nullable().default(null),
  messageCount: z.number().int().nonnegative().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Label = z.infer<typeof LabelSchema>;

export const CreateLabelInputSchema = z.object({
  name: z.string().trim().min(1).max(48),
  color: z.string().trim().regex(LabelColorRegex, "Expected hex color like #6366f1").default("#6366f1"),
  description: z.string().trim().max(160).optional(),
});
export type CreateLabelInput = z.infer<typeof CreateLabelInputSchema>;

export const UpdateLabelInputSchema = z.object({
  name: z.string().trim().min(1).max(48).optional(),
  color: z.string().trim().regex(LabelColorRegex, "Expected hex color like #6366f1").optional(),
  description: z.string().trim().max(160).nullable().optional(),
});
export type UpdateLabelInput = z.infer<typeof UpdateLabelInputSchema>;

export const MessageLabelsPatchSchema = z.object({
  addLabelIds: z.array(z.string().min(1)).max(50).default([]),
  removeLabelIds: z.array(z.string().min(1)).max(50).default([]),
});
export type MessageLabelsPatch = z.infer<typeof MessageLabelsPatchSchema>;

export const BulkLabelInputSchema = z.object({
  messageIds: z.array(z.string().min(1)).min(1).max(200),
  labelId: z.string().min(1),
  action: z.enum(["add", "remove"]),
});
export type BulkLabelInput = z.infer<typeof BulkLabelInputSchema>;

export const SnoozeInputSchema = z.object({
  until: z.string().datetime(),
});
export type SnoozeInput = z.infer<typeof SnoozeInputSchema>;

export const ThreadSummarySchema = z.object({
  id: z.string(),
  subject: z.string().nullable(),
  snippet: z.string().nullable(),
  participants: z.array(z.string()).default([]),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  hasAttachments: z.boolean(),
  starred: z.boolean(),
  aiCategory: z.string().nullable().default(null),
  lastMessageAt: z.string(),
  modSeq: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

export const FollowUpNudgeReasonSchema = z.enum(["needs_reply", "awaiting_reply"]);
export type FollowUpNudgeReason = z.infer<typeof FollowUpNudgeReasonSchema>;

/** Max scheduling & snooze horizon: 365 days (lifted from Queues' 24h cap via D1 + Workflows). */
export const MAX_SCHEDULE_HORIZON_SECONDS = 365 * 86_400;
