import type { WorkspacePlan, WorkspaceRole } from "@mailvault/shared";
import { conflict, forbidden, unauthorized } from "../lib/errors";
import { newId, nowIso, randomToken } from "../lib/util";
import {
  hashPassword,
  mintSessionToken,
  sha256HexToken,
  toBase64Url,
  verifyPassword,
} from "../saas/crypto";

export interface SaasUserRecord {
  id: string;
  email: string;
  displayName: string | null;
  status: string;
  emailVerifiedAt?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
}

export interface SaasWorkspaceRecord {
  id: string;
  slug: string;
  name: string;
  ownerUserId: string;
  plan: WorkspacePlan;
  mode: "BYOC" | "SELF_HOSTED";
  role: WorkspaceRole;
}

export interface VerifiedSaasSession {
  sessionId: string;
  user: SaasUserRecord;
  workspace: SaasWorkspaceRecord;
}

function slugifyWorkspace(raw: string): string {
  const cleaned = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "vault";
}

export async function countSaasUsers(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM users`).first<{ c: number }>();
  return Number(row?.c ?? 0);
}

export async function registerSaasAccount(
  db: D1Database,
  input: {
    email: string;
    password: string;
    displayName?: string | null;
    workspaceName?: string | null;
    mode?: "BYOC" | "SELF_HOSTED";
  },
): Promise<{ user: SaasUserRecord; workspace: SaasWorkspaceRecord }> {
  const email = input.email.trim().toLowerCase();
  const existing = await db
    .prepare(`SELECT id FROM users WHERE email = ?1`)
    .bind(email)
    .first<{ id: string }>();
  if (existing) {
    throw conflict("An account with this email already exists.");
  }

  const now = nowIso();
  const userId = newId();
  const workspaceId = newId();
  const displayName = input.displayName?.trim() || email.split("@")[0] || "Owner";
  const workspaceName = input.workspaceName?.trim() || `${displayName}'s MailVault`;
  const slug = `${slugifyWorkspace(workspaceName)}-${workspaceId.slice(0, 6)}`;
  const { hash, salt } = await hashPassword(input.password);
  const mode = input.mode ?? "BYOC";

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, email, display_name, password_hash, password_salt, status, created_at, updated_at, last_login_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'ACTIVE', ?6, ?6, ?6)`,
        )
        .bind(userId, email, displayName, hash, salt, now),
      db
        .prepare(
          `INSERT INTO workspaces (id, slug, name, owner_user_id, plan, mode, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'FREE', ?5, ?6, ?6)`,
        )
        .bind(workspaceId, slug, workspaceName, userId, mode, now),
      db
        .prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
           VALUES (?1, ?2, 'owner', ?3)`,
        )
        .bind(workspaceId, userId, now),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (/UNIQUE constraint failed/i.test(msg)) {
      throw conflict("An account with this email already exists.");
    }
    throw err;
  }

  return {
    user: { id: userId, email, displayName, status: "ACTIVE", createdAt: now },
    workspace: {
      id: workspaceId,
      slug,
      name: workspaceName,
      ownerUserId: userId,
      plan: "FREE",
      mode,
      role: "owner",
    },
  };
}

const DUMMY_SALT = toBase64Url(new Uint8Array(16).fill(7));

