import { z } from "zod";

/**
 * Alias Firewall (Tường lửa alias). Each alias learns the sender domains it was made for;
 * mail from anyone else on that alias waits in that alias's lane in the Screener with a
 * "may have leaked" warning, and the alias can be burned (refused at SMTP) and replaced in
 * one tap. One-time codes are never held, and nothing is ever deleted.
 */

export const FirewallSenderStatusSchema = z.enum(["owner", "allowed", "blocked", "foreign"]);
export type FirewallSenderStatus = z.infer<typeof FirewallSenderStatusSchema>;

export const FirewallSenderSourceSchema = z.enum([
  "learned",
  "history",
  "declared",
  "otp",
  "user",
  "inherited",
  "seen",
]);
export type FirewallSenderSource = z.infer<typeof FirewallSenderSourceSchema>;

/** learning = still collecting rightful senders; armed = holding strangers; off; burned. */
export const FirewallStateSchema = z.enum(["learning", "armed", "off", "burned"]);
export type FirewallState = z.infer<typeof FirewallStateSchema>;

export const FirewallLevelSchema = z.enum(["clean", "watch", "leaked", "unknown"]);
export type FirewallLevel = z.infer<typeof FirewallLevelSchema>;

export const FirewallSenderSchema = z.object({
  domain: z.string(),
  status: FirewallSenderStatusSchema,
  source: FirewallSenderSourceSchema,
  authenticated: z.boolean(),
  messageCount: z.number().int().nonnegative(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});
export type FirewallSender = z.infer<typeof FirewallSenderSchema>;

/** The privacy score: 100 = only the sites it was made for write to it. */
export const FirewallScoreSchema = z.object({
  score: z.number().int().min(0).max(100).nullable(),
  level: FirewallLevelSchema,
  /** Distinct sender domains that wrote to the alias without being rightful. */
  leaks: z.number().int().nonnegative(),
  /** Messages still waiting in the alias's lane. */
  held: z.number().int().nonnegative(),
});
export type FirewallScore = z.infer<typeof FirewallScoreSchema>;

export const AliasFirewallSchema = z.object({
  aliasId: z.string(),
  address: z.string(),
  enabled: z.boolean(),
  state: FirewallStateSchema,
  madeFor: z.string().nullable(),
  /** When learning ends (ISO), while learning. */
  learnUntil: z.string().nullable(),
  burnedAt: z.string().nullable(),
  replacedBy: z.object({ id: z.string(), address: z.string() }).nullable(),
  replaces: z.object({ id: z.string(), address: z.string() }).nullable(),
  senders: z.array(FirewallSenderSchema),
  score: FirewallScoreSchema,
});
export type AliasFirewall = z.infer<typeof AliasFirewallSchema>;

/** One alias in the alias list: just enough for a chip. */
export const AliasFirewallSummarySchema = z.object({
  aliasId: z.string(),
  state: FirewallStateSchema,
  madeFor: z.string().nullable(),
  owners: z.array(z.string()),
  score: FirewallScoreSchema,
});
export type AliasFirewallSummary = z.infer<typeof AliasFirewallSummarySchema>;

export const FirewallLaneMessageSchema = z.object({
  id: z.string(),
  subject: z.string().nullable(),
  preview: z.string().nullable(),
  receivedAt: z.string(),
  isRead: z.boolean(),
});
export type FirewallLaneMessage = z.infer<typeof FirewallLaneMessageSchema>;

/** A stranger writing to an alias: grouped by registrable domain. */
export const FirewallLaneSenderSchema = z.object({
  domain: z.string(),
  /** The newest sender address at that domain, and its display name. */
  sender: z.string(),
  name: z.string().nullable(),
  count: z.number().int().nonnegative(),
  latestAt: z.string(),
  messages: z.array(FirewallLaneMessageSchema),
});
export type FirewallLaneSender = z.infer<typeof FirewallLaneSenderSchema>;

/** One alias's lane in the Screener: who it was made for, and who is writing instead. */
export const FirewallLaneSchema = z.object({
  aliasId: z.string(),
  address: z.string(),
  label: z.string().nullable(),
  madeFor: z.string().nullable(),
  /** Rightful sender domains (owner + allowed), most used first. */
  owners: z.array(z.string()),
  burned: z.boolean(),
  senders: z.array(FirewallLaneSenderSchema),
  held: z.number().int().nonnegative(),
});
export type FirewallLane = z.infer<typeof FirewallLaneSchema>;

export const FirewallLanesSchema = z.object({
  lanes: z.array(FirewallLaneSchema),
  totalHeld: z.number().int().nonnegative(),
});
export type FirewallLanes = z.infer<typeof FirewallLanesSchema>;

export const FirewallSenderDecisionSchema = z.object({
  domain: z.string().trim().min(3).max(320),
  decision: z.enum(["allow", "block"]),
});
export type FirewallSenderDecision = z.infer<typeof FirewallSenderDecisionSchema>;

export const FirewallSenderDecisionResultSchema = z.object({
  domain: z.string(),
  moved: z.number().int().nonnegative(),
});
export type FirewallSenderDecisionResult = z.infer<typeof FirewallSenderDecisionResultSchema>;

export const FirewallUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  /** A site domain or URL; empty string or null clears it. */
  madeFor: z.string().trim().max(300).nullable().optional(),
});
export type FirewallUpdate = z.infer<typeof FirewallUpdateSchema>;

export const FirewallBurnResultSchema = z.object({
  burned: z.object({ id: z.string(), address: z.string() }),
  replacement: z.object({ id: z.string(), address: z.string() }),
  /** Sites that still have the old address: update each to the new one. */
  sitesToUpdate: z.array(z.string()),
  /** Mail still waiting in the burned alias's lane (never deleted). */
  held: z.number().int().nonnegative(),
});
export type FirewallBurnResult = z.infer<typeof FirewallBurnResultSchema>;

/** Have I Been Pwned check: a stub until an API key and budget are approved. */
export const FirewallBreachCheckSchema = z.object({
  status: z.enum(["not_configured", "clean", "found", "error"]),
  provider: z.literal("hibp"),
  breaches: z.array(z.object({ name: z.string(), date: z.string().nullable() })).default([]),
});
export type FirewallBreachCheck = z.infer<typeof FirewallBreachCheckSchema>;
