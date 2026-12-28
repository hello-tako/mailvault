import { log } from "../lib/logging";
import { stripHtmlToText } from "../mail/preview";
import { extractLedger } from "./extract";
import { recordLedger } from "./store";

export interface LedgerIngestInput {
  messageId: string;
  aliasId: string | null;
  receivedAt: string;
  subject: string | null;
  text: string | null;
  html: string | null;
  from: string | null;
}

/**
 * The ledger's seat in the ingest commit. Best effort by design: a reading that fails must
 * never fail or retry the delivery of the message itself, so every error stops here.
 */
export async function recordLedgerFromIngest(db: D1Database, input: LedgerIngestInput): Promise<void> {
  try {
    const text = input.text?.trim() ? input.text : stripHtmlToText(input.html ?? "");
    const extraction = extractLedger({
      subject: input.subject,
      text,
      html: input.html,
      from: input.from,
      receivedAt: input.receivedAt,
    });
    if (!extraction) return;
    await recordLedger(db, {
      messageId: input.messageId,
      aliasId: input.aliasId,
      receivedAt: input.receivedAt,
      extraction,
    });
  } catch (err) {
    log.warn("ledger_ingest_failed", {
      messageId: input.messageId,
      error: err instanceof Error ? err.message : "error",
    });
  }
}