export async function authenticateSaasUser(
  db: D1Database,
  input: { email: string; password: string },
): Promise<{ user: SaasUserRecord; workspace: SaasWorkspaceRecord }> {
  const email = input.email.trim().toLowerCase();
  const row = await db
    .prepare(
      `SELECT id, email, display_name, password_hash, password_salt, status, created_at
         FROM users WHERE email = ?1`,
    )
    .bind(email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      password_hash: string;
      password_salt: string;
      status: string;
      created_at: string;
    }>();

  if (!row) {
    // Burn identical PBKDF2 work on unknown emails to prevent user enumeration timing leaks.
    await hashPassword(input.password, DUMMY_SALT);
    throw unauthorized("Invalid email or password.");
  }

  const ok = await verifyPassword(input.password, row.password_hash, row.password_salt);
  if (!ok || row.status !== "ACTIVE") {
    throw unauthorized("Invalid email or password.");
  }

  const ws = await db
    .prepare(
      `SELECT w.id, w.slug, w.name, w.owner_user_id, w.plan, w.mode, m.role
         FROM workspace_members m
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = ?1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC
        LIMIT 1`,
    )
    .bind(row.id)
    .first<{
      id: string;
      slug: string;
      name: string;
      owner_user_id: string;
      plan: WorkspacePlan;
      mode: "BYOC" | "SELF_HOSTED";
      role: WorkspaceRole;
    }>();

  if (!ws) {
    throw unauthorized("Account has no active workspace.");
  }

  const now = nowIso();
  await db
    .prepare(`UPDATE users SET last_login_at = ?2, updated_at = ?2 WHERE id = ?1`)
    .bind(row.id, now)
    .run();

  return {
    user: {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      status: row.status,
      createdAt: row.created_at,
    },
    workspace: {
      id: ws.id,
      slug: ws.slug,
      name: ws.name,
      ownerUserId: ws.owner_user_id,
      plan: ws.plan,
      mode: ws.mode,
      role: ws.role,
    },
  };
}

export async function createSaasSession(
  db: D1Database,
  input: {
    userId: string;
    workspaceId: string;
    userAgent?: string | null;
    ipHint?: string | null;
    ttlDays?: number;
  },
): Promise<{ token: string; expiresAt: string }> {
  const token = mintSessionToken();
  const tokenHash = await sha256HexToken(token);
  const now = nowIso();
  const ttlMs = (input.ttlDays ?? 14) * 24 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();

  await db
    .prepare(
      `INSERT INTO user_sessions
         (id, token_hash, user_id, workspace_id, user_agent, ip_hint, expires_at, created_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
    )
    .bind(
      newId(),
      tokenHash,
      input.userId,
      input.workspaceId,
      (input.userAgent ?? "").slice(0, 256) || null,
      input.ipHint ?? null,
      expiresAt,
      now,
    )
    .run();

  return { token, expiresAt };
}

export async function verifySaasSessionToken(
  db: D1Database,
  rawToken: string,
): Promise<VerifiedSaasSession | null> {
  if (!rawToken || !rawToken.startsWith("mv_sess_") || rawToken.length > 128) return null;
  const tokenHash = await sha256HexToken(rawToken);
  const now = nowIso();
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.last_seen_at,
              u.id AS user_id, u.email, u.display_name, u.status, u.email_verified_at, u.created_at AS user_created_at,
              w.id AS ws_id, w.slug, w.name AS ws_name, w.owner_user_id, w.plan, w.mode,
              m.role
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         JOIN workspaces w ON w.id = s.workspace_id
         JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = u.id
        WHERE s.token_hash = ?1
          AND s.revoked_at IS NULL
          AND s.expires_at > ?2
          AND u.status = 'ACTIVE'
        LIMIT 1`,
    )
    .bind(tokenHash, now)
    .first<{
      session_id: string;
      last_seen_at: string | null;
      user_id: string;
      email: string;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      user_created_at: string;
      ws_id: string;
      slug: string;
      ws_name: string;
      owner_user_id: string;
      plan: WorkspacePlan;
      mode: "BYOC" | "SELF_HOSTED";
      role: WorkspaceRole;
    }>();

  if (!row) return null;
  // Throttle last_seen_at writes to once every 5 minutes to avoid a blocking D1 UPDATE on every read.
  const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
  if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > 5 * 60_000) {
    await db
      .prepare(`UPDATE user_sessions SET last_seen_at = ?2 WHERE id = ?1`)
      .bind(row.session_id, now)
      .run()
      .catch(() => undefined);
  }

  return {
    sessionId: row.session_id,
    user: {
      id: row.user_id,
      email: row.email,
      displayName: row.display_name,
      status: row.status,
      emailVerifiedAt: row.email_verified_at,
      createdAt: row.user_created_at,
    },
    workspace: {
      id: row.ws_id,
      slug: row.slug,
      name: row.ws_name,
      ownerUserId: row.owner_user_id,
      plan: row.plan,
      mode: row.mode,
      role: row.role,
    },
  };
}

