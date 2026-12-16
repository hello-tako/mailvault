import { z } from "zod";

export const SIGNATURE_HTML_MAX_LENGTH = 4000;

export const MailTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
  subject: z.string(),
  bodyText: z.string(),
  bodyHtml: z.string().nullable().default(null),
  shortcut: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MailTemplate = z.infer<typeof MailTemplateSchema>;

export const CreateMailTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  subject: z.string().max(300).default(""),
  bodyText: z.string().max(40_000).default(""),
  bodyHtml: z.string().max(60_000).nullable().optional(),
  shortcut: z
    .string()
    .trim()
    .max(32)
    .regex(/^[a-z0-9_-]+$/i, "Use letters, numbers, dashes or underscores")
    .nullable()
    .optional(),
});
export type CreateMailTemplateInput = z.infer<typeof CreateMailTemplateInputSchema>;

export const UpdateMailTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  subject: z.string().max(300).optional(),
  bodyText: z.string().max(40_000).optional(),
  bodyHtml: z.string().max(60_000).nullable().optional(),
  shortcut: z
    .string()
    .trim()
    .max(32)
    .regex(/^[a-z0-9_-]+$/i, "Use letters, numbers, dashes or underscores")
    .nullable()
    .optional(),
});
export type UpdateMailTemplateInput = z.infer<typeof UpdateMailTemplateInputSchema>;

export const CalendarRsvpStatusSchema = z.enum(["ACCEPTED", "TENTATIVE", "DECLINED"]);
export type CalendarRsvpStatus = z.infer<typeof CalendarRsvpStatusSchema>;

export const CalendarRsvpInputSchema = z.object({
  status: CalendarRsvpStatusSchema,
  note: z.string().trim().max(1000).optional(),
});
export type CalendarRsvpInput = z.infer<typeof CalendarRsvpInputSchema>;

export const CalendarRsvpRecordSchema = z.object({
  id: z.string(),
  messageId: z.string(),
  eventUid: z.string(),
  organizer: z.string().nullable(),
  summary: z.string().nullable(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  location: z.string().nullable(),
  status: CalendarRsvpStatusSchema,
  replyMessageId: z.string().nullable(),
  respondedAt: z.string(),
});
export type CalendarRsvpRecord = z.infer<typeof CalendarRsvpRecordSchema>;

export const ContactRecordSchema = z.object({
  id: z.string(),
  address: z.string(),
  name: z.string().nullable(),
  note: z.string().nullable(),
  isVip: z.boolean().default(false),
  org: z.string().nullable().default(null),
  phone: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ContactRecord = z.infer<typeof ContactRecordSchema>;

export const UpsertContactInputSchema = z.object({
  address: z.string().trim().max(254).toLowerCase().regex(/^[^@\s]+@[^@\s]+$/, "one email address"),
  name: z.string().trim().max(120).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
  isVip: z.boolean().optional(),
  org: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(48).nullable().optional(),
});
export type UpsertContactInput = z.infer<typeof UpsertContactInputSchema>;

export const UpdateContactInputSchema = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
  isVip: z.boolean().optional(),
  org: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(48).nullable().optional(),
});
export type UpdateContactInput = z.infer<typeof UpdateContactInputSchema>;
