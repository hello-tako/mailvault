import type { Passkey } from "@mailvault/shared";
import { newId, nowIso, randomToken, sha256Hex } from "../lib/util";

/** A stored passkey. `publicKey` never leaves this module — see `toPublic`. */
export interface StoredPasskey {
  id: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[] | null;
  deviceLabel: string | null;
  userId: string | null;
  rpId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

interface PasskeyRow {
  id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  device_label: string | null;
  user_id: string | null;
  rp_id: string | null;
  created_at: string;
  last_used_at: string | null;
}

function toStored(r: PasskeyRow): StoredPasskey {
  let transports: string[] | null = null;
  if (r.transports) {
    try {
      const parsed: unknown = JSON.parse(r.transports);
      if (Array.isArray(parsed)) transports = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      /* stored value was not JSON; treat it as unknown */
    }
  }
  return {
    id: r.id,
    credentialId: r.credential_id,
    publicKey: r.public_key,
    counter: Number(r.counter ?? 0),
    transports,
    deviceLabel: r.device_label,
    userId: r.user_id ?? null,
    rpId: r.rp_id ?? null,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  };
}

/** What an API may return: which device, and when. Not the verifier. */
export function toPublic(p: StoredPasskey): Passkey {
  return {
    id: p.id,
    deviceLabel: p.deviceLabel,
    transports: p.transports,
    createdAt: p.createdAt,
    lastUsedAt: p.lastUsedAt,
  };
}

const SELECT_ALL = `SELECT id, credential_id, public_key, counter, transports, device_label, user_id, rp_id, created_at, last_used_at FROM passkeys ORDER BY created_at ASC`;

export async function listPasskeys(db: D1Database): Promise<StoredPasskey[]> {
  const { results } = await db.prepare(SELECT_ALL).all<PasskeyRow>();
  return (results ?? []).map(toStored);
}

export async function findPasskeyByCredential(db: D1Database, credentialId: string): Promise<StoredPasskey | null> {
  const row = await db
    .prepare(
      `SELECT id, credential_id, public_key, counter, transports, device_label, user_id, rp_id, created_at, last_used_at
       FROM passkeys WHERE credential_id = ?1`,
    )
    .bind(credentialId)
    .first<PasskeyRow>();
  return row ? toStored(row) : null;
}

/**
 * Returns a stable, opaque WebAuthn user handle (never the raw email address) for the
 * given actor. Reuses an existing stored `passkeys.user_id` when no per-actor handle has
 * been recorded yet so single-owner accounts keep a consistent user handle across devices.
 */
export async function getOrCreatePasskeyUserId(
  db: D1Database,
  actorEmail: string,
  existing?: StoredPasskey[],
): Promise<string> {
  const normalized = actorEmail.trim().toLowerCase() || "owner";
  const key = `webauthn.userId:${await sha256Hex(normalized)}`;
  const stored = await db
    .prepare(`SELECT value FROM app_settings WHERE key = ?1`)
    .bind(key)
    .first<{ value: string }>();
  if (stored?.value) return stored.value;

  const fromKey = existing?.find((p) => p.userId)?.userId ?? null;
  let candidate: string | null = null;
  if (fromKey) {
    const anyMapped = await db
      .prepare(`SELECT 1 AS ok FROM app_settings WHERE key LIKE 'webauthn.userId:%' LIMIT 1`)
      .first<{ ok: number }>();
    if (!anyMapped) candidate = fromKey;
  }
  if (!candidate) candidate = randomToken(32);

  await db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO NOTHING`,
    )
    .bind(key, candidate, nowIso())
    .run();
  const resolved = await db
    .prepare(`SELECT value FROM app_settings WHERE key = ?1`)
    .bind(key)
    .first<{ value: string }>();
  return resolved?.value || candidate;
}

export async function addPasskey(
  db: D1Database,
  input: {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[] | null;
    deviceLabel: string | null;
    userId?: string | null;
    rpId?: string | null;
    requireEmptyTable?: boolean;
  },
): Promise<StoredPasskey | null> {
  const now = nowIso();
  const id = newId();
  const userId = input.userId ?? null;
  const rpId = input.rpId ?? null;
  const sql = input.requireEmptyTable
    ? `INSERT INTO passkeys (id, credential_id, public_key, counter, transports, device_label, user_id, rp_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE NOT EXISTS (SELECT 1 FROM passkeys)`
    : `INSERT INTO passkeys (id, credential_id, public_key, counter, transports, device_label, user_id, rp_id, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`;
  const res = await db
    .prepare(sql)
    .bind(id, input.credentialId, input.publicKey, input.counter, JSON.stringify(input.transports ?? []), input.deviceLabel, userId, rpId, now)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return {
    id,
    credentialId: input.credentialId,
    publicKey: input.publicKey,
    counter: input.counter,
    transports: input.transports,
    deviceLabel: input.deviceLabel,
    userId,
    rpId,
    createdAt: now,
    lastUsedAt: null,
  };
}

export async function removePasskey(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM passkeys WHERE id = ?1`).bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function touchPasskey(db: D1Database, id: string, counter: number): Promise<void> {
  await db
    .prepare(
      `UPDATE passkeys
          SET counter = CASE WHEN ?2 > counter THEN ?2 ELSE counter END,
              last_used_at = ?3
        WHERE id = ?1`,
    )
    .bind(id, counter, nowIso())
    .run();
}

/**
 * Challenges and grants are single-purpose and minutes old, so expired rows are cleared
 * inline whenever a new one is written. There is no cron that deletes anything here —
 * that policy is about mail (SECURITY.md §10), and these are not mail.
 */
export async function newChallenge(db: D1Database, kind: "register" | "assert", ttlMs: number): Promise<string> {
  const now = Date.now();
  const challenge = randomToken();
  await db.batch([
    db.prepare(`DELETE FROM webauthn_challenges WHERE expires_at <= ?1`).bind(new Date(now).toISOString()),
    db
      .prepare(`INSERT INTO webauthn_challenges (id, kind, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)`)
      .bind(challenge, kind, new Date(now).toISOString(), new Date(now + ttlMs).toISOString()),
  ]);
  return challenge;
}

/** True only for a challenge that exists, matches `kind`, and has not expired. Consumed. */
export async function consumeChallenge(db: D1Database, challenge: string, kind: "register" | "assert"): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM webauthn_challenges WHERE id = ?1 AND kind = ?2 AND expires_at > ?3`)
    .bind(challenge, kind, nowIso())
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export interface Grant {
  token: string;
  expiresAt: string;
}

export interface GrantScope {
  actorEmail?: string | null;
  sessionId?: string | null;
  operation?: string | null;
}

interface GrantRow {
  actor_email: string | null;
  session_id: string | null;
  operation: string | null;
}

export async function newGrant(db: D1Database, ttlMs: number, scope?: GrantScope): Promise<Grant> {
  const now = Date.now();
  const token = randomToken();
  const expiresAt = new Date(now + ttlMs).toISOString();
  const actorEmail = scope?.actorEmail ? scope.actorEmail.trim().toLowerCase() : null;
  const sessionId = scope?.sessionId ?? null;
  const operation = scope?.operation ?? null;
  await db.batch([
    db.prepare(`DELETE FROM step_up_grants WHERE expires_at <= ?1`).bind(new Date(now).toISOString()),
    db
      .prepare(
        `INSERT INTO step_up_grants (token_hash, created_at, expires_at, actor_email, session_id, operation)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(await sha256Hex(token), new Date(now).toISOString(), expiresAt, actorEmail, sessionId, operation),
  ]);
  return { token, expiresAt };
}

/** Only the hash is looked up, so a read of this table cannot mint someone's unlock. */
export async function grantIsValid(
  db: D1Database,
  token: string | undefined,
  scope?: GrantScope,
): Promise<boolean> {
  if (!token) return false;
  const row = await db
    .prepare(
      `SELECT actor_email, session_id, operation
         FROM step_up_grants
        WHERE token_hash = ?1 AND expires_at > ?2`,
    )
    .bind(await sha256Hex(token), nowIso())
    .first<GrantRow>();
  if (!row) return false;
  if (row.actor_email && scope?.actorEmail !== undefined) {
    if (!scope.actorEmail || row.actor_email.toLowerCase() !== scope.actorEmail.trim().toLowerCase()) {
      return false;
    }
  }
  if (row.session_id && scope?.sessionId !== undefined && row.session_id !== scope.sessionId) {
    return false;
  }
  if (row.operation && scope?.operation !== undefined && row.operation !== scope.operation) {
    return false;
  }
  return true;
}

export async function revokeGrants(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM step_up_grants`).run();
}
