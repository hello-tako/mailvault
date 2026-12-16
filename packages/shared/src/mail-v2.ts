import { z } from "zod";

export const ArcStatusSchema = z.enum(["none", "pass", "fail"]);
export type ArcStatus = z.infer<typeof ArcStatusSchema>;

export const ArcAssessmentSchema = z.object({
  status: ArcStatusSchema,
  instance: z.number().int().nonnegative().default(0),
  sealerDomain: z.string().nullable().default(null),
  trustedSealer: z.boolean().default(false),
  preForwardAuthPass: z.boolean().default(false),
});
export type ArcAssessment = z.infer<typeof ArcAssessmentSchema>;

export const HomographRiskSchema = z.object({
  suspicious: z.boolean(),
  isPunycode: z.boolean().default(false),
  mixedScripts: z.boolean().default(false),
  displayNameEmailSpoof: z.boolean().default(false),
  lookalikeOf: z.string().nullable().default(null),
  unicodeDomain: z.string().nullable().default(null),
  reasons: z.array(z.string().max(160)).default([]),
});
export type HomographRisk = z.infer<typeof HomographRiskSchema>;

export const BimiInfoSchema = z.object({
  logoUrl: z.string().url().nullable(),
  vmcUrl: z.string().url().nullable().default(null),
  verified: z.boolean().default(false),
});
export type BimiInfo = z.infer<typeof BimiInfoSchema>;

export const StagedAttachmentSummarySchema = z.object({
  id: z.string(),
  filename: z.string(),
  safeFilename: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
  inline: z.boolean().default(false),
  cidToken: z.string().nullable().default(null),
  expiresAt: z.string(),
});
export type StagedAttachmentSummary = z.infer<typeof StagedAttachmentSummarySchema>;

export const UnsubscribeOutcomeSchema = z.object({
  ok: z.boolean(),
  mode: z.literal("rfc8058-one-click"),
  upstreamStatus: z.number().int(),
  unsubscribedAt: z.string(),
});
export type UnsubscribeOutcome = z.infer<typeof UnsubscribeOutcomeSchema>;
