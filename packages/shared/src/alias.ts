import { z } from "zod";
import { AliasStatus, LocalPartMode } from "./enums";
import { SIGNATURE_HTML_MAX_LENGTH } from "./mail-v4";
export {
  LOCAL_PART_MAX_LENGTH,
  LABEL_MAX_LENGTH,
  NOTES_MAX_LENGTH,
  RESERVED_LOCAL_PARTS,
  EN_LOCAL_PART,
  isValidLocalPart,
  normalizeLocalPartInput,
  localPartProblem,
  isUsableLocalPartInput,
  sanitizeServicePrefix,
  type LocalPartPhrases,
} from "./constants";
import {
  LABEL_MAX_LENGTH,
  NOTES_MAX_LENGTH,
  isValidLocalPart,
  normalizeLocalPartInput,
  localPartProblem,
  sanitizeServicePrefix,
} from "./constants";

export const AliasSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  domainName: z.string().optional(),
  localPart: z.string(),
  address: z.string(),
  label: z.string().nullable(),
  notes: z.string().nullable().default(null),
  signatureHtml: z.string().nullable().optional(),
  pinned: z.boolean().default(false),
  archived: z.boolean().default(false),
  status: z.nativeEnum(AliasStatus),
  messageCount: z.number().int().nonnegative().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Alias = z.infer<typeof AliasSchema>;

/**
 * A person's input, normalized before it is judged: `Tung` is not a mistake to be rejected,
 * it is `tung`. The reason that comes back is the one they can act on, and the route stores
 * the normalized value so the address can never be unreachable because of its case.
 */
const customLocalPart = z
  .string()
  .transform(normalizeLocalPartInput)
  .superRefine((value, ctx) => {
    const problem = localPartProblem(value);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const servicePrefix = z
  .string()
  .min(1)
  .max(30)
  .transform((v) => sanitizeServicePrefix(v))
  .refine((v) => v.length > 0 && isValidLocalPart(`${v}-x`), {
    message: "Service label produces an invalid prefix",
  });

export const CreateAliasSchema = z.discriminatedUnion("mode", [
  z.object({
    domainId: z.string().min(1),
    mode: z.literal(LocalPartMode.Random),
    label: z.string().max(LABEL_MAX_LENGTH).nullish(),
  }),
  z.object({
    domainId: z.string().min(1),
    mode: z.literal(LocalPartMode.ServiceRandom),
    service: servicePrefix,
    label: z.string().max(LABEL_MAX_LENGTH).nullish(),
  }),
  z.object({
    domainId: z.string().min(1),
    mode: z.literal(LocalPartMode.Custom),
    localPart: customLocalPart,
    label: z.string().max(LABEL_MAX_LENGTH).nullish(),
  }),
]);
export type CreateAliasInput = z.input<typeof CreateAliasSchema>;
export type CreateAliasParsed = z.output<typeof CreateAliasSchema>;

/** PATCH /api/aliases/:id — every field is optional; at least one must be sent. */
export const UpdateAliasSchema = z
  .object({
    label: z.string().max(LABEL_MAX_LENGTH).nullable().optional(),
    notes: z.string().max(NOTES_MAX_LENGTH).nullable().optional(),
    signatureHtml: z.string().max(SIGNATURE_HTML_MAX_LENGTH).nullable().optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to update" });
export type UpdateAliasInput = z.infer<typeof UpdateAliasSchema>;

/** What has arrived at one alias — the timeline on its detail page. */
export const AliasStatsSchema = z.object({
  messages: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  firstReceivedAt: z.string().nullable(),
  lastReceivedAt: z.string().nullable(),
  senders: z.array(z.object({ name: z.string(), count: z.number().int().nonnegative() })).default([]),
});
export type AliasStats = z.infer<typeof AliasStatsSchema>;

export const AliasDetailSchema = z.object({ alias: AliasSchema, stats: AliasStatsSchema });
export type AliasDetail = z.infer<typeof AliasDetailSchema>;

/**
 * One row of an aliases export, and everything an import may add: the address, a label,
 * and the note that says where it was used. Status, pinning and archive state are
 * deliberately absent — an import decides what exists, not how the owner has arranged it.
 */
export const AliasExportRowSchema = z.object({
  address: z.string().min(3).max(254),
  label: z.string().max(LABEL_MAX_LENGTH).nullable().optional(),
  notes: z.string().max(NOTES_MAX_LENGTH).nullable().optional(),
});
export type AliasExportRow = z.infer<typeof AliasExportRowSchema>;

export const ImportAliasesInputSchema = z.object({
  aliases: z.array(AliasExportRowSchema).min(1).max(500),
});
export type ImportAliasesInput = z.infer<typeof ImportAliasesInputSchema>;

/** What an import did, so the screen can say exactly what happened rather than "done". */
export const ImportAliasesResultSchema = z.object({
  created: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  invalid: z.array(z.string()).default([]),
});
export type ImportAliasesResult = z.infer<typeof ImportAliasesResultSchema>;

/** DELETE /api/aliases/:id — `purgeMessages` also removes its stored mail. */
export const DeleteAliasSchema = z.object({
  purgeMessages: z.boolean().default(false),
});
export type DeleteAliasInput = z.infer<typeof DeleteAliasSchema>;
