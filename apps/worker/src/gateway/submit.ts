/**
 * SMTP submission → MailVault's own send path.
 *
 * The gateway hands over the message exactly as the mail app wrote it plus the SMTP envelope.
 * It is parsed here (postal-mime, already the ingest parser) and re-issued through
 * `sendOutbound`, so a message sent from a phone goes through the same rules as one sent from
 * the web: the From must be this ACTIVE alias, the domain must have Email Sending enabled
 * (Cloudflare signs DKIM for it), suppression list, daily cap, Sent copy in R2 + D1.
 *
 * From enforcement is strict: the header From address AND the envelope MAIL FROM must both be
 * the authenticated alias. A mail app that tries to send as anything else gets a 550.
 */
import PostalMime from "postal-mime";
import type { Env } from "../env";
import { sendOutbound, type OutboundRequest, type SendResult } from "../mail/send";
import { normalizeLookupAddress } from "../mail/normalize";
import { findMessageByHeaderId } from "./mailbox";
import { sha256HexBytes } from "./signing";

export interface SubmitEnvelope {
  mailFrom: string;
  rcptTo: string[];
}

export type SubmitResult =
  | { ok: true; messageId: string | null; status: string }
  | { ok: false; smtpCode: number; code: string; message: string };

function addr(list: Array<{ address?: string; group?: Array<{ address?: string }> }> | undefined): string[] {
  const out: string[] = [];
  for (const a of list ?? []) {
    if (a.group) out.push(...a.group.map((g) => g.address ?? "").filter(Boolean));
    else if (a.address) out.push(a.address);
  }
  return out.map((x) => normalizeLookupAddress(x) ?? "").filter(Boolean);
}

function base64(bytes: ArrayBuffer | Uint8Array | string): string {
  const u8 = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < u8.length; i += 0x8000) binary += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Map a sendOutbound refusal to the SMTP reply a mail app understands. */
function smtpCodeFor(code: string): number {
  switch (code) {
    case "UNKNOWN_SENDER":
    case "SENDING_DISABLED":
    case "RECIPIENT_SUPPRESSED":
    case "SPOOFED_PARENT":
    case "BAD_ADDRESS":
      return 550;
    case "NO_RECIPIENTS":
    case "TOO_MANY_RECIPIENTS":
      return 554;
    case "TOO_LARGE":
    case "TOO_MANY_ATTACHMENTS":
      return 552;
    case "DAILY_LIMIT":
    case "RATE_LIMITED":
      return 451;
    default:
      return 451;
  }
}

export async function submitRawMessage(
  env: Env,
  identity: { aliasId: string; address: string },
  envelope: SubmitEnvelope,
  raw: ArrayBuffer,
): Promise<SubmitResult> {
  const alias = identity.address.toLowerCase();
  if (normalizeLookupAddress(envelope.mailFrom) !== alias) {
    return { ok: false, smtpCode: 550, code: "FROM_MISMATCH", message: `MAIL FROM must be ${alias}` };
  }
  let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    parsed = await PostalMime.parse(raw, { attachmentEncoding: "base64" });
  } catch {
    return { ok: false, smtpCode: 554, code: "BAD_MESSAGE", message: "The message could not be parsed" };
  }
  const headerFrom = normalizeLookupAddress(parsed.from?.address ?? "");
  if (headerFrom !== alias) {
    return { ok: false, smtpCode: 550, code: "FROM_MISMATCH", message: `From: must be ${alias}` };
  }

  const rcpt = [...new Set(envelope.rcptTo.map((r) => normalizeLookupAddress(r) ?? "").filter(Boolean))];
  if (rcpt.length === 0) return { ok: false, smtpCode: 554, code: "NO_RECIPIENTS", message: "No recipients" };
  const inEnvelope = new Set(rcpt);
  const to = addr(parsed.to as never).filter((a) => inEnvelope.has(a));
  const cc = addr(parsed.cc as never).filter((a) => inEnvelope.has(a) && !to.includes(a));
  const bcc = rcpt.filter((a) => !to.includes(a) && !cc.includes(a));
  if (to.length === 0) {
    return {
      ok: false,
      smtpCode: 554,
      code: "NO_RECIPIENTS",
      message: "MailVault needs at least one recipient in To",
    };
  }

  const attachments: NonNullable<OutboundRequest["attachments"]> = [];
  for (const a of parsed.attachments ?? []) {
    const cid = (a.contentId ?? "").replace(/^<|>$/g, "");
    const inline = a.disposition === "inline" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(cid);
    attachments.push({
      filename: (a.filename || (inline ? `${cid}` : "attachment")).slice(0, 240),
      type: /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(a.mimeType ?? "") ? a.mimeType : "application/octet-stream",
      content: typeof a.content === "string" ? a.content : base64(a.content),
      ...(inline ? { inline: true, cidToken: cid } : {}),
    });
  }

  const replyToMessageId = parsed.inReplyTo
    ? await findMessageByHeaderId(env.DB, identity.aliasId, parsed.inReplyTo.split(/\s+/)[0] ?? "")
    : null;
  const replyToHeader = addr(parsed.replyTo as never)[0];

  // SMTP clients retry a submission whose reply they never saw; the same bytes from the same
  // alias must not go out twice.
  const idempotencyKey = `gw_${(await sha256HexBytes(raw)).slice(0, 48)}_${identity.aliasId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32)}`;

  const req: OutboundRequest = {
    idempotencyKey,
    fromAddress: alias,
    fromName: parsed.from?.name || undefined,
    to,
    cc,
    bcc,
    subject: parsed.subject ?? "",
    text: parsed.text ?? "",
    html: parsed.html || undefined,
    ...(replyToHeader && replyToHeader !== alias ? { replyTo: replyToHeader } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    attachments,
  };
  let result: SendResult;
  try {
    result = await sendOutbound(req, env, env.DB, env.MAIL_BUCKET);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Send failed";
    return { ok: false, smtpCode: 451, code: "SEND_ERROR", message: message.slice(0, 200) };
  }
  if (!result.ok) {
    return { ok: false, smtpCode: smtpCodeFor(result.code), code: result.code, message: result.message };
  }
  return { ok: true, messageId: result.outcome.id, status: result.outcome.status };
}