export async function revokeSaasSession(db: D1Database, rawToken: string): Promise<boolean> {
  if (!rawToken || !rawToken.startsWith("mv_sess_")) return false;
  const tokenHash = await sha256HexToken(rawToken);
  const res = await db
    .prepare(
      `UPDATE user_sessions SET revoked_at = ?2 WHERE token_hash = ?1 AND revoked_at IS NULL`,
    )
    .bind(tokenHash, nowIso())
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Resolve or lazily provision a workspace for any authenticated Actor (both native SaaS
 * sessions and Cloudflare Access / local dev-bypass owners).
 */
export async function ensureWorkspaceForActor(
  db: D1Database,
  actor: { email: string; userId?: string; workspaceId?: string; role?: WorkspaceRole },
): Promise<SaasWorkspaceRecord> {
  if (actor.workspaceId && actor.userId) {
    const direct = await db
      .prepare(
        `SELECT w.id, w.slug, w.name, w.owner_user_id, w.plan, w.mode, m.role
           FROM workspaces w
           JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = ?2
          WHERE w.id = ?1 LIMIT 1`,
      )
      .bind(actor.workspaceId, actor.userId)
      .first<{
        id: string;
        slug: string;
        name: string;
        owner_user_id: string;
        plan: WorkspacePlan;
        mode: "BYOC" | "SELF_HOSTED";
        role: WorkspaceRole;
      }>();
    if (direct) {
      return {
        id: direct.id,
        slug: direct.slug,
        name: direct.name,
        ownerUserId: direct.owner_user_id,
        plan: direct.plan,
        mode: direct.mode,
        role: direct.role,
      };
    }
  }

  const email = actor.email.trim().toLowerCase();
  const byEmail = await db
    .prepare(
      `SELECT w.id, w.slug, w.name, w.owner_user_id, w.plan, w.mode, m.role
         FROM users u
         JOIN workspace_members m ON m.user_id = u.id
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE u.email = ?1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.created_at ASC
        LIMIT 1`,
    )
    .bind(email)
    .first<{
      id: string;
      slug: string;
      name: string;
      owner_user_id: string;
      plan: WorkspacePlan;
      mode: "BYOC" | "SELF_HOSTED";
      role: WorkspaceRole;
    }>();

  if (byEmail) {
    return {
      id: byEmail.id,
      slug: byEmail.slug,
      name: byEmail.name,
      ownerUserId: byEmail.owner_user_id,
      plan: byEmail.plan,
      mode: byEmail.mode,
      role: byEmail.role,
    };
  }

  // Bootstrap a deterministic self-hosted workspace for Cloudflare Access / dev-bypass actors.
  const created = await registerSaasAccount(db, {
    email,
    password: `access-federated-${newId()}-${newId()}`,
    displayName: email.split("@")[0] || "Owner",
    workspaceName: "Primary MailVault",
    mode: "SELF_HOSTED",
  });
  return created.workspace;
}

export async function listWorkspaceMembers(
  db: D1Database,
  workspaceId: string,
): Promise<Array<{ userId: string; email: string; displayName: string | null; role: WorkspaceRole; createdAt: string }>> {
  const { results } = await db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.display_name, m.role, m.created_at
         FROM workspace_members m
         JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC`,
    )
    .bind(workspaceId)
    .all<{
      user_id: string;
      email: string;
      display_name: string | null;
      role: WorkspaceRole;
      created_at: string;
    }>();
  return (results ?? []).map((r) => ({
    userId: r.user_id,
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    createdAt: r.created_at,
  }));
}

export async function addWorkspaceMember(
  db: D1Database,
  workspaceId: string,
  input: { email: string; password?: string; displayName?: string; role: WorkspaceRole },
): Promise<{ userId: string; email: string; role: WorkspaceRole }> {
  const email = input.email.trim().toLowerCase();
  const now = nowIso();
  let user = await db
    .prepare(`SELECT id, email FROM users WHERE email = ?1`)
    .bind(email)
    .first<{ id: string; email: string }>();
  if (!user) {
    const userId = newId();
    const { hash, salt } = await hashPassword(input.password || `invite-${newId()}`);
    await db
      .prepare(
        `INSERT INTO users (id, email, display_name, password_hash, password_salt, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'ACTIVE', ?6, ?6)`,
      )
      .bind(userId, email, input.displayName?.trim() || email.split("@")[0] || "Member", hash, salt, now)
      .run();
    user = { id: userId, email };
  }
  await db
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role`,
    )
    .bind(workspaceId, user.id, input.role, now)
    .run();
  return { userId: user.id, email: user.email, role: input.role };
}

