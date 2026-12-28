import type { Env } from "../env";
import { inboundBlockedDomains, maxInboundAttachments, maxMessageBytes, trustedArcSealers } from "../env";
import { sha256Hex, newId, nowIso } from "../lib/util";
import { sanitizeFilename } from "../lib/filename";
import { log, redactEmailForLog } from "../lib/logging";
import { newTraceId } from "../lib/queue-retry";
import { checkRateLimit, parsePositiveInt } from "../lib/rate-limit";
import { findActiveAliasByAddress, getAliasById } from "../db/aliases";
import { resolveActiveNamespace } from "../agent/namespaces";
import { getDomainById } from "../db/domains";
import { isMessageDeletionTombstoned } from "../db/deletions";
import { listEnabledRules } from "../db/rules";
import { applyRules, NO_RULES, type AppliedRules } from "./rules";
import { dispatchProgrammableRules } from "./programmable";
import { insertMessage, findThreadRoot } from "../db/messages";
import { applyScreenOutcome, decideScreenOutcome } from "../db/screener";
import { applyFirewallOutcome, decideFirewall, isBurnedAddress } from "../db/alias-firewall";
import { senderAddressOf } from "./screener";
import type { InsertMessageInput, InsertAttachmentInput } from "../db/messages";
import { bumpMessagesSync } from "../db/sync";
import {
  completeIngest,
  markInboundStagingCommitted,
  commitIngestRules,
  findIngestByDedupeKey,
  findIngestById,
  isIngestDeletionBlocked,
  ingestCoreComplete,
  reconcileIngestCore,
  beginInboundStaging,
  isInboundStagingWritable,
  finishInboundStaging,
  abandonInboundStaging,
  discardInboundStaging,
  unreferencedIngestKeys,
} from "../db/ingest";
import {
  buildRawKey,
  buildParsedKey,
  buildAttachmentKey,
  putRaw,
  putParsed,
  putAttachment,
  getObject,
  deleteKeys,
} from "../storage/r2";
import { parseMime } from "./parse";
import { assessAuth, bareDomain, type VerifiedAuthEvidence } from "./auth";
import { DEFAULT_TRUSTED_ARC_SEALERS, verifyArcChain } from "./arc";
import { resolveVerifiedBimi } from "./bimi";
import { correlateInboundDsn, parseInboundDsn, type InboundDsnReport } from "./dsn";
import { verifyDkimWithArc, verifyDmarcOnAlignedDkimFail, type TxtResolver } from "./dkim";
import { AuthPolicy, AuthVerdict, type ArcAssessment, type MessageAuth } from "@mailvault/shared";
import { extractOtp } from "./otp";
import { recordLedgerFromIngest } from "../ledger/ingest-hook";
import { extractLinks } from "./links";
import { buildPreview, stripHtmlToText } from "./preview";
import { normalizeLookupAddress, splitAddress } from "./normalize";
import { indexIfEnabled, semanticEnabled } from "../lib/semantic";

export type IngestResult =
  | { status: "stored"; messageId: string; verdict: AuthVerdict; dsnFailedOutboundId?: string | null }
  | { status: "duplicate" }
  | {
      status: "rejected";
      reason:
        | "unknown_recipient"
        | "invalid_recipient"
        | "too_large"
        | "too_many_attachments"
        | "rate_limited"
        | "blocked_sender"
        | "unauthenticated";
    };

/**
 * What crosses the ingest queue.
 *
 * Deliberately only R2 keys and SMTP addressing — no subject, no body, no code, no link.
 * A job that fails permanently parks in a dead-letter queue, and that queue is not a
 * place where somebody's mail content may end up living unauthenticated.
 */
export interface IngestJob {
  v: 1;
  messageId: string;
  dedupeKey: string;
  domainId: string;
  aliasId: string;
  rawKey: string;
  parsedKey: string;
  envelopeFrom: string;
  envelopeTo: string;
  /** Optional correlation ID carried from the SMTP `email()` handler into queue commit logs. */
  traceId?: string;
  /**
   * Set for mail pulled from another mailbox by the Gmail-exit importer. Such a message was
   * delivered (and judged) long ago somewhere else: the commit files it without running the
   * owner's rules (a rule may forward or call a webhook) and without DSN correlation.
   */
  import?: true;
}

