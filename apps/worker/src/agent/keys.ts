/**
 * Scoped API keys for agents and CI.
 *
 * A key is a 256-bit random token (`mv_agent_` + 43 base64url chars) shown once; only its
 * SHA-256 is stored. A key opens exactly the aliases listed for it in `agent_key_aliases` and
 * does exactly what its scopes say:
 *   read        list and read messages (safe_text only — never raw HTML)
 *   wait        long-poll for the next message / OTP
 *   send        ASK to send: creates a request a person must approve in the web app
 *   namespaces  create short-lived CI subaddresses (base+run-xyz@domain)
 * There is deliberately no scope that sends without a person.
 */
import { nowIso, newId, randomToken, sha256Hex } from "../lib/util";

export const AGENT_SCOPES = ["read", "wait", "send", "namespaces"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export const AGENT_TOKEN_PREFIX = "mv_agent_";
export const AGENT_TOKEN_RE = /^mv_agent_[A-Za-z0-9_-]{40,64}$/;
export const AGENT_LIMITS = {
  maxKeys: 50,
  maxAliasesPerKey: 50,
  defaultRatePerMin: 120,
  maxRatePerMin: 600,
  defaultDailySends: 20,
  maxDailySends: 200,
} as const;

export interface AgentKeyRecord {
  id: string;
  label: string;
  hint: string;
  scopes: AgentScope[];
  aliasIds: string[];
  aliases: Array<{ id: string; address: string }>;
  ratePerMin: number;
  dailySendLimit: number;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** What a request authenticated with a key is allowed to touch. */
export interface AgentPrincipal {
  keyId: string;
  label: string;
  scopes: Set<AgentScope>;
  aliasIds: string[];
  ratePerMin: number;
  dailySendLimit: number;
}

interface KeyRow {
  id: string;
  label: string;
  token_hint: string;
  scopes: string;
  rate_limit_per_min: number;
  daily_send_limit: number;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

export function parseScopes(raw: string): AgentScope[] {
  const allowed = new Set<string>(AGENT_SCOPES);
  return [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => allowed.has(s)))] as AgentScope[];
}

export function mintAgentToken(): string {
  return `${AGENT_TOKEN_PREFIX}${randomToken(32)}`;
}

export function tokenHint(token: string): string {
  return `${token.slice(0, 13)}…${token.slice(-4)}`;
}

export async function createAgentKey(
  db: D1Database,
  input: {
    label: string;
    scopes: AgentScope[];
    aliasIds: string[];
    ratePerMin?: number;
    dailySendLimit?: number;
    expiresAt?: string | null;
    createdBy?: string | null;
  },
): Promise<{ token: string; id: string }> {
  const token = mintAgentToken();
  const id = newId();
  const now = nowIso();
  const rate = Math.min(Math.max(1, Math.floor(input.ratePerMin ?? AGENT_LIMITS.defaultRatePerMin)), AGENT_LIMITS.maxRatePerMin);
  const daily = Math.min(Math.max(0, Math.floor(input.dailySendLimit ?? AGENT_LIMITS.defaultDailySends)), AGENT_LIMITS.maxDailySends);
  const statements = [
    db
      .prepare(
        `INSERT INTO agent_keys (id, label, token_hash, token_hint, scopes, rate_limit_per_min, daily_send_limit, created_by, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      )
      .bind(id, input.label, await sha256Hex(token), tokenHint(token), input.scopes.join(","), rate, daily, input.createdBy ?? null, now, input.expiresAt ?? null),
    ...[...new Set(input.aliasIds)].map((aliasId) =>
      db.prepare(`INSERT INTO agent_key_aliases (key_id, alias_id) VALUES (?1, ?2)`).bind(id, aliasId),
    ),
  ];
  await db.batch(statements);
  return { token, id };
}

export async function countActiveKeys(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM agent_keys WHERE revoked_at IS NULL`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function listAgentKeys(db: D1Database): Promise<AgentKeyRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT id, label, token_hint, scopes, rate_limit_per_min, daily_send_limit, created_by, created_at, expires_at, last_used_at, revoked_at
         FROM agent_keys ORDER BY revoked_at IS NOT NULL, created_at DESC LIMIT 200`,
    )
    .all<KeyRow>();
  const { results: links } = await db
    .prepare(
      `SELECT ka.key_id, a.id, a.address FROM agent_key_aliases ka JOIN aliases a ON a.id = ka.alias_id ORDER BY a.address`,
    )
    .all<{ key_id: string; id: string; address: string }>();
  const byKey = new Map<string, Array<{ id: string; address: string }>>();
  for (const l of links ?? []) {
    const list = byKey.get(l.key_id) ?? [];
    list.push({ id: l.id, address: l.address });
    byKey.set(l.key_id, list);
  }
  return (results ?? []).map((r) => {
    const aliases = byKey.get(r.id) ?? [];
    return {
      id: r.id,
      label: r.label,
      hint: r.token_hint,
      scopes: parseScopes(r.scopes),
      aliasIds: aliases.map((a) => a.id),
      aliases,
      ratePerMin: Number(r.rate_limit_per_min),
      dailySendLimit: Number(r.daily_send_limit),
      createdBy: r.created_by,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    };
  });
}

export async function revokeAgentKey(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE agent_keys SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL`)
    .bind(id, nowIso())
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

/** Bearer token from an Authorization header, or null when it is not an agent key at all. */
export function bearerAgentToken(header: string | undefined | null): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec((header ?? "").trim());
  if (!m || !m[1]!.startsWith(AGENT_TOKEN_PREFIX)) return null;
  return m[1]!;
}

/**
 * Resolve a token to its principal. Revoked, expired, malformed or unknown → null. A key whose
 * aliases were all deleted resolves to a principal with no aliases, which can see nothing.
 */
export async function authenticateAgentToken(
  db: D1Database,
  token: string,
  ip: string | null,
  now = new Date(),
): Promise<AgentPrincipal | null> {
  if (!AGENT_TOKEN_RE.test(token)) return null;
  const row = await db
    .prepare(
      `SELECT id, label, scopes, rate_limit_per_min, daily_send_limit, expires_at
         FROM agent_keys WHERE token_hash = ?1 AND revoked_at IS NULL LIMIT 1`,
    )
    .bind(await sha256Hex(token))
    .first<{ id: string; label: string; scopes: string; rate_limit_per_min: number; daily_send_limit: number; expires_at: string | null }>();
  if (!row) return null;
  if (row.expires_at && Date.parse(row.expires_at) <= now.getTime()) return null;
  const { results } = await db
    .prepare(
      `SELECT ka.alias_id FROM agent_key_aliases ka JOIN aliases a ON a.id = ka.alias_id
        WHERE ka.key_id = ?1 AND a.status = 'ACTIVE'`,
    )
    .bind(row.id)
    .all<{ alias_id: string }>();
  // Best effort: a failed bookkeeping write must not fail the request.
  await db
    .prepare(`UPDATE agent_keys SET last_used_at = ?2, last_used_ip = ?3 WHERE id = ?1`)
    .bind(row.id, now.toISOString(), ip)
    .run()
    .catch(() => undefined);
  return {
    keyId: row.id,
    label: row.label,
    scopes: new Set(parseScopes(row.scopes)),
    aliasIds: (results ?? []).map((r) => r.alias_id),
    ratePerMin: Number(row.rate_limit_per_min),
    dailySendLimit: Number(row.daily_send_limit),
  };
}