export async function findSaasUserByEmail(
  db: D1Database,
  rawEmail: string,
): Promise<SaasUserRecord | null> {
  const email = rawEmail.trim().toLowerCase();
  const row = await db
    .prepare(
      `SELECT id, email, display_name, status, email_verified_at, avatar_url, created_at
         FROM users WHERE email = ?1 LIMIT 1`,
    )
    .bind(email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      avatar_url: string | null;
      created_at: string;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    emailVerifiedAt: row.email_verified_at,
    avatarUrl: row.avatar_url,
    createdAt: row.created_at,
  };
}

export type AuthTokenPurpose = "verify_email" | "password_reset";

/** Mint a single-use SHA-256-hashed token (enforces 45s per-user cooldown to deter abuse). */
export async function createAuthToken(
  db: D1Database,
  userId: string,
  purpose: AuthTokenPurpose,
  ttlMinutes: number,
  skipCooldown = false,
): Promise<{ token: string; expiresAt: string } | null> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  if (!skipCooldown) {
    const recent = await db
      .prepare(
        `SELECT created_at FROM auth_tokens
          WHERE user_id = ?1 AND purpose = ?2
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(userId, purpose)
      .first<{ created_at: string }>();
    if (recent && nowMs - Date.parse(recent.created_at) < 45_000) {
      return null;
    }
  }

  const rawToken = `mv_${purpose === "password_reset" ? "rst" : "ver"}_${randomToken(32)}`;
  const tokenHash = await sha256HexToken(rawToken);
  const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

  await db.batch([
    db
      .prepare(
        `UPDATE auth_tokens SET used_at = ?3
          WHERE user_id = ?1 AND purpose = ?2 AND used_at IS NULL`,
      )
      .bind(userId, purpose, now),
    db
      .prepare(
        `INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(newId(), userId, purpose, tokenHash, expiresAt, now),
  ]);
  return { token: rawToken, expiresAt };
}

/** Atomically consume an unexpired single-use token and return its userId. */
export async function consumeAuthToken(
  db: D1Database,
  rawToken: string,
  purpose: AuthTokenPurpose,
): Promise<string | null> {
  if (!rawToken || rawToken.length < 20 || rawToken.length > 256) return null;
  const tokenHash = await sha256HexToken(rawToken.trim());
  const now = nowIso();
  const row = await db
    .prepare(
      `SELECT id, user_id FROM auth_tokens
        WHERE token_hash = ?1 AND purpose = ?2 AND used_at IS NULL AND expires_at > ?3
        LIMIT 1`,
    )
    .bind(tokenHash, purpose, now)
    .first<{ id: string; user_id: string }>();
  if (!row) return null;

  const upd = await db
    .prepare(`UPDATE auth_tokens SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL`)
    .bind(row.id, now)
    .run();
  if (Number(upd.meta.changes ?? 0) !== 1) return null;
  return row.user_id;
}

