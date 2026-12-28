/**
 * The operations a key can perform, shared by the REST API and the MCP server so both enforce
 * exactly the same scopes, scoping and limits.
 */
import { z } from "zod";
import type { Env } from "../env";
import { AppError, badRequest, forbidden, notFound } from "../lib/errors";
import { normalizeLookupAddress, splitAddress } from "../mail/normalize";
import { getMessageRow } from "../db/messages";
import {
  APPROVAL_LIMITS,
  cancelSendRequest,
  countPendingForKey,
  countRequestsToday,
  createSendRequest,
  getSendRequest,
  type SendRequest,
} from "./approvals";
import type { AgentPrincipal, AgentScope } from "./keys";
import {
  WAIT_MAX_MS,
  hubSleeper,
  listAgentMessages,
  readAgentMessage,
  waitForAgentMessage,
  type AgentListFilter,
  type AgentMessageSummary,
} from "./mailbox";
import {
  NAMESPACE_LIMITS,
  NAMESPACE_TAG_RE,
  countActiveNamespaces,
  createNamespace,
  expireNamespace,
  getNamespace,
  listNamespaces,
} from "./namespaces";
import { onSendRequestCreated } from "./pipeline";

export function requireScope(p: AgentPrincipal, scope: AgentScope): void {
  if (!p.scopes.has(scope)) throw forbidden(`This key does not have the "${scope}" scope.`);
}

interface AliasRow {
  id: string;
  address: string;
  label: string | null;
}

export async function scopedAliases(db: D1Database, p: AgentPrincipal): Promise<AliasRow[]> {
  if (p.aliasIds.length === 0) return [];
  const { results } = await db
    .prepare(`SELECT id, address, label FROM aliases WHERE id IN (${p.aliasIds.map((_, i) => `?${i + 1}`).join(", ")}) ORDER BY address`)
    .bind(...p.aliasIds)
    .all<AliasRow>();
  return results ?? [];
}

/** An alias given by id or address, but only one this key may use. */
export async function resolveScopedAlias(db: D1Database, p: AgentPrincipal, ref: string | undefined): Promise<AliasRow> {
  const aliases = await scopedAliases(db, p);
  if (!ref) {
    if (aliases.length === 1) return aliases[0]!;
    throw badRequest("This key covers several aliases; say which one (alias id or address).");
  }
  const needle = ref.toLowerCase();
  const hit = aliases.find((a) => a.id === ref || a.address === needle);
  // Same answer for "not yours" and "does not exist": a key learns nothing about other aliases.
  if (!hit) throw notFound("Alias not found for this key.");
  return hit;
}

const isoOrUndefined = z
  .string()
  .max(40)
  .refine((s) => Number.isFinite(Date.parse(s)), "must be an ISO timestamp")
  .optional();

