import { z } from "zod";
import { FirewallLaneSchema } from "./alias-firewall";

/**
 * The Screener (Sàng lọc). Mail from a sender this mailbox has never dealt with waits here
 * until the owner allows the sender (their mail goes to the inbox from now on) or blocks
 * them (their mail goes straight to Trash). Decisions are per address, or per domain.
 */
export const SenderDecisionValueSchema = z.enum(["allow", "block"]);
export type SenderDecisionValue = z.infer<typeof SenderDecisionValueSchema>;

export const SenderDecisionScopeSchema = z.enum(["address", "domain"]);
export type SenderDecisionScope = z.infer<typeof SenderDecisionScopeSchema>;

export const SenderDecisionSchema = z.object({
  id: z.string(),
  scope: SenderDecisionScopeSchema,
  /** Lower-cased address, or bare domain for a domain decision. */
  value: z.string(),
  decision: SenderDecisionValueSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SenderDecision = z.infer<typeof SenderDecisionSchema>;

export const ScreenerMessageRefSchema = z.object({
  id: z.string(),
  subject: z.string().nullable(),
  preview: z.string().nullable(),
  receivedAt: z.string(),
  isRead: z.boolean(),
  aliasAddress: z.string().nullable(),
});
export type ScreenerMessageRef = z.infer<typeof ScreenerMessageRefSchema>;

/** One card in the Screener: a first-time sender and the mail they sent so far. */
export const ScreenerSenderSchema = z.object({
  /** Lower-cased sender address; the key every decision is made on. */
  sender: z.string(),
  /** Display name from the newest message's From header, when it had one. */
  name: z.string().nullable(),
  domain: z.string(),
  count: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  latestAt: z.string(),
  /** Newest first, at most three. */
  messages: z.array(ScreenerMessageRefSchema),
  /** False for public mailbox providers (gmail.com …) where a whole-domain decision is refused. */
  domainDecisionAllowed: z.boolean(),
});
export type ScreenerSender = z.infer<typeof ScreenerSenderSchema>;

export const ScreenerListSchema = z.object({
  enabled: z.boolean(),
  senders: z.array(ScreenerSenderSchema),
  totalSenders: z.number().int().nonnegative(),
  totalMessages: z.number().int().nonnegative(),
  /** Alias Firewall: one lane per alias a stranger wrote to (a possible leak). */
  leaks: z.array(FirewallLaneSchema).default([]),
  /** Messages held across every alias lane. */
  leakHeld: z.number().int().nonnegative().default(0),
});
export type ScreenerList = z.infer<typeof ScreenerListSchema>;

export const ScreenerDecideInputSchema = z.object({
  sender: z.string().trim().min(3).max(320),
  decision: SenderDecisionValueSchema,
  /** `domain` applies the decision to every address at the sender's domain. */
  scope: SenderDecisionScopeSchema.default("address"),
});
export type ScreenerDecideInput = z.infer<typeof ScreenerDecideInputSchema>;

export const ScreenerDecideResultSchema = z.object({
  decision: SenderDecisionSchema,
  /** Messages the decision moved out of the Screener (to the inbox, or to Trash). */
  moved: z.number().int().nonnegative(),
});
export type ScreenerDecideResult = z.infer<typeof ScreenerDecideResultSchema>;

export const ScreenerUndoResultSchema = z.object({
  removed: z.boolean(),
  /** Messages returned to the Screener. */
  returned: z.number().int().nonnegative(),
});
export type ScreenerUndoResult = z.infer<typeof ScreenerUndoResultSchema>;

export const ScreenerSettingsInputSchema = z.object({ enabled: z.boolean() });
export type ScreenerSettingsInput = z.infer<typeof ScreenerSettingsInputSchema>;

export const ScreenerSettingsResultSchema = z.object({
  enabled: z.boolean(),
  /** Messages released to the inbox when the Screener was turned off. */
  released: z.number().int().nonnegative(),
});
export type ScreenerSettingsResult = z.infer<typeof ScreenerSettingsResultSchema>;