/** DKIM key lookups. Omitted in production, where the DNS-over-HTTPS resolver is used. */
export interface IngestOptions {
  resolveTxt?: TxtResolver;
  /** Force default._bimi.<domain> DNS lookup even when no BIMI-Selector header was sent. */
  resolveBimi?: boolean;
  /** Optional correlation ID supplied by the caller for structured trace logging. */
  traceId?: string;
  /**
   * Import mode (Gmail-exit importer, import/jobs.ts). The message is old mail copied from
   * the user's own mailbox, not a live delivery: it keeps the source's INTERNALDATE as
   * received_at, is exempt from the inbound flood limits and the blocked-sender list, skips
   * DKIM/ARC/BIMI lookups (keys of years-old mail are often rotated, and a re-verification
   * would wrongly mark it spoofed) and is never rejected by the domain's auth policy.
   */
  import?: { receivedAt: string };
}

const INBOUND_STAGING_LEASE_MS = 5 * 60 * 1000;

class InboundStagingFenced extends Error {
  constructor() {
    super("inbound_staging_fenced");
  }
}

async function deletedIngestDuplicate(job: IngestJob, env?: Env): Promise<IngestResult> {
  if (env?.VECTORIZE) await env.VECTORIZE.deleteByIds([job.messageId]);
  log.info("mail_delete_tombstone_duplicate", { messageId: job.messageId });
  return { status: "duplicate" };
}

/** The staged record: everything the commit needs, read back from R2 by key. */
interface StagedParse {
  subject: string | null;
  from: string | null;
  authorAddress?: string | null;
  to: string | null;
  cc: string | null;
  receivedAt: string;
  headerDate: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  replyTo: string | null;
  listUnsubscribe: string | null;
  oneClickUnsubscribe: boolean;
  text: string | null;
  html: string | null;
  degraded: boolean;
  rawSize: number;
  authResults: string[];
  attachments: InsertAttachmentInput[];
  /** Verifier output, judged once at staging. Absent on records staged before DKIM was wired in. */
  verifiedAuthEvidence?: VerifiedAuthEvidence[];
  verifiedArc?: ArcAssessment | null;
  bimiLogoUrl?: string | null;
  protectedDomains?: string[];
  rootContentType?: string | null;
  dsnReport?: InboundDsnReport | null;
}

async function ingestRecordCoreComplete(
  record: NonNullable<Awaited<ReturnType<typeof findIngestById>>>,
  db: D1Database,
  bucket: R2Bucket,
): Promise<boolean> {
  const [raw, parsedObject] = await Promise.all([
    bucket.head(record.rawKey),
    getObject(bucket, record.parsedKey),
  ]);
  if (!raw || !parsedObject) return false;
  let staged: StagedParse;
  try {
    staged = await parsedObject.json<StagedParse>();
  } catch {
    return false;
  }
  if (
    !Array.isArray(staged.attachments) ||
    staged.attachments.some((attachment) => !attachment.id)
  ) {
    return false;
  }
  for (const attachment of staged.attachments) {
    if (!(await bucket.head(attachment.r2Key))) return false;
  }
  return ingestCoreComplete(db, record, staged.attachments);
}

export type StageResult =
  | { status: "rejected" | "duplicate"; result: IngestResult }
  | { status: "staged"; job: IngestJob; keys: string[] };

interface Rejectable {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  setReject(reason: string): void;
}