export const ListArgs = z.object({
  alias: z.string().max(320).optional(),
  to: z.string().max(320).optional(),
  from: z.string().max(320).optional(),
  subject: z.string().max(200).optional(),
  since: isoOrUndefined,
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export async function listForKey(db: D1Database, p: AgentPrincipal, raw: unknown) {
  requireScope(p, "read");
  const a = ListArgs.parse(raw ?? {});
  const filter: AgentListFilter = {
    ...(a.to ? { to: a.to } : {}),
    ...(a.from ? { from: a.from } : {}),
    ...(a.subject ? { subject: a.subject } : {}),
    ...(a.since ? { since: new Date(a.since).toISOString() } : {}),
    ...(a.limit ? { limit: a.limit } : {}),
  };
  if (a.alias) filter.aliasId = (await resolveScopedAlias(db, p, a.alias)).id;
  return listAgentMessages(db, p, filter);
}

export async function readForKey(env: Env, p: AgentPrincipal, id: string) {
  requireScope(p, "read");
  const msg = await readAgentMessage(env, p, id);
  if (!msg) throw notFound("Message not found for this key.");
  return msg;
}

export const WaitArgs = ListArgs.omit({ limit: true }).extend({
  timeout: z.coerce.number().min(0).max(WAIT_MAX_MS / 1000).optional(),
  otp: z.union([z.boolean(), z.enum(["1", "0", "true", "false"])]).optional(),
});

/** Default look-back when no `since` is given: mail that arrived a moment before the wait began still counts. */
export const WAIT_DEFAULT_LOOKBACK_MS = 2 * 60_000;

export async function waitForKey(env: Env, p: AgentPrincipal, raw: unknown, opts: { forceOtp?: boolean; maxMs?: number } = {}) {
  requireScope(p, "wait");
  const a = WaitArgs.parse(raw ?? {});
  const otp = opts.forceOtp || a.otp === true || a.otp === "1" || a.otp === "true";
  const filter: AgentListFilter = {
    since: a.since ? new Date(a.since).toISOString() : new Date(Date.now() - WAIT_DEFAULT_LOOKBACK_MS).toISOString(),
    ...(a.to ? { to: a.to } : {}),
    ...(a.from ? { from: a.from } : {}),
    ...(a.subject ? { subject: a.subject } : {}),
    ...(otp ? { withCode: true } : {}),
  };
  if (a.alias) filter.aliasId = (await resolveScopedAlias(env.DB, p, a.alias)).id;
  const timeoutMs = Math.min((a.timeout ?? 30) * 1000, opts.maxMs ?? WAIT_MAX_MS);
  const started = Date.now();
  const message: AgentMessageSummary | null = await waitForAgentMessage(env.DB, p, { filter, timeoutMs, sleep: hubSleeper(env) });
  return {
    timedOut: !message,
    waitedMs: Date.now() - started,
    message,
    code: message?.primaryCode ?? null,
  };
}

export const NamespaceArgs = z.object({
  alias: z.string().max(320).optional(),
  tag: z.string().regex(NAMESPACE_TAG_RE, "lowercase letters, digits, . _ - (max 48)").optional(),
  label: z.string().max(80).optional(),
  ttlMinutes: z.coerce.number().int().min(NAMESPACE_LIMITS.minTtlMinutes).max(NAMESPACE_LIMITS.maxTtlMinutes).optional(),
});

export async function createNamespaceForKey(db: D1Database, p: AgentPrincipal, raw: unknown) {
  requireScope(p, "namespaces");
  const a = NamespaceArgs.parse(raw ?? {});
  const alias = await resolveScopedAlias(db, p, a.alias);
  if ((await countActiveNamespaces(db, p.keyId)) >= NAMESPACE_LIMITS.maxActivePerKey) {
    throw new AppError(429, "NAMESPACE_LIMIT", `At most ${NAMESPACE_LIMITS.maxActivePerKey} active namespaces per key.`);
  }
  try {
    return await createNamespace(db, {
      keyId: p.keyId,
      aliasId: alias.id,
      aliasAddress: alias.address,
      ...(a.tag ? { tag: a.tag } : {}),
      label: a.label ?? null,
      ...(a.ttlMinutes ? { ttlMinutes: a.ttlMinutes } : {}),
    });
  } catch (err) {
    if (err instanceof Error && /UNIQUE/i.test(err.message)) throw new AppError(409, "NAMESPACE_EXISTS", "That namespace already exists.");
    throw err;
  }
}

export async function listNamespacesForKey(db: D1Database, p: AgentPrincipal) {
  requireScope(p, "namespaces");
  return listNamespaces(db, { keyId: p.keyId, aliasIds: p.aliasIds, activeOnly: true });
}

export async function expireNamespaceForKey(db: D1Database, p: AgentPrincipal, id: string) {
  requireScope(p, "namespaces");
  const ns = await getNamespace(db, id);
  if (!ns || !p.aliasIds.includes(ns.aliasId)) throw notFound("Namespace not found for this key.");
  const trashed = await expireNamespace(db, ns);
  return { ok: true, trashed };
}

const addr = z.string().trim().max(320);
export const SendArgs = z.object({
  from: addr.optional(),
  to: z.array(addr).min(1).max(APPROVAL_LIMITS.maxRecipients),
  cc: z.array(addr).max(APPROVAL_LIMITS.maxRecipients).optional(),
  subject: z.string().max(APPROVAL_LIMITS.maxSubject),
  text: z.string().min(1).max(APPROVAL_LIMITS.maxBody),
  replyToMessageId: z.string().max(64).optional(),
  reason: z.string().max(500).optional(),
});

function cleanAddresses(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const n = normalizeLookupAddress(raw);
    if (!n || !splitAddress(n).valid) throw badRequest(`${raw} is not a valid address.`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export async function requestSendForKey(env: Env, p: AgentPrincipal, raw: unknown): Promise<SendRequest> {
  requireScope(p, "send");
  const a = SendArgs.parse(raw ?? {});
  const alias = await resolveScopedAlias(env.DB, p, a.from);
  const to = cleanAddresses(a.to);
  const cc = cleanAddresses(a.cc ?? []).filter((x) => !to.includes(x));
  if (to.length + cc.length > APPROVAL_LIMITS.maxRecipients) {
    throw badRequest(`At most ${APPROVAL_LIMITS.maxRecipients} recipients per request.`);
  }
  if (a.replyToMessageId) {
    const parent = await getMessageRow(env.DB, a.replyToMessageId);
    if (!parent || !parent.alias_id || !p.aliasIds.includes(parent.alias_id)) throw notFound("Message not found for this key.");
  }
  if ((await countPendingForKey(env.DB, p.keyId)) >= APPROVAL_LIMITS.maxPendingPerKey) {
    throw new AppError(429, "TOO_MANY_PENDING", `At most ${APPROVAL_LIMITS.maxPendingPerKey} requests may wait for approval at once.`);
  }
  if ((await countRequestsToday(env.DB, p.keyId)) >= p.dailySendLimit) {
    throw new AppError(429, "DAILY_SEND_LIMIT", `This key may file at most ${p.dailySendLimit} send requests per 24 hours.`);
  }
  const req = await createSendRequest(env.DB, {
    keyId: p.keyId,
    keyLabel: p.label,
    aliasId: alias.id,
    from: alias.address,
    to,
    cc,
    subject: a.subject,
    text: a.text,
    replyToMessageId: a.replyToMessageId ?? null,
    reason: a.reason ?? null,
  });
  await onSendRequestCreated(env, req).catch(() => undefined);
  return req;
}

export async function getSendRequestForKey(db: D1Database, p: AgentPrincipal, id: string) {
  requireScope(p, "send");
  const req = await getSendRequest(db, id);
  if (!req || req.keyId !== p.keyId) throw notFound("Send request not found for this key.");
  return req;
}

export async function cancelSendRequestForKey(db: D1Database, p: AgentPrincipal, id: string) {
  await getSendRequestForKey(db, p, id);
  if (!(await cancelSendRequest(db, id, p.keyId))) throw new AppError(409, "NOT_PENDING", "Only a pending request can be cancelled.");
  return getSendRequest(db, id);
}

/** What a key may see about itself. */
export async function describeKey(db: D1Database, p: AgentPrincipal) {
  return {
    id: p.keyId,
    label: p.label,
    scopes: [...p.scopes],
    aliases: (await scopedAliases(db, p)).map((a) => ({ id: a.id, address: a.address, label: a.label })),
    limits: {
      requestsPerMinute: p.ratePerMin,
      sendRequestsPerDay: p.dailySendLimit,
      maxWaitSeconds: WAIT_MAX_MS / 1000,
      namespaceTtlMinutes: { default: NAMESPACE_LIMITS.defaultTtlMinutes, max: NAMESPACE_LIMITS.maxTtlMinutes },
    },
    sending: "approval-required",
  };
}
