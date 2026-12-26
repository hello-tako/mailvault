import type { Env } from "../env";
import {
  PRIVATE_MAIL_MAX_BODY_CHARS,
  PRIVATE_MAIL_TTL_MS,
  commitPrivateMailJob,
  findPrivateMailboxByAddress,
  insertPrivateMailStaging,
  privateMailDedupeKey,
  privateMailWorkspaceAllowed,
} from "../db/private-mail";
import { checkRateLimit, parsePositiveInt } from "../lib/rate-limit";
import { newId, nowIso } from "../lib/util";
import { Elapsed, writeMetric } from "../lib/metrics";
import { log } from "../lib/logging";
import { normalizeLookupAddress, splitAddress } from "./normalize";
import { parseMime } from "./parse";
import { buildPreview, stripHtmlToText } from "./preview";

export interface PrivateMailJob {
  v: 1;
  kind: "private-mail-v1";
  inboxId: string;
  generation: string;
  stagingId: string;
}

export type PrivateStageResult =
  | { status: "staged"; job: PrivateMailJob }
  | { status: "rejected" | "duplicate"; reason: string };

interface PrivateEmailMessage {
  from: string;
  to: string;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  setReject(reason: string): void;
}

async function readCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Private mail is resolved before ordinary aliases. A tombstoned/expired private address is
 * still recognized and rejected, so it can never fall through into a durable mailbox.
 * Only parsed text fields are staged in D1; raw MIME, HTML and attachments are not persisted.
 */
export async function stagePrivateEmail(
  message: PrivateEmailMessage,
  env: Env,
  db: D1Database,
): Promise<PrivateStageResult | null> {
  const address = normalizeLookupAddress(message.to);
  const parts = splitAddress(message.to);
  if (!address || !parts.valid) return null;

  const mailbox = await findPrivateMailboxByAddress(db, address);
  if (!mailbox) return null;

  const reject = (reason: string, outcome: "rejected" | "duplicate" = "rejected"): PrivateStageResult => {
    if (outcome === "rejected") message.setReject("temporary inbox unavailable");
    writeMetric(env, "private_mail", { outcome, reason });
    return { status: outcome, reason };
  };

  if (!privateMailWorkspaceAllowed(env, mailbox.workspace_id)) return reject("feature_disabled");
  if (mailbox.state !== "ACTIVE" || Date.parse(mailbox.expires_at) <= Date.now()) {
    return reject("expired");
  }
  if (message.rawSize > (Number.parseInt(env.MAX_MESSAGE_BYTES ?? "", 10) || 20 * 1024 * 1024)) {
    return reject("oversized");
  }

  const inboxCap = parsePositiveInt(env.PRIVATE_MAIL_INBOUND_PER_10MIN, 20, 1, 500);
  const limit = await checkRateLimit(db, {
    key: `private-mail:inbox:${mailbox.id}`,
    limit: inboxCap,
    windowSeconds: Math.ceil(PRIVATE_MAIL_TTL_MS / 1000),
    failClosed: true,
  });
  if (!limit.allowed) return reject("rate_limited");

  const raw = await readCapped(message.raw, Number.parseInt(env.MAX_MESSAGE_BYTES ?? "", 10) || 20 * 1024 * 1024);
  if (!raw) return reject("oversized");
  let parsed;
  try {
    parsed = await parseMime(raw);
  } catch {
    return reject("parse_error");
  }
  if (parsed.attachments.length > 0) return reject("attachment_rejected");

  const body = (parsed.text?.trim() ? parsed.text : stripHtmlToText(parsed.html ?? ""))
    .replaceAll(String.fromCharCode(0), "")
    .slice(0, PRIVATE_MAIL_MAX_BODY_CHARS);
  const subject = parsed.subject?.replace(/[\r\n]+/g, " ").replaceAll(String.fromCharCode(0), " ").trim().slice(0, 500) || null;
  const sender = parsed.headerFrom?.replace(/[\r\n]+/g, " ").replaceAll(String.fromCharCode(0), " ").trim().slice(0, 500) || null;
  const preview = buildPreview(body, null)?.slice(0, 280) ?? "";
  const receivedAt = nowIso();
  const stagingId = newId();
  const dedupeKey = await privateMailDedupeKey(address, raw);
  const inserted = await insertPrivateMailStaging(db, {
    id: stagingId,
    inboxId: mailbox.id,
    generation: mailbox.generation,
    dedupeKey,
    sender,
    subject,
    preview,
    bodyText: body || null,
    receivedAt,
    createdAt: receivedAt,
  });
  if (inserted.status === "expired") return reject("expired");
  if (inserted.status === "limit") return reject("message_limit");
  if (inserted.status === "duplicate" && inserted.state !== "STAGED") {
    return reject("duplicate", "duplicate");
  }

  writeMetric(env, "private_mail", {
    outcome: inserted.status === "duplicate" ? "queue_recovered" : "staged",
  });
  log.info("private_mail_staged", {});
  return {
    status: "staged",
    job: {
      v: 1,
      kind: "private-mail-v1",
      inboxId: mailbox.id,
      generation: mailbox.generation,
      stagingId: inserted.stagingId,
    },
  };
}

/** Queue commit is deliberately isolated: no normal message table, R2, FTS, Vectorize or push path. */
export async function commitPrivateMail(
  env: Env,
  db: D1Database,
  job: PrivateMailJob,
): Promise<"stored" | "duplicate" | "expired"> {
  const timer = new Elapsed();
  if (!privateMailWorkspaceAllowed(env, (await db
    .prepare(`SELECT workspace_id FROM private_mailboxes WHERE id = ?1 AND generation = ?2 LIMIT 1`)
    .bind(job.inboxId, job.generation)
    .first<{ workspace_id: string }>())?.workspace_id ?? "")) {
    writeMetric(env, "private_mail_commit", { outcome: "rejected", reason: "feature_disabled", commitMs: timer.stop() });
    return "expired";
  }
  const result = await commitPrivateMailJob(db, job);
  writeMetric(env, "private_mail_commit", {
    outcome: result,
    reason: result === "expired" ? "expiry_gate" : undefined,
    commitMs: timer.stop(),
  });
  if (result === "stored") log.info("private_mail_committed", {});
  return result;
}
