/**
 * App passwords for the IMAP/SMTP gateway: one per device, scoped to one alias.
 *
 * Format: 16 lowercase letters, shown as four groups ("abcd efgh ijkl mnop") — the format a
 * Gmail/Outlook user already knows from Google's own app passwords. 26^16 ≈ 2^75, generated
 * with the platform CSPRNG. Spaces and case are ignored when a client sends it back.
 *
 * Storage: HMAC-SHA256(pepper, salt || password). A slow KDF protects guessable human
 * passwords; this secret is 75 random bits that a person never chooses, so a fast keyed hash
 * is the right tool (and keeps sign-in inside the Worker's CPU budget). The optional pepper
 * (GATEWAY_PASSWORD_PEPPER) means a leaked D1 export alone cannot even test guesses offline.
 */
import { newId, nowIso } from "../lib/util";
import { hmacHex, timingSafeEqualHex } from "./signing";

export const APP_PASSWORD_LENGTH = 16;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz";
export const GATEWAY_SCOPES = ["imap", "smtp"] as const;
export type GatewayScope = (typeof GATEWAY_SCOPES)[number];

/** Brute-force lockout: this many failures in the window locks the username or the IP. */
export const LOCKOUT_FAILURES_PER_USER = 10;
export const LOCKOUT_FAILURES_PER_IP = 20;
export const LOCKOUT_WINDOW_MINUTES = 15;

export function generateAppPassword(): string {
  const out: string[] = [];
  // Rejection sampling keeps every letter equally likely (256 is not a multiple of 26).
  while (out.length < APP_PASSWORD_LENGTH) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    for (const b of bytes) {
      if (b < 234 && out.length < APP_PASSWORD_LENGTH) out.push(ALPHABET[b % 26]!);
    }
  }
  return out.join("");
}

export function formatAppPassword(password: string): string {
  return password.match(/.{1,4}/g)?.join(" ") ?? password;
}

export function normalizeAppPassword(input: string): string {
  return input.replace(/[\s-]+/g, "").toLowerCase();
}

function randomSalt(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function hashAppPassword(pepper: string | undefined, salt: string, password: string): Promise<string> {
  return hmacHex(pepper && pepper.length > 0 ? pepper : "mailvault-gateway-v1", `${salt}${password}`);
}

export interface AppPasswordRow {
  id: string;
  alias_id: string;
  label: string;
  salt: string;
  secret_hash: string;
  hint: string;
  scopes: string;
  created_by: string | null;
  created_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  last_used_proto: string | null;
  revoked_at: string | null;
}

export interface PublicAppPassword {
  id: string;
  aliasId: string;
  aliasAddress: string | null;
  label: string;
  hint: string;
  scopes: GatewayScope[];
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  lastUsedProto: string | null;
  revokedAt: string | null;
}

export function parseScopes(raw: string): GatewayScope[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is GatewayScope => (GATEWAY_SCOPES as readonly string[]).includes(s));
}

function toPublic(row: AppPasswordRow & { address?: string | null }): PublicAppPassword {
  return {
    id: row.id,
    aliasId: row.alias_id,
    aliasAddress: row.address ?? null,
    label: row.label,
    hint: row.hint,
    scopes: parseScopes(row.scopes),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    lastUsedIp: row.last_used_ip,
    lastUsedProto: row.last_used_proto,
    revokedAt: row.revoked_at,
  };
}

