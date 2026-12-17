import { SendStatus } from "@mailvault/shared";
import { refreshSendStatuses, writeRecipientStatement } from "../db/recipients";
import { upsertSuppressionsBatch, type UpsertSuppressionInput } from "../db/suppressions";
import { normalizeLookupAddress } from "./normalize";

export interface DsnRecipientOutcome {
  recipient: string;
  status: SendStatus;
  smtpCode: string | null;
  detail: string | null;
}

export interface InboundDsnReport {
  candidateMessageIds: string[];
  recipients: DsnRecipientOutcome[];
}

function cleanMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const inner = /<\s*([^<>\s]+)\s*>/.exec(raw)?.[1] ?? raw;
  const trimmed = inner.trim().replace(/^<|>$/g, "");
  return trimmed.length >= 3 && trimmed.length <= 320 ? trimmed : null;
}

function extractRecipientAddress(lineValue: string): string | null {
  // RFC 3464: `Final-Recipient: rfc822; user@example.com` or `utf-8; user@example.com`
  const semi = lineValue.indexOf(";");
  const addrPart = (semi >= 0 ? lineValue.slice(semi + 1) : lineValue).trim();
  const normalized = normalizeLookupAddress(addrPart.replace(/^<|>$/g, ""));
  return normalized && normalized.includes("@") ? normalized : null;
}

function mapDsnStatus(action: string, statusField: string, diagnostic: string): {
  status: SendStatus;
  smtpCode: string | null;
} | null {
  const act = action.toLowerCase();
  const st = statusField.trim();
  const smtpMatch = /(?:^|;\s*|\bsmtp;\s*)([245]\d{2})(?:\b|[- ])/i.exec(diagnostic);
  const smtpCode =
    smtpMatch?.[1] ??
    (st.startsWith("5.") ? "550" : st.startsWith("4.") ? "450" : st.startsWith("2.") ? "250" : null);

  if (act === "failed" || st.startsWith("5.")) {
    return { status: SendStatus.Bounced, smtpCode };
  }
  if (act === "delayed" || st.startsWith("4.")) {
    return { status: SendStatus.Deferred, smtpCode };
  }
  if (act === "delivered" || act === "relayed" || act === "expanded" || st.startsWith("2.")) {
    return { status: SendStatus.Delivered, smtpCode };
  }
  return null;
}

/**
 * Parse an RFC 3464 Inbound Delivery Status Notification (`multipart/report; report-type=delivery-status`
 * or `message/delivery-status` bounce from `MAIL FROM:<>` / `mailer-daemon`).
 */