export async function markUserEmailVerified(db: D1Database, userId: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?2), updated_at = ?2 WHERE id = ?1`)
    .bind(userId, now)
    .run();
}

export async function resetUserPassword(
  db: D1Database,
  userId: string,
  newPassword: string,
): Promise<void> {
  const now = nowIso();
  const { hash, salt } = await hashPassword(newPassword);
  await db.batch([
    db
      .prepare(`UPDATE users SET password_hash = ?2, password_salt = ?3, updated_at = ?4 WHERE id = ?1`)
      .bind(userId, hash, salt, now),
    db
      .prepare(`UPDATE user_sessions SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL`)
      .bind(userId, now),
  ]);
}

export async function changeUserPassword(
  db: D1Database,
  userId: string,
  currentPassword: string | undefined,
  newPassword: string,
): Promise<void> {
  const row = await db
    .prepare(`SELECT password_hash, password_salt, google_sub FROM users WHERE id = ?1 LIMIT 1`)
    .bind(userId)
    .first<{ password_hash: string; password_salt: string; google_sub: string | null }>();
  if (!row) throw unauthorized("Account not found.");
  if (currentPassword) {
    const ok = await verifyPassword(currentPassword, row.password_hash, row.password_salt);
    if (!ok) throw unauthorized("Current password is incorrect.");
  } else if (!row.google_sub) {
    throw unauthorized("Current password is required.");
  }
  const now = nowIso();
  const { hash, salt } = await hashPassword(newPassword);
  await db
    .prepare(`UPDATE users SET password_hash = ?2, password_salt = ?3, updated_at = ?4 WHERE id = ?1`)
    .bind(userId, hash, salt, now)
    .run();
}

/** Find, link, or create a BYOC SaaS user authenticated via verified Google OAuth 2.0 identity. */
export async function upsertGoogleSaasUser(
  db: D1Database,
  input: {
    googleSub: string;
    email: string;
    displayName: string | null;
    avatarUrl: string | null;
    allowCreate: boolean;
  },
): Promise<{ user: SaasUserRecord; workspace: SaasWorkspaceRecord }> {
  const email = input.email.trim().toLowerCase();
  const now = nowIso();

  const existing = await db
    .prepare(
      `SELECT id, email, display_name, status, email_verified_at, avatar_url, created_at
         FROM users
        WHERE google_sub = ?1 OR email = ?2
        ORDER BY CASE WHEN google_sub = ?1 THEN 0 ELSE 1 END
        LIMIT 1`,
    )
    .bind(input.googleSub, email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      avatar_url: string | null;
      created_at: string;
    }>();

  if (existing) {
    if (existing.status !== "ACTIVE") {
      throw forbidden("This account is suspended.");
    }
    await db
      .prepare(
        `UPDATE users
            SET google_sub = COALESCE(google_sub, ?2),
                email_verified_at = COALESCE(email_verified_at, ?3),
                avatar_url = COALESCE(?4, avatar_url),
                display_name = COALESCE(display_name, ?5),
                last_login_at = ?3,
                updated_at = ?3
          WHERE id = ?1`,
      )
      .bind(existing.id, input.googleSub, now, input.avatarUrl, input.displayName)
      .run();

    const ws = await ensureWorkspaceForActor(db, { email: existing.email, userId: existing.id });
    return {
      user: {
        id: existing.id,
        email: existing.email,
        displayName: existing.display_name ?? input.displayName,
        status: existing.status,
        emailVerifiedAt: existing.email_verified_at ?? now,
        avatarUrl: input.avatarUrl ?? existing.avatar_url,
        createdAt: existing.created_at,
      },
      workspace: ws,
    };
  }

  if (!input.allowCreate) {
    throw forbidden(
      "Public self-registration is disabled on this host. Sign in with an existing account or open mail.tung.codes.",
    );
  }

  const created = await registerSaasAccount(db, {
    email,
    password: `google-oauth-${randomToken(24)}`,
    displayName: input.displayName,
    workspaceName: input.displayName ? `${input.displayName}'s MailVault` : undefined,
    mode: "BYOC",
  });

  await db
    .prepare(
      `UPDATE users
          SET google_sub = ?2, email_verified_at = ?3, avatar_url = ?4, updated_at = ?3
        WHERE id = ?1`,
    )
    .bind(created.user.id, input.googleSub, now, input.avatarUrl)
    .run();

  return {
    user: {
      ...created.user,
      emailVerifiedAt: now,
      avatarUrl: input.avatarUrl,
    },
    workspace: created.workspace,
  };
}