export async function createAppPassword(
  db: D1Database,
  pepper: string | undefined,
  input: { aliasId: string; label: string; scopes: GatewayScope[]; createdBy?: string | null },
): Promise<{ record: PublicAppPassword; password: string }> {
  const password = generateAppPassword();
  const salt = randomSalt();
  const hash = await hashAppPassword(pepper, salt, password);
  const id = newId();
  const now = nowIso();
  const scopes = [...new Set(input.scopes)].join(",") || "imap,smtp";
  await db
    .prepare(
      `INSERT INTO gateway_app_passwords
         (id, alias_id, label, salt, secret_hash, hint, scopes, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    )
    .bind(id, input.aliasId, input.label, salt, hash, password.slice(-4), scopes, input.createdBy ?? null, now)
    .run();
  const row = await db
    .prepare(
      `SELECT p.*, a.address FROM gateway_app_passwords p LEFT JOIN aliases a ON a.id = p.alias_id WHERE p.id = ?1`,
    )
    .bind(id)
    .first<AppPasswordRow & { address: string | null }>();
  return { record: toPublic(row!), password };
}

export async function listAppPasswords(db: D1Database, aliasId?: string): Promise<PublicAppPassword[]> {
  const stmt = aliasId
    ? db
        .prepare(
          `SELECT p.*, a.address FROM gateway_app_passwords p LEFT JOIN aliases a ON a.id = p.alias_id
            WHERE p.alias_id = ?1 ORDER BY p.revoked_at IS NOT NULL, p.created_at DESC LIMIT 200`,
        )
        .bind(aliasId)
    : db.prepare(
        `SELECT p.*, a.address FROM gateway_app_passwords p LEFT JOIN aliases a ON a.id = p.alias_id
          ORDER BY p.revoked_at IS NOT NULL, p.created_at DESC LIMIT 200`,
      );
  const { results } = await stmt.all<AppPasswordRow & { address: string | null }>();
  return (results ?? []).map(toPublic);
}

export async function revokeAppPassword(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE gateway_app_passwords SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL`)
    .bind(id, nowIso())
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export type AuthOutcome =
  | "ok"
  | "bad_password"
  | "unknown_user"
  | "locked"
  | "revoked"
  | "scope"
  | "inactive";

export interface GatewayIdentity {
  aliasId: string;
  address: string;
  label: string | null;
  domainId: string;
  passwordId: string;
  scopes: GatewayScope[];
}

async function recentFailures(db: D1Database, column: "username" | "remote_ip", value: string): Promise<number> {
  const since = new Date(Date.now() - LOCKOUT_WINDOW_MINUTES * 60_000).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM gateway_auth_events
        WHERE ${column === "username" ? "username" : "remote_ip"} = ?1 AND at >= ?2
          AND outcome IN ('bad_password', 'unknown_user', 'revoked')`,
    )
    .bind(value, since)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function recordAuthEvent(
  db: D1Database,
  e: {
    username: string;
    aliasId?: string | null;
    passwordId?: string | null;
    proto: GatewayScope;
    remoteIp?: string | null;
    outcome: AuthOutcome;
    client?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO gateway_auth_events (id, at, username, alias_id, password_id, proto, remote_ip, outcome, client)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    )
    .bind(
      newId(),
      nowIso(),
      e.username.slice(0, 320),
      e.aliasId ?? null,
      e.passwordId ?? null,
      e.proto,
      e.remoteIp?.slice(0, 64) ?? null,
      e.outcome,
      e.client?.slice(0, 120) ?? null,
    )
    .run();
}

/**
 * Check a username (the alias address) and app password for one protocol. Every attempt is
 * written to the audit log; the lockout counts failures per username and per client IP over
 * the last LOCKOUT_WINDOW_MINUTES, so a guesser is stopped long before 2^75 matters.
 */
export async function authenticateGatewayLogin(
  db: D1Database,
  pepper: string | undefined,
  input: { username: string; password: string; proto: GatewayScope; remoteIp?: string | null; client?: string | null },
): Promise<{ ok: true; identity: GatewayIdentity } | { ok: false; outcome: AuthOutcome }> {
  const username = input.username.trim().toLowerCase();
  const remoteIp = input.remoteIp ?? null;
  const base = { username, proto: input.proto, remoteIp, client: input.client ?? null };

  const [userFails, ipFails] = await Promise.all([
    recentFailures(db, "username", username),
    remoteIp ? recentFailures(db, "remote_ip", remoteIp) : Promise.resolve(0),
  ]);
  if (userFails >= LOCKOUT_FAILURES_PER_USER || ipFails >= LOCKOUT_FAILURES_PER_IP) {
    await recordAuthEvent(db, { ...base, outcome: "locked" });
    return { ok: false, outcome: "locked" };
  }

  const alias = await db
    .prepare(`SELECT id, address, label, status, domain_id FROM aliases WHERE address = ?1`)
    .bind(username)
    .first<{ id: string; address: string; label: string | null; status: string; domain_id: string }>();
  const password = normalizeAppPassword(input.password);
  if (!alias) {
    await recordAuthEvent(db, { ...base, outcome: "unknown_user" });
    return { ok: false, outcome: "unknown_user" };
  }

  const { results } = await db
    .prepare(`SELECT * FROM gateway_app_passwords WHERE alias_id = ?1 ORDER BY created_at DESC LIMIT 50`)
    .bind(alias.id)
    .all<AppPasswordRow>();
  let matched: AppPasswordRow | null = null;
  for (const row of results ?? []) {
    const hash = await hashAppPassword(pepper, row.salt, password);
    if (timingSafeEqualHex(hash, row.secret_hash)) matched = row;
  }
  if (!matched) {
    await recordAuthEvent(db, { ...base, aliasId: alias.id, outcome: "bad_password" });
    return { ok: false, outcome: "bad_password" };
  }
  if (matched.revoked_at) {
    await recordAuthEvent(db, { ...base, aliasId: alias.id, passwordId: matched.id, outcome: "revoked" });
    return { ok: false, outcome: "revoked" };
  }
  if (alias.status !== "ACTIVE") {
    await recordAuthEvent(db, { ...base, aliasId: alias.id, passwordId: matched.id, outcome: "inactive" });
    return { ok: false, outcome: "inactive" };
  }
  const scopes = parseScopes(matched.scopes);
  if (!scopes.includes(input.proto)) {
    await recordAuthEvent(db, { ...base, aliasId: alias.id, passwordId: matched.id, outcome: "scope" });
    return { ok: false, outcome: "scope" };
  }
  await Promise.all([
    recordAuthEvent(db, { ...base, aliasId: alias.id, passwordId: matched.id, outcome: "ok" }),
    db
      .prepare(
        `UPDATE gateway_app_passwords SET last_used_at = ?2, last_used_ip = ?3, last_used_proto = ?4 WHERE id = ?1`,
      )
      .bind(matched.id, nowIso(), remoteIp, input.proto)
      .run(),
  ]);
  return {
    ok: true,
    identity: {
      aliasId: alias.id,
      address: alias.address,
      label: alias.label,
      domainId: alias.domain_id,
      passwordId: matched.id,
      scopes,
    },
  };
}

/**
 * Re-check that a session's password is still valid (not revoked, alias still active). The
 * gateway calls this on every request through `aliasId` + `passwordId`, so a revoke in Settings
 * cuts a connected phone off on its next command rather than at its next login.
 */
export async function assertSessionLive(
  db: D1Database,
  aliasId: string,
  passwordId: string,
): Promise<{ address: string; domainId: string; scopes: GatewayScope[] } | null> {
  const row = await db
    .prepare(
      `SELECT a.address, a.domain_id, a.status, p.scopes, p.revoked_at
         FROM gateway_app_passwords p JOIN aliases a ON a.id = p.alias_id
        WHERE p.id = ?1 AND p.alias_id = ?2`,
    )
    .bind(passwordId, aliasId)
    .first<{ address: string; domain_id: string; status: string; scopes: string; revoked_at: string | null }>();
  if (!row || row.revoked_at || row.status !== "ACTIVE") return null;
  return { address: row.address, domainId: row.domain_id, scopes: parseScopes(row.scopes) };
}

export interface AuthEventRow {
  id: string;
  at: string;
  username: string;
  proto: string;
  remote_ip: string | null;
  outcome: string;
  client: string | null;
}

export async function listAuthEvents(db: D1Database, limit = 50): Promise<AuthEventRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, at, username, proto, remote_ip, outcome, client FROM gateway_auth_events ORDER BY at DESC LIMIT ?1`,
    )
    .bind(Math.max(1, Math.min(limit, 200)))
    .all<AuthEventRow>();
  return results ?? [];
}