export function parseInboundDsn(
  rawBytes: Uint8Array,
  meta: {
    envelopeFrom: string;
    headerFrom: string | null;
    subject: string | null;
    inReplyTo: string | null;
    references: string[];
    rootContentType?: string | null;
  },
): InboundDsnReport | null {
  const rawText = new TextDecoder().decode(
    rawBytes.byteLength > 262_144 ? rawBytes.subarray(0, 262_144) : rawBytes,
  );
  const ct = (meta.rootContentType ?? "").toLowerCase();
  const isMultipartReport =
    ct.includes("multipart/report") && ct.includes("delivery-status");
  const hasDeliveryStatusPart = /content-type\s*:\s*message\/delivery-status/i.test(rawText);
  const isBounceSender =
    meta.envelopeFrom.trim() === "" ||
    /^(?:mailer-daemon|postmaster)@/i.test(meta.envelopeFrom.trim()) ||
    /\b(?:mailer-daemon|postmaster)@/i.test(meta.headerFrom ?? "");

  if (!isMultipartReport && !hasDeliveryStatusPart && !isBounceSender) {
    return null;
  }

  // Unfold RFC 822 continuation lines across the message/delivery-status and embedded headers.
  const unfolded = rawText.replace(/\r?\n[ \t]+/g, " ");

  const candidateIds = new Set<string>();
  const addId = (val: string | null | undefined) => {
    const cleaned = cleanMessageId(val);
    if (cleaned) candidateIds.add(cleaned);
  };

  addId(meta.inReplyTo);
  for (const ref of meta.references) addId(ref);

  for (const m of unfolded.matchAll(
    /^(?:Original-Message-ID|X-Original-Message-ID|In-Reply-To)\s*:\s*(.+)$/gim,
  )) {
    addId(m[1]);
  }

  // Also extract `Message-ID:` inside embedded `message/rfc822` or `text/rfc822-headers` bounce sections.
  const embeddedSplit = unfolded.split(
    /content-type\s*:\s*(?:message\/rfc822|message\/global|text\/rfc822-headers)\b/i,
  );
  for (const section of embeddedSplit.slice(1)) {
    const midMatch = /^Message-ID\s*:\s*(.+)$/im.exec(section);
    if (midMatch) addId(midMatch[1]);
  }

  // Parse RFC 3464 per-recipient blocks (blank-line separated paragraphs containing Action: / Final-Recipient:)
  const paragraphs = unfolded.split(/(?:\r?\n){2,}/);
  const recipients: DsnRecipientOutcome[] = [];
  const seenRecipients = new Set<string>();

  for (const block of paragraphs) {
    if (!/^(?:Final-Recipient|Original-Recipient)\s*:/im.test(block)) continue;
    if (!/^(?:Action|Status)\s*:/im.test(block)) continue;

    const finalRecip =
      /^Final-Recipient\s*:\s*(.+)$/im.exec(block)?.[1] ??
      /^Original-Recipient\s*:\s*(.+)$/im.exec(block)?.[1] ??
      "";
    const recipient = extractRecipientAddress(finalRecip);
    if (!recipient || seenRecipients.has(recipient)) continue;

    const action = /^Action\s*:\s*([A-Za-z]+)/im.exec(block)?.[1] ?? "";
    const statusField = /^Status\s*:\s*([245]\.\d+\.\d+)/im.exec(block)?.[1] ?? "";
    const diagRaw = /^Diagnostic-Code\s*:\s*(.+)$/im.exec(block)?.[1] ?? "";
    const mapped = mapDsnStatus(action, statusField, diagRaw);
    if (!mapped) continue;

    const semi = diagRaw.indexOf(";");
    const cleanDiag = (semi >= 0 ? diagRaw.slice(semi + 1) : diagRaw).trim().slice(0, 240) || null;

    seenRecipients.add(recipient);
    recipients.push({
      recipient,
      status: mapped.status,
      smtpCode: mapped.smtpCode,
      detail: cleanDiag ?? (statusField ? `DSN ${action || "status"} (${statusField})` : null),
    });
  }

  if (recipients.length === 0 || candidateIds.size === 0) {
    return null;
  }

  return {
    candidateMessageIds: [...candidateIds].slice(0, 12),
    recipients,
  };
}

/**
 * Correlate a parsed Inbound DSN bounce report to one of this mailbox's outbound (`OUT`) messages
 * and update `message_recipients` + summary `send_status` atomically.
 */