/** Read a raw MIME stream into a bounded buffer; bail (without buffering) past the cap. */
async function readCapped(
  stream: ReadableStream<Uint8Array>,
  cap: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Bounded for D1 storage; the verdict is computed from the full evidence, not this copy. Verifier
 * results come first, so the bound cannot hide the evidence the verdict rests on.
 */
function toStoredAuth(a: ReturnType<typeof assessAuth>): MessageAuth {
  const evidence = [
    ...a.evidence.filter((item) => item.source !== "message-header"),
    ...a.evidence.filter((item) => item.source === "message-header"),
  ];
  return { ...a, reasons: a.reasons.map((r) => r.slice(0, 120)), evidence: evidence.slice(0, 8) };
}

/** The part a rule matches on: who sent it, not who they claim to be in the header. */
function senderDomainOf(envelopeFrom: string): string {
  return (envelopeFrom.split("@").pop() ?? "").toLowerCase();
}

async function findNamespaceAlias(db: D1Database, recipient: string) {
  if (!recipient.includes("+")) return null;
  const ns = await resolveActiveNamespace(db, recipient);
  if (!ns) return null;
  const alias = await getAliasById(db, ns.aliasId);
  return alias && alias.status === "ACTIVE" ? alias : null;
}

/**
 * Stage one inbound message: validate the recipient, parse, judge the sender, and write
 * every R2 object. Returns the job that commits it.
 *
 * Split from the commit so the fragile part — the D1 write — can be retried by a queue
 * without depending on a delivery attempt that may already be over. The reject decisions
 * stay here, because this is the only place still able to tell the sending server "no".
 */
export async function stageEmail(
  message: Rejectable,
  env: Env,
  db: D1Database,
  bucket: R2Bucket,
  options: IngestOptions = {},
): Promise<StageResult> {
  const traceId = options.traceId ?? newTraceId("mail");
  const importing = options.import ?? null;
  const receivedAt = importing?.receivedAt ?? nowIso();
  const recipient = normalizeLookupAddress(message.to);
  const { valid } = splitAddress(message.to);
  if (!valid || !recipient) {
    message.setReject("invalid recipient");
    log.warn("mail_rejected", { traceId, reason: "invalid_recipient" });
    return { status: "rejected", result: { status: "rejected", reason: "invalid_recipient" } };
  }

  // A CI namespace (base+tag@domain) delivers to its base alias, but only while the namespace
  // is active: an unknown `+tag` is rejected exactly like an unknown alias.
  const alias =
    (await findActiveAliasByAddress(db, recipient)) ?? (await findNamespaceAlias(db, recipient));
  if (!alias) {
    // Unknown or disabled aliases are dropped — never auto-created (section 11). A burned
    // alias (Alias Firewall "Đốt & thay") is a disabled one: refused here, at SMTP, so the
    // sender gets a bounce and nothing is stored. The reply never says it was burned.
    const burned = await isBurnedAddress(db, recipient).catch(() => false);
    message.setReject("no mailbox for this address");
    log.info("mail_rejected", {
      traceId,
      reason: burned ? "burned_alias" : "unknown_recipient",
      recipientDomain: redactEmailForLog(recipient),
    });
    return { status: "rejected", result: { status: "rejected", reason: "unknown_recipient" } };
  }

  const senderDomain = senderDomainOf(message.from);
  const blockedDomains = importing ? [] : inboundBlockedDomains(env);
  if (senderDomain && blockedDomains.includes(senderDomain)) {
    message.setReject("sender domain blocked");
    log.info("mail_rejected", { traceId, reason: "blocked_sender", aliasId: alias.id, senderDomain });
    return { status: "rejected", result: { status: "rejected", reason: "blocked_sender" } };
  }

  // Basic inbound flood protection (fail-open on transient D1 failure so legitimate mail is never lost).
  const senderCap = parsePositiveInt(env.INBOUND_RATE_LIMIT_PER_MIN, 60, 1, 5_000);
  const aliasCap = parsePositiveInt(env.INBOUND_ALIAS_LIMIT_PER_MIN, 300, 1, 10_000);
  if (senderDomain && !importing) {
    const senderRl = await checkRateLimit(db, {
      key: `in:sd:${alias.id}:${senderDomain}`,
      limit: senderCap,
      windowSeconds: 60,
    });
    if (!senderRl.allowed) {
      message.setReject("temporarily rate limited; try again later");
      log.warn("mail_rejected", {
        traceId,
        reason: "rate_limited",
        scope: "sender_domain",
        aliasId: alias.id,
        senderDomain,
      });
      return { status: "rejected", result: { status: "rejected", reason: "rate_limited" } };
    }
  }
  const aliasRl = importing
    ? { allowed: true }
    : await checkRateLimit(db, {
        key: `in:alias:${alias.id}`,
        limit: aliasCap,
        windowSeconds: 60,
      });
  if (!aliasRl.allowed) {
    message.setReject("temporarily rate limited; try again later");
    log.warn("mail_rejected", { traceId, reason: "rate_limited", scope: "alias", aliasId: alias.id });
    return { status: "rejected", result: { status: "rejected", reason: "rate_limited" } };
  }

  const cap = maxMessageBytes(env);
  if (message.rawSize && message.rawSize > cap) {
    message.setReject("message too large");
    log.info("mail_rejected", { traceId, reason: "too_large", aliasId: alias.id });
    return { status: "rejected", result: { status: "rejected", reason: "too_large" } };
  }

  const bytes = await readCapped(message.raw, cap);
  if (!bytes) {
    message.setReject("message too large");
    log.info("mail_rejected", { traceId, reason: "too_large", aliasId: alias.id });
    return { status: "rejected", result: { status: "rejected", reason: "too_large" } };
  }

  const rawHex = await sha256Hex(bytes);
  // Dedupe key binds the envelope recipient to content so identical bodies BCC'd to
  // different aliases stay separate, while the same event redelivered dedupes.
  const dedupeKey = await sha256Hex(`${recipient}|${rawHex}`);
  if (await isMessageDeletionTombstoned(db, dedupeKey)) {
    log.info("mail_delete_tombstone_duplicate", { traceId, aliasId: alias.id });
    return { status: "duplicate", result: { status: "duplicate" } };
  }
  const existing = await findIngestByDedupeKey(db, dedupeKey);
  if (existing) {
    if (existing.status === "COMMITTED" && (await ingestRecordCoreComplete(existing, db, bucket))) {
      log.info("mail_duplicate", { traceId, aliasId: alias.id });
      return { status: "duplicate", result: { status: "duplicate" } };
    }
    return {
      status: "staged",
      keys: [],
      job: {
        v: 1,
        messageId: existing.id,
        dedupeKey: existing.dedupeKey,
        domainId: existing.domainId,
        aliasId: existing.aliasId,
        rawKey: existing.rawKey,
        parsedKey: existing.parsedKey,
        envelopeFrom: existing.envelopeFrom,
        envelopeTo: existing.envelopeTo,
        traceId,
      },
    };
  }

  // Parse (malformed must not crash the Worker — section 16).
  let text: string | null = null;
  let html: string | null = null;
  let subject: string | null = null;
  let headerFrom: string | null = null;
  let authorAddress: string | null | undefined = undefined;
  let headerTo: string | null = null;
  let headerCc: string | null = null;
  let providerMessageId: string | null = null;
  let inReplyTo: string | null = null;
  let references: string[] = [];
  let replyTo: string | null = null;
  let listUnsubscribe: string | null = null;
  let oneClickUnsubscribe = false;
  let headerDate: string | null = null;
  let parsedAttachments: {
    filename: string;
    contentType: string;
    contentId: string | null;
    bytes: Uint8Array;
  }[] = [];
  let authResults: string[] = [];
  let bimiSelector: string | null = null;
  let rootContentType: string | null = null;
  let degraded = false;
  try {
    const parsed = await parseMime(bytes);
    text = parsed.text;
    html = parsed.html;
    subject = parsed.subject;
    headerFrom = parsed.headerFrom;
    authorAddress = parsed.authorAddress;
    headerTo = parsed.headerTo;
    headerCc = parsed.headerCc;
    providerMessageId = parsed.messageId;
    inReplyTo = parsed.inReplyTo;
    references = parsed.references;
    replyTo = parsed.replyTo;
    listUnsubscribe = parsed.listUnsubscribe;
    oneClickUnsubscribe = parsed.oneClickUnsubscribe;
    if (parsed.date) {
      const parsedDate = new Date(parsed.date);
      if (!Number.isNaN(parsedDate.getTime())) headerDate = parsedDate.toISOString();
    }
    parsedAttachments = parsed.attachments;
    authResults = parsed.authResults;
    bimiSelector = parsed.bimiSelector;
    rootContentType = parsed.rootContentType;
  } catch (err) {
    degraded = true;
    log.warn("mail_parse_failed", {
      traceId,
      aliasId: alias.id,
      error: err instanceof Error ? err.message : "parse_error",
    });
    headerTo = message.to;
  }

  const attachmentCap = maxInboundAttachments(env);
  if (parsedAttachments.length > attachmentCap) {
    message.setReject(`too many attachments (max ${attachmentCap})`);
    log.warn("mail_rejected", {
      traceId,
      reason: "too_many_attachments",
      aliasId: alias.id,
      count: parsedAttachments.length,
      limit: attachmentCap,
    });
    return { status: "rejected", result: { status: "rejected", reason: "too_many_attachments" } };
  }

  const dsnReport = !degraded && !importing
    ? parseInboundDsn(bytes, {
        envelopeFrom: message.from,
        headerFrom,
        subject,
        inReplyTo,
        references,
        rootContentType,
      })
    : null;

  // Judged before anything is stored: a spoofed message must never reach the owner
  // looking like a verified one, and its "code"/"verify link" are what a phisher forges.
  const effectiveAuthor = authorAddress !== undefined ? authorAddress : headerFrom;
  const { evidence: dkimEvidence, arc: preparsedArc } = importing
    ? { evidence: [] as Awaited<ReturnType<typeof verifyDkimWithArc>>["evidence"], arc: undefined }
    : await verifyDkimWithArc(bytes, {
        resolveTxt: options.resolveTxt,
      });
  const verifiedArc = importing
    ? null
    : await verifyArcChain(bytes, effectiveAuthor, {
        resolveTxt: options.resolveTxt,
        trustedSealers: trustedArcSealers(env, DEFAULT_TRUSTED_ARC_SEALERS),
        ...(preparsedArc !== undefined ? { preparsedArc } : {}),
      });
  const dmarcEvidence = importing
    ? []
    : await verifyDmarcOnAlignedDkimFail(effectiveAuthor, dkimEvidence, {
        resolveTxt: options.resolveTxt,
      });
  const verifiedAuthEvidence = [...dkimEvidence, ...dmarcEvidence];
  const domainRow = await getDomainById(db, alias.domainId);
  const protectedDomains = domainRow ? [domainRow.name] : [];
  const auth = assessAuth({
    authResults,
    headerFrom,
    ...(authorAddress !== undefined ? { authorAddress } : {}),
    envelopeFrom: message.from,
    verifiedEvidence: verifiedAuthEvidence,
    arc: verifiedArc,
    protectedDomains,
  });
  if (auth.verdict === AuthVerdict.Spoofed) {
    if (domainRow?.authPolicy === AuthPolicy.Reject && !importing) {
      message.setReject("sender authentication failed");
      log.warn("mail_rejected", { reason: "unauthenticated", aliasId: alias.id });
      return { status: "rejected", result: { status: "rejected", reason: "unauthenticated" } };
    }
  }
  const bimi =
    !importing && auth.verdict === AuthVerdict.Trusted && (bimiSelector !== null || options.resolveBimi)
      ? await resolveVerifiedBimi(db, {
          verdict: auth.verdict,
          authorFrom: effectiveAuthor,
          bimiSelector,
          resolveTxt: options.resolveTxt,
        })
      : null;

  const messageId = newId();
  const rawKey = buildRawKey(alias.domainId, alias.id, receivedAt, messageId);
  const parsedKey = buildParsedKey(messageId);

  const attachmentRows: InsertAttachmentInput[] = parsedAttachments.map((attachment) => {
    const id = newId();
    const safeFilename = sanitizeFilename(attachment.filename);
    return {
      id,
      filename: attachment.filename,
      safeFilename,
      contentType: attachment.contentType,
      size: attachment.bytes.byteLength,
      r2Key: buildAttachmentKey(messageId, id, safeFilename),
      contentId: attachment.contentId,
    };
  });
  const writtenKeys = [rawKey, parsedKey, ...attachmentRows.map(({ r2Key }) => r2Key)];
  const job: IngestJob = {
    v: 1,
    messageId,
    dedupeKey,
    domainId: alias.domainId,
    aliasId: alias.id,
    rawKey,
    parsedKey,
    envelopeFrom: message.from,
    envelopeTo: message.to,
    traceId,
    ...(importing ? { import: true as const } : {}),
  };
  const leaseToken = newId();
  const manifestStarted = await beginInboundStaging(db, {
    messageId,
    dedupeKey,
    aliasId: alias.id,
    leaseToken,
    leaseExpiresAt: new Date(Date.now() + INBOUND_STAGING_LEASE_MS).toISOString(),
    objectKeys: writtenKeys,
  });
  if (!manifestStarted) return { status: "duplicate", result: { status: "duplicate" } };

  const assertWritable = async () => {
    if (!(await isInboundStagingWritable(db, messageId, leaseToken))) {
      throw new InboundStagingFenced();
    }
  };
  try {
    await assertWritable();
    await putRaw(bucket, rawKey, bytes);
    for (let i = 0; i < parsedAttachments.length; i += 1) {
      await assertWritable();
      const source = parsedAttachments[i]!;
      const key = attachmentRows[i]!.r2Key;
      await putAttachment(bucket, key, source.bytes, source.contentType);
    }
    // The staged object is what the commit reads back, so it holds everything the
    // metadata row needs — including the headers the verdict was judged from.
    const staged: StagedParse = {
      subject,
      from: headerFrom,
      authorAddress,
      to: headerTo,
      cc: headerCc,
      receivedAt,
      headerDate,
      messageId: providerMessageId,
      inReplyTo,
      references,
      replyTo,
      listUnsubscribe,
      oneClickUnsubscribe,
      text,
      html,
      degraded,
      rawSize: bytes.byteLength,
      authResults,
      attachments: attachmentRows,
      verifiedAuthEvidence,
      verifiedArc,
      bimiLogoUrl: bimi?.logoUrl ?? null,
      protectedDomains,
      rootContentType,
      dsnReport,
    };
    await assertWritable();
    await putParsed(bucket, parsedKey, staged);
    if (!(await finishInboundStaging(db, messageId, leaseToken))) {
      throw new InboundStagingFenced();
    }
  } catch (err) {
    if (err instanceof InboundStagingFenced) {
      await finishInboundStaging(db, messageId, leaseToken).catch(() => false);
    } else {
      await abandonInboundStaging(db, messageId, leaseToken).catch(() => {});
    }
    await deleteKeys(bucket, writtenKeys);
    if (err instanceof InboundStagingFenced) {
      log.info("mail_stage_fenced", { traceId, aliasId: alias.id });
      return { status: "duplicate", result: { status: "duplicate" } };
    }
    log.error("mail_stage_failed", {
      traceId,
      aliasId: alias.id,
      error: err instanceof Error ? err.message : "error",
    });
    throw err;
  }

  return {
    status: "staged",
    keys: writtenKeys,
    job,
  };
}

/**
 * Commit a staged message: re-derive codes, links, preview and the verdict from the
 * staged parse (pure functions over the same bytes, so the record cannot disagree with
 * the judgement made at the edge) and write the metadata row plus its FTS entry.
 *
 * Throwing here is the retryable case, and the point of the split: the R2 objects stay
 * exactly where they are, so the redelivery works on the same input. Nothing is deleted
 * on failure — that is how a transient database error would turn into a lost message.
 */
export async function commitIngest(
  job: IngestJob,
  db: D1Database,
  bucket: R2Bucket,
  env?: Env,
): Promise<IngestResult> {
  if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId)) {
    return deletedIngestDuplicate(job, env);
  }
  let record = await findIngestById(db, job.messageId);
  if (record?.deletionPending) return deletedIngestDuplicate(job, env);
  const traceId = job.traceId;
  const obj = await getObject(bucket, job.parsedKey);
  if (!obj) {
    log.error("mail_commit_missing", { traceId, messageId: job.messageId, aliasId: job.aliasId });
    throw new Error("staged_parse_missing");
  }
  const staged = await obj.json<StagedParse>();
  if (!(await bucket.head(job.rawKey))) throw new Error("staged_raw_missing");
  for (const attachment of staged.attachments) {
    if (!(await bucket.head(attachment.r2Key))) throw new Error("staged_attachment_missing");
  }

  const codes = extractOtp(
    `${staged.subject ?? ""}\n${staged.text ?? stripHtmlToText(staged.html ?? "")}`,
  );
  const links = extractLinks(staged.text ?? "", staged.html);
  const preview = buildPreview(staged.text, staged.html);
  const auth = toStoredAuth(
    assessAuth({
      authResults: staged.authResults,
      headerFrom: staged.from,
      ...(staged.authorAddress !== undefined ? { authorAddress: staged.authorAddress } : {}),
      envelopeFrom: job.envelopeFrom,
      // Staged before DKIM verification was wired in: nothing was verified, so nothing is trusted.
      verifiedEvidence: staged.verifiedAuthEvidence ?? [],
      arc: staged.verifiedArc ?? null,
      protectedDomains: staged.protectedDomains ?? [],
    }),
  );

  const insert: InsertMessageInput & { headerDate: string | null } = {
    id: job.messageId,
    domainId: job.domainId,
    aliasId: job.aliasId,
    providerMessageId: staged.messageId,
    // The reply chain decides which conversation this belongs to; a message that quotes
    // nothing we have never seen starts its own.
    threadRootId: await findThreadRoot(db, [staged.inReplyTo, ...staged.references], job.aliasId),
    inReplyTo: staged.inReplyTo,
    references: staged.references,
    replyTo: staged.replyTo,
    cc: staged.cc,
    listUnsubscribe: staged.listUnsubscribe ? staged.listUnsubscribe.slice(0, 600) : null,
    oneClickUnsubscribe: staged.oneClickUnsubscribe,
    dedupeKey: job.dedupeKey,
    envelopeFrom: job.envelopeFrom,
    envelopeTo: job.envelopeTo,
    headerFrom: staged.from,
    headerTo: staged.to,
    subject: staged.subject ? staged.subject.slice(0, 500) : null,
    preview,
    receivedAt: staged.receivedAt,
    headerDate: staged.headerDate,
    rawSize: staged.rawSize,
    rawR2Key: job.rawKey,
    parsedR2Key: job.parsedKey,
    hasAttachments: staged.attachments.length > 0,
    attachmentCount: staged.attachments.length,
    codes,
    links,
    authVerdict: auth.verdict,
    auth,
    arcStatus: staged.verifiedArc?.status ?? null,
    arcSealer: staged.verifiedArc?.sealerDomain ?? null,
    bimiLogoUrl: staged.bimiLogoUrl ?? null,
    homograph: auth.homograph ?? null,
    // An ambiguous author (null) is never screened: no key, no Screener.
    senderKey: senderAddressOf(
      staged.authorAddress !== undefined ? staged.authorAddress : staged.from,
    ),
  };

  if (record && record.dedupeKey !== job.dedupeKey) throw new Error("ingest_message_id_conflict");
  const wasCommitted = record?.status === "COMMITTED";
  if (wasCommitted && (await ingestCoreComplete(db, record!, staged.attachments))) {
    await markInboundStagingCommitted(db, job.messageId);
    return { status: "duplicate" };
  }
  if (!record) {
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    let insertedId: string | null;
    try {
      insertedId = await insertMessage(db, insert);
    } catch (error) {
      if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
        return deletedIngestDuplicate(job, env);
      throw error;
    }
    record = await findIngestById(db, job.messageId);
    if (!record && insertedId === null) record = await findIngestByDedupeKey(db, job.dedupeKey);
  }
  if (!record) throw new Error("ingest_message_insert_incomplete");
  if (
    record.deletionPending ||
    (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
  ) {
    return deletedIngestDuplicate(job, env);
  }
  if (record.id !== job.messageId) {
    if (
      record.dedupeKey !== job.dedupeKey ||
      record.status !== "COMMITTED" ||
      !(await ingestRecordCoreComplete(record, db, bucket))
    ) {
      throw new Error("ingest_duplicate_in_progress");
    }
    const ownKeys = [
      job.rawKey,
      job.parsedKey,
      ...staged.attachments.map((attachment) => attachment.r2Key),
    ];
    const unreferenced = await unreferencedIngestKeys(db, ownKeys);
    await discardInboundStaging(db, job.messageId);
    await deleteKeys(bucket, unreferenced);
    log.info("mail_duplicate_race", { aliasId: job.aliasId });
    return { status: "duplicate" };
  }

  const ftsBody = (
    staged.text?.trim() ? staged.text : stripHtmlToText(staged.html ?? "")
  ).slice(0, 20_000);

  if (wasCommitted) {
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    await reconcileIngestCore(db, job.messageId, staged.attachments, {
      subject: staged.subject,
      preview,
      sender: staged.from,
      body: ftsBody,
    });
    if (!(await ingestCoreComplete(db, record, staged.attachments))) {
      throw new Error("ingest_core_reconciliation_failed");
    }
    return { status: "stored", messageId: job.messageId, verdict: auth.verdict };
  }

  if (record.status !== "SEMANTIC_PENDING") {
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    await reconcileIngestCore(db, job.messageId, staged.attachments, {
      subject: staged.subject,
      preview,
      sender: staged.from,
      body: ftsBody,
    });
    record = await findIngestById(db, job.messageId);
    if (!record) throw new Error("ingest_message_missing_after_core");
  }

  let filed: AppliedRules = NO_RULES;
  if (record.status === "RULES_PENDING") {
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    const rules = job.import ? [] : await listEnabledRules(db);
    if (rules.length > 0) {
      filed = applyRules(rules, {
        senderDomain: senderDomainOf(job.envelopeFrom),
        authorDomain: bareDomain(
          staged.authorAddress !== undefined ? staged.authorAddress : staged.from,
        ),
        subject: staged.subject,
        aliasId: job.aliasId,
        domainId: job.domainId,
        hasCode: codes.length > 0,
        hasAttachment: staged.attachments.length > 0,
        authVerdict: auth.verdict,
      });
      if (filed.ruleIds.length > 0) {
        const matchedRules = rules.filter((r) => filed.ruleIds.includes(r.id));
        await dispatchProgrammableRules(
          db,
          job.messageId,
          matchedRules,
          {
            subject: staged.subject,
            text: ftsBody,
            from: staged.from,
            receivedAt: staged.receivedAt,
          },
          env?.ENCRYPTION_MASTER_KEY ?? "",
        );
      }
    }
    // The Screener runs in the same stage as rules and before the stage is committed, so a
    // redelivery repeats it (the write is idempotent) and a finished message is never moved.
    // Mail copied in by the Gmail-exit importer was judged long ago in the owner's own
    // mailbox: it is never held as a first-time sender nor parked in an alias firewall lane.
    if (!job.import) {
      try {
        const facts = {
          threadRootId: insert.threadRootId ?? null,
          senderKey: insert.senderKey ?? null,
          hasCode: codes.length > 0,
          spoofed: auth.verdict === AuthVerdict.Spoofed || auth.homograph?.suspicious === true,
          filedByRule: filed.archive,
        };
        const outcome = await decideScreenOutcome(db, { ...facts, messageId: job.messageId });
        // The Alias Firewall runs after the owner's own block (a blocked sender stays blocked)
        // and before the first-time-sender check: a stranger writing to an alias made for
        // someone else belongs in that alias's lane, with the leak warning.
        let firewalled = false;
        if (outcome !== "blocked") {
          try {
            const fw = await decideFirewall(db, {
              ...facts,
              aliasId: job.aliasId,
              messageId: job.messageId,
              authenticated: auth.alignedPass.dkim || auth.alignedPass.spf || auth.alignedPass.dmarc,
            });
            // Mail from the site the alias was made for skips the first-time-sender hold.
            firewalled = fw === "rightful" ? outcome === "pending" : await applyFirewallOutcome(db, job.messageId, fw);
          } catch (err) {
            // A firewall error delivers, like a screening error: it must never hide mail.
            log.warn("alias_firewall_failed", {
              traceId,
              messageId: job.messageId,
              error: err instanceof Error ? err.message : "error",
            });
          }
        }
        if (!firewalled) await applyScreenOutcome(db, job.messageId, outcome, facts);
      } catch (err) {
        // Delivering is always the safe failure: a screening error must never hide mail.
        log.warn("screener_failed", {
          traceId,
          messageId: job.messageId,
          error: err instanceof Error ? err.message : "error",
        });
      }
    }
    await commitIngestRules(db, job.messageId, filed);
    record = await findIngestById(db, job.messageId);
    if (!record) throw new Error("ingest_message_missing_after_rules");
    if (record.deletionPending) return deletedIngestDuplicate(job, env);
  }

  if (record.status === "SEMANTIC_PENDING") {
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    const shouldIndex = Boolean(env && (await semanticEnabled(db)));
    if (
      shouldIndex &&
      (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
    ) {
      return deletedIngestDuplicate(job, env);
    }
    if (env && shouldIndex && !(await indexIfEnabled(env, job.messageId))) {
      log.warn("semantic_index_deferred", { traceId, messageId: job.messageId });
    }
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
    await completeIngest(db, job.messageId);
    if (await isIngestDeletionBlocked(db, job.messageId, job.dedupeKey, job.aliasId))
      return deletedIngestDuplicate(job, env);
  }

  await markInboundStagingCommitted(db, job.messageId);

  // Receipts, renewals, trials, deliveries (M4). Never from a forged sender, never fatal.
  if (auth.verdict !== "SPOOFED" && !staged.dsnReport) {
    await recordLedgerFromIngest(db, {
      messageId: job.messageId,
      aliasId: job.aliasId,
      receivedAt: staged.receivedAt,
      subject: staged.subject,
      text: staged.text,
      html: staged.html,
      from: staged.from,
    });
  }

  let dsnFailedOutboundId: string | null = null;
  if (staged.dsnReport && auth.verdict !== "SPOOFED" && !job.import) {
    try {
      const correlated = await correlateInboundDsn(db, job.messageId, staged.dsnReport, {
        allowSuppress: true,
        dsnAliasId: job.aliasId,
      });
      if (correlated.matchedOutboundId) {
        await bumpMessagesSync(db, [correlated.matchedOutboundId], "upsert").catch(() => undefined);
        if (correlated.terminalFailed) {
          dsnFailedOutboundId = correlated.matchedOutboundId;
        }
      }
    } catch (err) {
      log.warn("inbound_dsn_correlation_failed", {
        traceId,
        messageId: job.messageId,
        error: err instanceof Error ? err.message : "dsn_error",
      });
    }
  }

  await bumpMessagesSync(db, [job.messageId], "upsert").catch(() => undefined);

  log.info("mail_stored", {
    traceId,
    aliasId: job.aliasId,
    domainId: job.domainId,
    messageId: job.messageId,
    codes: codes.length,
    links: links.length,
    attachments: staged.attachments.length,
    degraded: staged.degraded,
    auth: auth.verdict,
    rule: filed.ruleId,
  });
  return {
    status: "stored",
    messageId: job.messageId,
    verdict: auth.verdict,
    ...(dsnFailedOutboundId ? { dsnFailedOutboundId } : {}),
  };
}

/**
 * The two halves composed. Production runs them in separate invocations — stage in the
 * email handler, commit in the queue consumer — and this is the same code either way, so
 * a test that calls it exercises the real path rather than a parallel one.
 */
export async function ingestEmail(
  message: Rejectable,
  env: Env,
  db: D1Database,
  bucket: R2Bucket,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const staged = await stageEmail(message, env, db, bucket, options);
  if (staged.status !== "staged") return staged.result;
  return commitIngest(staged.job, db, bucket, env);
}