export interface PasswordActivity {
  passwordId: string;
  aliasAddress: string | null;
  createdAt: string;
  revoked: boolean;
  /** A mail app signed in with this password over IMAP / SMTP since it was created. */
  imap: { ok: boolean; at: string | null; client: string | null };
  smtp: { ok: boolean; at: string | null; client: string | null };
  /**
   * The newest failed sign-in for this alias since the password was created, so the setup
   * wizard can say "wrong password" or "locked" instead of waiting forever.
   */
  lastFailure: { outcome: AuthOutcome; proto: GatewayScope; at: string } | null;
}

/**
 * What the Gmail-exit setup wizard polls while the user types the settings into their mail
 * app: did a sign-in with THIS password succeed yet, per protocol, and if not, the latest
 * failure for the same address (bad password / locked / unknown user carry no password id).
 */
export async function passwordActivity(db: D1Database, passwordId: string): Promise<PasswordActivity | null> {
  const pw = await db
    .prepare(
      `SELECT p.id, p.alias_id, p.created_at, p.revoked_at, a.address
         FROM gateway_app_passwords p LEFT JOIN aliases a ON a.id = p.alias_id WHERE p.id = ?1`,
    )
    .bind(passwordId)
    .first<{ id: string; alias_id: string; created_at: string; revoked_at: string | null; address: string | null }>();
  if (!pw) return null;
  const okRows = await db
    .prepare(
      `SELECT proto, MAX(at) AS at, client FROM gateway_auth_events
        WHERE password_id = ?1 AND outcome = 'ok' GROUP BY proto`,
    )
    .bind(pw.id)
    .all<{ proto: GatewayScope; at: string; client: string | null }>();
  const byProto = new Map((okRows.results ?? []).map((r) => [r.proto, r]));
  const fail = await db
    .prepare(
      `SELECT outcome, proto, at FROM gateway_auth_events
        WHERE (alias_id = ?1 OR username = ?2) AND outcome <> 'ok' AND at >= ?3
        ORDER BY at DESC LIMIT 1`,
    )
    .bind(pw.alias_id, (pw.address ?? "").toLowerCase(), pw.created_at)
    .first<{ outcome: AuthOutcome; proto: GatewayScope; at: string }>();
  const okAt = (p: GatewayScope) => byProto.get(p)?.at ?? null;
  const newestOk = [okAt("imap"), okAt("smtp")].filter(Boolean).sort().pop() ?? null;
  return {
    passwordId: pw.id,
    aliasAddress: pw.address,
    createdAt: pw.created_at,
    revoked: pw.revoked_at !== null,
    imap: { ok: byProto.has("imap"), at: okAt("imap"), client: byProto.get("imap")?.client ?? null },
    smtp: { ok: byProto.has("smtp"), at: okAt("smtp"), client: byProto.get("smtp")?.client ?? null },
    // A failure older than the newest success is history, not the current problem.
    lastFailure: fail && (!newestOk || fail.at > newestOk) ? fail : null,
  };
}
