import { z } from "zod";

export const AiMailCategorySchema = z.enum([
  "primary",
  "otp",
  "finance",
  "updates",
  "promotions",
  "social",
  "spam",
]);
export type AiMailCategory = z.infer<typeof AiMailCategorySchema>;

export const AiGenerationModeSchema = z.enum([
  "parallel",
  "fpt-primary",
  "workers-primary",
  "workers-only",
  "fpt-only",
]);
export type AiGenerationMode = z.infer<typeof AiGenerationModeSchema>;

export const MessageAiDecisionSchema = z.object({
  engine: z.enum(["typesafe-jev", "heuristic-fallback"]),
  model: z.string(),
  category: AiMailCategorySchema,
  categoryProbabilities: z.record(z.string(), z.number()).default({}),
  categoryConfidence: z.number().min(0).max(1),
  phishingProb: z.number().min(0).max(1),
  urgencyScore: z.number().min(0).max(3),
  urgencyLabel: z.enum(["low", "normal", "high", "critical"]),
  needsReplyProb: z.number().min(0).max(1),
  needsReply: z.boolean(),
  safeForAutomationProb: z.number().min(0).max(1),
  safeForAutomation: z.boolean(),
  evaluatedAt: z.string(),
});
export type MessageAiDecision = z.infer<typeof MessageAiDecisionSchema>;

export const UpdateAiConfigSchema = z.object({
  generationMode: AiGenerationModeSchema.optional(),
  fptBaseUrl: z.string().trim().url().max(256).optional(),
  fptModel: z.string().trim().min(1).max(120).optional(),
  /** Pass non-empty string to set/replace, empty string `""` to clear, omit to keep current. */
  fptApiKey: z.string().max(512).optional(),
  decisionEnabled: z.boolean().optional(),
  typesafeBaseUrl: z.string().trim().url().max(256).optional(),
  typesafeModel: z.string().trim().min(1).max(120).optional(),
  /** Pass non-empty string to set/replace, empty string `""` to clear, omit to keep current. */
  typesafeApiKey: z.string().max(512).optional(),
  autoTriageInbound: z.boolean().optional(),
});
export type UpdateAiConfigInput = z.infer<typeof UpdateAiConfigSchema>;

export const SmartReplyRequestSchema = z.object({
  lang: z.enum(["vi", "en", "ja"]).default("vi"),
  instruction: z.string().trim().max(500).optional(),
});
export type SmartReplyRequest = z.infer<typeof SmartReplyRequestSchema>;

export const SummarizeRequestSchema = z.object({
  lang: z.enum(["vi", "en", "ja"]).default("vi"),
  includeThread: z.boolean().default(true),
});
export type SummarizeRequest = z.infer<typeof SummarizeRequestSchema>;

export interface AiConfigStatus {
  generationMode: AiGenerationMode;
  workersAiAvailable: boolean;
  fptConfigured: boolean;
  fptKeyHint: string | null;
  fptBaseUrl: string;
  fptModel: string;
  decisionEnabled: boolean;
  typesafeConfigured: boolean;
  typesafeKeyHint: string | null;
  typesafeBaseUrl: string;
  typesafeModel: string;
  autoTriageInbound: boolean;
}

export interface SmartReplyOption {
  tone: "concise" | "professional" | "friendly";
  label: string;
  body: string;
}

export interface AiGenerationOutcome<T> {
  provider: "fpt-factory" | "workers-ai" | "parallel-consensus";
  model: string;
  latencyMs: number;
  data: T;
}
