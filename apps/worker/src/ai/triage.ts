import type { MessageAiDecision, MessageDetail } from "@mailvault/shared";
import {
  resolveWorkspaceAiConfig,
  saveMessageAiDecision,
  type ResolvedAiRuntimeConfig,
} from "../db/ai";
import { getMessageDetail } from "../db/messages";
import type { Env } from "../env";
import { isDevelopment } from "../env";
import { notFound } from "../lib/errors";
import { stripHtmlToText } from "../mail/preview";
import { getObject } from "../storage/r2";
import { evaluateEmailDecisions } from "./typesafe-jev";

interface StoredParsedEmail {
  text: string | null;
  html: string | null;
}

export async function readMessagePlainText(
  bucket: R2Bucket,
  parsedR2Key: string | null,
  fallbackPreview?: string | null,
): Promise<string> {
  if (parsedR2Key) {
    const obj = await getObject(bucket, parsedR2Key);
    if (obj) {
      try {
        const parsed = (await obj.json()) as StoredParsedEmail;
        if (parsed.text?.trim()) return parsed.text.trim();
        if (parsed.html?.trim()) return stripHtmlToText(parsed.html).trim();
      } catch {
        /* fall back to preview */
      }
    }
  }
  return (fallbackPreview ?? "").trim();
}

export async function analyzeAndPersistMessageDecision(
  env: Env,
  messageId: string,
  configOrWorkspaceId: ResolvedAiRuntimeConfig | string,
  fetchImpl?: typeof fetch,
  opts?: { allowHostFallback?: boolean },
): Promise<{ detail: MessageDetail; decision: MessageAiDecision }> {
  const detail = await getMessageDetail(env.DB, messageId);
  if (!detail) throw notFound("Message not found");

  const config =
    typeof configOrWorkspaceId === "string"
      ? await resolveWorkspaceAiConfig(env, configOrWorkspaceId, opts)
      : configOrWorkspaceId;

  const textExcerpt = await readMessagePlainText(
    env.MAIL_BUCKET,
    detail.parsedR2Key,
    detail.preview,
  );

  const decision = await evaluateEmailDecisions(
    {
      subject: detail.subject,
      envelopeFrom: detail.envelopeFrom,
      headerFrom: detail.headerFrom,
      replyTo: detail.replyTo,
      aliasAddress: detail.aliasAddress,
      direction: detail.direction,
      authVerdict: detail.authVerdict,
      auth: detail.auth,
      hasAttachments: detail.hasAttachments,
      attachmentNames: detail.attachments.map((a) => a.filename),
      codeCount: detail.codeCount,
      linkHosts: detail.verificationLinks.map((l) => l.hostname),
      listUnsubscribe: detail.listUnsubscribe,
      textExcerpt,
    },
    config,
    {
      fetchImpl,
      allowLocalDev: isDevelopment(env),
      allowFallback: true,
    },
  );

  await saveMessageAiDecision(env.DB, messageId, decision);
  return { detail, decision };
}
