import { z } from "zod";

/**
 * Mailbox rules: owner-written sorting instructions evaluated when a message is committed.
 *
 * Two limits are deliberate. A rule may only *organise* — archive, pin, tag — never
 * delete, because an automated rule that destroys mail is the one failure mode this
 * project promises not to have (SECURITY.md §10). And a rule never creates an alias:
 * acceptance of mail is decided by the alias table alone.
 */

export const RuleMatchSchema = z
  .object({
    /** Exact sender domain after the @, compared case-insensitively. */
    senderDomain: z.string().min(1).max(253).optional(),
    subjectContains: z.string().min(1).max(120).optional(),
    aliasId: z.string().min(1).optional(),
    domainId: z.string().min(1).optional(),
    hasCode: z.boolean().optional(),
    hasAttachment: z.boolean().optional(),
  })
  .refine((m) => Object.keys(m).length > 0, { message: "A rule needs at least one condition" });

export const RuleExtractModeSchema = z.enum(["otp_and_links", "invoice_json", "summary_json"]);
export type RuleExtractMode = z.infer<typeof RuleExtractModeSchema>;

export const RuleActionSchema = z
  .object({
    /** Out of the working list, never deleted. */
    archive: z.boolean().optional(),
    tag: z.string().min(1).max(60).optional(),
    /** Programmable Mail: extract structured JSON from matched messages. */
    extractMode: RuleExtractModeSchema.optional(),
    /** Optional HTTPS webhook URL receiving signed HMAC-SHA256 JSON deliveries. */
    webhookUrl: z.string().trim().url().max(512).optional(),
  })
  .refine((a) => Object.keys(a).length > 0, { message: "A rule has to do something" });

export const CreateRuleSchema = z.object({
  match: RuleMatchSchema,
  action: RuleActionSchema,
  enabled: z.boolean().default(true),
});
export type RuleMatch = z.infer<typeof RuleMatchSchema>;
export type RuleAction = z.infer<typeof RuleActionSchema>;
export type CreateRuleInput = z.input<typeof CreateRuleSchema>;

export const UpdateRuleSchema = z.object({
  match: RuleMatchSchema.optional(),
  action: RuleActionSchema.optional(),
  enabled: z.boolean().optional(),
});

export const RuleSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  match: RuleMatchSchema,
  action: RuleActionSchema,
  hits: z.number().int().nonnegative(),
  lastHitAt: z.string().nullable(),
  createdAt: z.string(),
});
export type Rule = z.infer<typeof RuleSchema>;

export { EN_RULE, describeRule, type RulePhrases } from "./constants";