export async function correlateInboundDsn(
  db: D1Database,
  dsnMessageId: string,
  report: InboundDsnReport,
  opts: { allowSuppress?: boolean; dsnAliasId?: string | null } = {},
): Promise<{
  matchedOutboundId: string | null;
  updatedRecipients: number;
  terminalFailed: boolean;
}> {
  if (report.candidateMessageIds.length === 0 || report.recipients.length === 0) {
    return { matchedOutboundId: null, updatedRecipients: 0, terminalFailed: false };
  }

  // Match either `provider_message_id` (bare or angle-wrapped) OR our internal `<id>@<domain>` MIME Message-ID.
  const providerCandidates = new Set<string>();
  const internalIds = new Set<string>();
  for (const cid of report.candidateMessageIds) {
    const bare = cid.replace(/^<|>$/g, "");
    providerCandidates.add(bare);
    providerCandidates.add(`<${bare}>`);
    const localId = bare.split("@")[0];
    if (localId && localId.length >= 8) internalIds.add(localId);
  }

  const provList = [...providerCandidates];
  const intList = [...internalIds];
  const pSlots = provList.map((_, i) => `?${i + 1}`).join(", ");
  const iSlots = intList.map((_, i) => `?${provList.length + i + 1}`).join(", ");

  const whereParts: string[] = [];
  if (provList.length > 0) whereParts.push(`provider_message_id IN (${pSlots})`);
  if (intList.length > 0) whereParts.push(`id IN (${iSlots})`);

  const outbound = await db
    .prepare(
      `SELECT id, alias_id FROM messages
        WHERE direction = 'OUT' AND (${whereParts.join(" OR ")})
        ORDER BY received_at DESC LIMIT 1`,
    )
    .bind(...provList, ...intList)
    .first<{ id: string; alias_id: string | null }>();

  if (!outbound) {
    return { matchedOutboundId: null, updatedRecipients: 0, terminalFailed: false };
  }
  if (opts.dsnAliasId && outbound.alias_id && outbound.alias_id !== opts.dsnAliasId) {
    return { matchedOutboundId: null, updatedRecipients: 0, terminalFailed: false };
  }

  const outboundId = outbound.id;
  const { results: existingRecips } = await db
    .prepare(`SELECT address, list FROM message_recipients WHERE message_id = ?1`)
    .bind(outboundId)
    .all<{ address: string; list: "to" | "cc" | "bcc" }>();

  const listByAddr = new Map(
    (existingRecips ?? []).map((r) => [r.address.toLowerCase(), r.list]),
  );

  // Never accept arbitrary recipients when the outbound row has no tracked recipient list.
  if (listByAddr.size === 0) {
    return { matchedOutboundId: null, updatedRecipients: 0, terminalFailed: false };
  }
  const matchedRecipients = report.recipients.filter((r) => listByAddr.has(r.recipient.toLowerCase()));

  if (matchedRecipients.length === 0) {
    return { matchedOutboundId: null, updatedRecipients: 0, terminalFailed: false };
  }

  const stmts = matchedRecipients.map((r) => {
    const list = listByAddr.get(r.recipient.toLowerCase()) ?? "to";
    return writeRecipientStatement(
      db,
      outboundId,
      {
        address: r.recipient,
        list,
        status: r.status,
        smtpCode: r.smtpCode,
        detail: r.detail,
      },
      list,
    );
  });

  stmts.push(
    db
      .prepare(`UPDATE messages SET dsn_for_message_id = ?2 WHERE id = ?1`)
      .bind(dsnMessageId, outboundId),
  );

  await db.batch(stmts);
  await refreshSendStatuses(db, [outboundId]);

  // Auto-suppress hard 5xx bounces ONLY when the inbound DSN passed authentication (`allowSuppress`).
  if (opts.allowSuppress) {
    const suppressions: UpsertSuppressionInput[] = matchedRecipients
      .filter((r) => r.status === SendStatus.Bounced && (r.smtpCode?.startsWith("5") ?? false))
      .map((r) => ({
        address: r.recipient,
        reason: "BOUNCE_HARD",
        source: "INBOUND_DSN",
        smtpCode: r.smtpCode,
        detail: r.detail,
      }));
    if (suppressions.length > 0) {
      await upsertSuppressionsBatch(db, suppressions).catch(() => undefined);
    }
  }

  const refreshed = await db
    .prepare(`SELECT send_status FROM messages WHERE id = ?1`)
    .bind(outboundId)
    .first<{ send_status: string | null }>();

  const terminalFailed = new Set(["FAILED", "BOUNCED", "REJECTED", "SUPPRESSED"]).has(
    refreshed?.send_status ?? "",
  );

  return {
    matchedOutboundId: outboundId,
    updatedRecipients: matchedRecipients.length,
    terminalFailed,
  };
}
