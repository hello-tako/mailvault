/**
 * CI namespaces: one plus-address per test run, on an alias the key already owns.
 *
 * `qa@acme.dev` + run `ci-4821` → `qa+ci-4821@acme.dev`. The inbound handler accepts that
 * address only while its row is active (an unknown `+tag` is still rejected, exactly like an
 * unknown alias), the mail lands on the base alias, and `to=<address>` selects only that run.
 * When the namespace expires the address stops receiving and its mail goes to Trash, which
 * the normal 30-day purge then empties.
 */
import { newId, nowIso, randomLocalPart } from "../lib/util";
import { moveMessagesToTrash } from "../db/messages";

export const NAMESPACE_LIMITS = {
  defaultTtlMinutes: 120,
  minTtlMinutes: 5,
  maxTtlMinutes: 24 * 60,
  maxActivePerKey: 100,
} as const;

export const NAMESPACE_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export interface AgentNamespace {
  id: string;
  aliasId: string;
  address: string;
  tag: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

interface NsRow {
  id: string;
  alias_id: string;
  address: string;
  tag: string;
  label: string | null;
  created_at: string;
  expires_at: string;
  expired_at: string | null;
}

function toNs(r: NsRow, now = Date.now()): AgentNamespace {
  return {
    id: r.id,
    aliasId: r.alias_id,
    address: r.address,
    tag: r.tag,
    label: r.label,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    expired: Boolean(r.expired_at) || Date.parse(r.expires_at) <= now,
  };
}

export function namespaceAddress(aliasAddress: string, tag: string): string {
  const at = aliasAddress.lastIndexOf("@");
  return `${aliasAddress.slice(0, at)}+${tag}@${aliasAddress.slice(at + 1)}`.toLowerCase();
}

export function splitSubaddress(address: string): { base: string; tag: string } | null {
  const at = address.lastIndexOf("@");
  if (at <= 0) return null;
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  if (plus <= 0 || plus === local.length - 1) return null;
  return { base: `${local.slice(0, plus)}@${address.slice(at + 1)}`.toLowerCase(), tag: local.slice(plus + 1).toLowerCase() };
}

export async function countActiveNamespaces(db: D1Database, keyId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM agent_namespaces WHERE key_id = ?1 AND expired_at IS NULL AND expires_at > ?2`)
    .bind(keyId, nowIso())
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function createNamespace(
  db: D1Database,
  input: { keyId: string | null; aliasId: string; aliasAddress: string; tag?: string; label?: string | null; ttlMinutes?: number },
): Promise<AgentNamespace> {
  const ttl = Math.min(
    Math.max(Math.floor(input.ttlMinutes ?? NAMESPACE_LIMITS.defaultTtlMinutes), NAMESPACE_LIMITS.minTtlMinutes),
    NAMESPACE_LIMITS.maxTtlMinutes,
  );
  const tag = (input.tag ?? `run-${randomLocalPart(10)}`).toLowerCase();
  const address = namespaceAddress(input.aliasAddress, tag);
  const now = new Date();
  const row: NsRow = {
    id: newId(),
    alias_id: input.aliasId,
    address,
    tag,
    label: input.label ?? null,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttl * 60_000).toISOString(),
    expired_at: null,
  };
  await db
    .prepare(
      `INSERT INTO agent_namespaces (id, key_id, alias_id, tag, address, label, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(row.id, input.keyId, row.alias_id, row.tag, row.address, row.label, row.created_at, row.expires_at)
    .run();
  return toNs(row);
}

export async function listNamespaces(db: D1Database, opts: { keyId?: string; aliasIds?: string[]; activeOnly?: boolean; limit?: number }) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.keyId) {
    binds.push(opts.keyId);
    where.push(`key_id = ?${binds.length}`);
  }
  if (opts.aliasIds) {
    if (opts.aliasIds.length === 0) return [];
    where.push(`alias_id IN (${opts.aliasIds.map((id) => (binds.push(id), `?${binds.length}`)).join(", ")})`);
  }
  if (opts.activeOnly) {
    binds.push(nowIso());
    where.push(`expired_at IS NULL AND expires_at > ?${binds.length}`);
  }
  binds.push(Math.min(Math.max(1, opts.limit ?? 50), 200));
  const { results } = await db
    .prepare(
      `SELECT id, alias_id, address, tag, label, created_at, expires_at, expired_at FROM agent_namespaces
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?${binds.length}`,
    )
    .bind(...binds)
    .all<NsRow>();
  return (results ?? []).map((r) => toNs(r));
}

export async function getNamespace(db: D1Database, id: string): Promise<AgentNamespace | null> {
  const r = await db
    .prepare(`SELECT id, alias_id, address, tag, label, created_at, expires_at, expired_at FROM agent_namespaces WHERE id = ?1`)
    .bind(id)
    .first<NsRow>();
  return r ? toNs(r) : null;
}

/**
 * The inbound check. A `+tag` address is accepted only when an unexpired namespace with that
 * exact address exists; returns the base alias address to deliver to, or null.
 */
export async function resolveActiveNamespace(db: D1Database, recipient: string, now = new Date()): Promise<{ aliasId: string } | null> {
  if (!splitSubaddress(recipient)) return null;
  const row = await db
    .prepare(`SELECT alias_id FROM agent_namespaces WHERE address = ?1 AND expired_at IS NULL AND expires_at > ?2 LIMIT 1`)
    .bind(recipient.toLowerCase(), now.toISOString())
    .first<{ alias_id: string }>()
    .catch(() => null);
  return row ? { aliasId: row.alias_id } : null;
}

/** Expire one namespace now: stop receiving, move its mail to Trash. */
export async function expireNamespace(db: D1Database, ns: Pick<AgentNamespace, "id" | "aliasId" | "address">): Promise<number> {
  await db.prepare(`UPDATE agent_namespaces SET expired_at = ?2 WHERE id = ?1 AND expired_at IS NULL`).bind(ns.id, nowIso()).run();
  const { results } = await db
    .prepare(`SELECT id FROM messages WHERE alias_id = ?1 AND lower(envelope_to) = ?2 AND trashed_at IS NULL LIMIT 500`)
    .bind(ns.aliasId, ns.address.toLowerCase())
    .all<{ id: string }>();
  const ids = (results ?? []).map((r) => r.id);
  return ids.length ? moveMessagesToTrash(db, ids) : 0;
}

/** Cron sweep: expire everything past its time. */
export async function sweepExpiredNamespaces(db: D1Database, now = new Date(), limit = 50): Promise<{ expired: number; trashed: number }> {
  const { results } = await db
    .prepare(`SELECT id, alias_id, address FROM agent_namespaces WHERE expired_at IS NULL AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2`)
    .bind(now.toISOString(), limit)
    .all<{ id: string; alias_id: string; address: string }>();
  let trashed = 0;
  for (const r of results ?? []) {
    trashed += await expireNamespace(db, { id: r.id, aliasId: r.alias_id, address: r.address });
  }
  return { expired: (results ?? []).length, trashed };
}
