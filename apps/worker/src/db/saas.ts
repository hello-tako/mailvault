import type {
  SaasSessionItem,
  WorkspaceInvitationView,
  WorkspacePlan,
  WorkspaceRole,
} from "@mailvault/shared";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors";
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
  hasPassword?: boolean;
  avatarUrl?: string | null;
  createdAt: string;
}

export async function hashIpHint(rawIp: string | null | undefined): Promise<string | null> {
  const trimmed = rawIp?.trim();
  if (!trimmed) return null;
  const digest = await sha256HexToken(`mv-ip-v1:${trimmed}`);
  return digest.slice(0, 16);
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
    hasPassword?: boolean;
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
  const hasPassword = input.hasPassword === false ? 0 : 1;

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, email, display_name, password_hash, password_salt, has_password, status, created_at, updated_at, last_login_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ACTIVE', ?7, ?7, ?7)`,
        )
        .bind(userId, email, displayName, hash, salt, hasPassword, now),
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
    user: { id: userId, email, displayName, status: "ACTIVE", hasPassword: Boolean(hasPassword), createdAt: now },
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
      `SELECT id, email, display_name, password_hash, password_salt, has_password, email_verified_at, status, created_at
         FROM users WHERE email = ?1`,
    )
    .bind(email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      password_hash: string;
      password_salt: string;
      has_password: number | null;
      email_verified_at: string | null;
      status: string;
      created_at: string;
    }>();

  if (!row || row.has_password === 0) {
    // Burn identical PBKDF2 work on unknown / passwordless emails to prevent enumeration timing leaks.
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
      emailVerifiedAt: row.email_verified_at,
      hasPassword: row.has_password !== 0,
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

  const ipDigest = await hashIpHint(input.ipHint);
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
      ipDigest,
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

export async function listUserSessions(
  db: D1Database,
  userId: string,
  currentSessionId?: string | null,
): Promise<SaasSessionItem[]> {
  const { results } = await db
    .prepare(
      `SELECT id, user_agent, ip_hint, created_at, last_seen_at, expires_at
         FROM user_sessions
        WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2
        ORDER BY last_seen_at DESC LIMIT 50`,
    )
    .bind(userId, nowIso())
    .all<{
      id: string;
      user_agent: string | null;
      ip_hint: string | null;
      created_at: string;
      last_seen_at: string;
      expires_at: string;
    }>();
  return (results ?? []).map((r) => ({
    id: r.id,
    current: Boolean(currentSessionId && r.id === currentSessionId),
    userAgent: r.user_agent,
    ipHint: r.ip_hint,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt: r.expires_at,
  }));
}

export async function revokeUserSessionById(
  db: D1Database,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE user_sessions SET revoked_at = ?3
        WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL`,
    )
    .bind(sessionId, userId, nowIso())
    .run();
  return Number(res.meta.changes ?? 0) > 0;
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
  // Retry lookup once on concurrent first-time creation conflict.
  try {
    const created = await registerSaasAccount(db, {
      email,
      password: `access-federated-${newId()}-${newId()}`,
      displayName: email.split("@")[0] || "Owner",
      workspaceName: "Primary MailVault",
      mode: "SELF_HOSTED",
      hasPassword: false,
    });
    return created.workspace;
  } catch (err) {
    const retry = await db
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
    if (retry) {
      return {
        id: retry.id,
        slug: retry.slug,
        name: retry.name,
        ownerUserId: retry.owner_user_id,
        plan: retry.plan,
        mode: retry.mode,
        role: retry.role,
      };
    }
    throw err;
  }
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

export async function listWorkspaceInvitations(
  db: D1Database,
  workspaceId: string,
): Promise<WorkspaceInvitationView[]> {
  const { results } = await db
    .prepare(
      `SELECT id, email, display_name, role, expires_at, created_at
         FROM workspace_invitations
        WHERE workspace_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
        ORDER BY created_at DESC LIMIT 100`,
    )
    .bind(workspaceId, nowIso())
    .all<{
      id: string;
      email: string;
      display_name: string | null;
      role: "admin" | "member";
      expires_at: string;
      created_at: string;
    }>();
  return (results ?? []).map((r) => ({
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }));
}

/**
 * Create a 72-hour expiring invitation token instead of pre-creating accounts with caller-chosen
 * passwords or silently attaching existing users without consent.
 */
export async function createWorkspaceInvitation(
  db: D1Database,
  workspaceId: string,
  invitedByUserId: string,
  input: { email: string; displayName?: string; role: "admin" | "member" },
): Promise<{ invitation: WorkspaceInvitationView; rawToken: string }> {
  const email = input.email.trim().toLowerCase();
  const existingMember = await db
    .prepare(
      `SELECT m.user_id FROM workspace_members m
         JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1 AND u.email = ?2 LIMIT 1`,
    )
    .bind(workspaceId, email)
    .first<{ user_id: string }>();
  if (existingMember) {
    throw conflict("This email is already a member of the workspace.");
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 72 * 60 * 60_000).toISOString();
  const id = newId();
  const rawToken = `mv_inv_${randomToken(32)}`;
  const tokenHash = await sha256HexToken(rawToken);
  const displayName = input.displayName?.trim() || null;

  await db.batch([
    db
      .prepare(
        `UPDATE workspace_invitations SET revoked_at = ?3
          WHERE workspace_id = ?1 AND email = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(workspaceId, email, now),
    db
      .prepare(
        `INSERT INTO workspace_invitations
           (id, workspace_id, email, display_name, role, token_hash, invited_by, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(id, workspaceId, email, displayName, input.role, tokenHash, invitedByUserId, expiresAt, now),
  ]);

  return {
    invitation: { id, email, displayName, role: input.role, expiresAt, createdAt: now },
    rawToken,
  };
}

export async function revokeWorkspaceInvitation(
  db: D1Database,
  workspaceId: string,
  invitationId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE workspace_invitations SET revoked_at = ?3
        WHERE id = ?1 AND workspace_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    )
    .bind(invitationId, workspaceId, nowIso())
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function acceptWorkspaceInvitation(
  db: D1Database,
  rawToken: string,
  opts: { authenticatedUserId?: string; password?: string; displayName?: string },
): Promise<{ user: SaasUserRecord; workspaceId: string; role: WorkspaceRole; createdAccount: boolean }> {
  const tokenHash = await sha256HexToken(rawToken.trim());
  const now = nowIso();
  const inv = await db
    .prepare(
      `SELECT id, workspace_id, email, display_name, role
         FROM workspace_invitations
        WHERE token_hash = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
        LIMIT 1`,
    )
    .bind(tokenHash, now)
    .first<{
      id: string;
      workspace_id: string;
      email: string;
      display_name: string | null;
      role: "admin" | "member";
    }>();
  if (!inv) {
    throw badRequest("Invitation link is invalid or has expired.");
  }

  let userRow = await db
    .prepare(`SELECT id, email, display_name, status, email_verified_at, has_password, created_at FROM users WHERE email = ?1 LIMIT 1`)
    .bind(inv.email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      has_password: number | null;
      created_at: string;
    }>();

  const createdAccount = !userRow;
  if (userRow) {
    if (opts.authenticatedUserId && opts.authenticatedUserId !== userRow.id) {
      throw forbidden("This invitation belongs to a different email address.");
    }
    if (!opts.authenticatedUserId) {
      throw unauthorized("Sign in to your existing account to accept this workspace invitation.");
    }
  } else {
    if (!opts.password || opts.password.length < 8) {
      throw badRequest("A password of at least 8 characters is required to accept this invitation.");
    }
    const userId = newId();
    const { hash, salt } = await hashPassword(opts.password);
    const displayName = opts.displayName?.trim() || inv.display_name || inv.email.split("@")[0] || "Member";
    await db
      .prepare(
        `INSERT INTO users (id, email, display_name, password_hash, password_salt, has_password, status, created_at, updated_at, last_login_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, 'ACTIVE', ?6, ?6, ?6)`,
      )
      .bind(userId, inv.email, displayName, hash, salt, now)
      .run();
    userRow = {
      id: userId,
      email: inv.email,
      display_name: displayName,
      status: "ACTIVE",
      email_verified_at: null,
      has_password: 1,
      created_at: now,
    };
  }

  const consume = await db
    .prepare(
      `UPDATE workspace_invitations SET accepted_at = ?2
        WHERE id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL`,
    )
    .bind(inv.id, now)
    .run();
  if (Number(consume.meta.changes ?? 0) !== 1) {
    throw badRequest("Invitation has already been used.");
  }

  await db
    .prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(workspace_id, user_id) DO NOTHING`,
    )
    .bind(inv.workspace_id, userRow.id, inv.role, now)
    .run();

  return {
    user: {
      id: userRow.id,
      email: userRow.email,
      displayName: userRow.display_name,
      status: userRow.status,
      emailVerifiedAt: userRow.email_verified_at,
      hasPassword: userRow.has_password !== 0,
      createdAt: userRow.created_at,
    },
    workspaceId: inv.workspace_id,
    role: inv.role,
    createdAccount,
  };
}

export async function updateWorkspaceMemberRole(
  db: D1Database,
  workspaceId: string,
  targetUserId: string,
  newRole: WorkspaceRole,
  callerRole: WorkspaceRole,
): Promise<void> {
  if (newRole === "owner" && callerRole !== "owner") {
    throw forbidden("Only a workspace owner can assign the owner role.");
  }
  const current = await db
    .prepare(`SELECT role FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2 LIMIT 1`)
    .bind(workspaceId, targetUserId)
    .first<{ role: WorkspaceRole }>();
  if (!current) throw notFound("Workspace member not found.");
  if (current.role === "owner" && callerRole !== "owner") {
    throw forbidden("Only a workspace owner can modify another owner's role.");
  }
  if (current.role === "owner" && newRole !== "owner") {
    const owners = await db
      .prepare(`SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ?1 AND role = 'owner'`)
      .bind(workspaceId)
      .first<{ c: number }>();
    if (Number(owners?.c ?? 0) <= 1) {
      throw badRequest("Cannot demote the sole owner of a workspace.");
    }
  }
  await db
    .prepare(`UPDATE workspace_members SET role = ?3 WHERE workspace_id = ?1 AND user_id = ?2`)
    .bind(workspaceId, targetUserId, newRole)
    .run();
}

/**
 * Whether `email` still belongs to the workspace and is a proven address: verified by link or
 * Google, or signed in through Cloudflare Access (which is what creates a SELF_HOSTED workspace).
 */
export async function isVerifiedWorkspaceMember(
  db: D1Database,
  workspaceId: string,
  email: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
         FROM users u
         JOIN workspace_members m ON m.user_id = u.id
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE u.email = ?1 AND w.id = ?2 AND u.status = 'ACTIVE'
          AND (u.email_verified_at IS NOT NULL OR (w.mode = 'SELF_HOSTED' AND w.owner_user_id = u.id))
        LIMIT 1`,
    )
    .bind(email.toLowerCase(), workspaceId)
    .first<{ ok: number }>();
  return Boolean(row);
}

export async function removeWorkspaceMember(
  db: D1Database,
  workspaceId: string,
  targetUserId: string,
  callerRole: WorkspaceRole,
): Promise<boolean> {
  const current = await db
    .prepare(`SELECT role FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2 LIMIT 1`)
    .bind(workspaceId, targetUserId)
    .first<{ role: WorkspaceRole }>();
  if (!current) throw notFound("Workspace member not found.");
  if (current.role === "owner" && callerRole !== "owner") {
    throw forbidden("Only a workspace owner can remove an owner.");
  }
  if (current.role === "owner") {
    const owners = await db
      .prepare(`SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ?1 AND role = 'owner'`)
      .bind(workspaceId)
      .first<{ c: number }>();
    if (Number(owners?.c ?? 0) <= 1) {
      throw badRequest("Cannot remove the sole owner of a workspace.");
    }
  }
  const now = nowIso();
  await db.batch([
    db
      .prepare(`DELETE FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2`)
      .bind(workspaceId, targetUserId),
    db
      .prepare(
        `UPDATE user_sessions SET revoked_at = ?3
          WHERE workspace_id = ?1 AND user_id = ?2 AND revoked_at IS NULL`,
      )
      .bind(workspaceId, targetUserId, now),
    db
      .prepare(
        `UPDATE jmap_tokens SET revoked_at = ?3
          WHERE workspace_id = ?1 AND revoked_at IS NULL
            AND owner_email = (SELECT email FROM users WHERE id = ?2)`,
      )
      .bind(workspaceId, targetUserId, now),
  ]);
  return true;
}

export async function findSaasUserByEmail(
  db: D1Database,
  rawEmail: string,
): Promise<SaasUserRecord | null> {
  const email = rawEmail.trim().toLowerCase();
  const row = await db
    .prepare(
      `SELECT id, email, display_name, status, email_verified_at, has_password, avatar_url, created_at
         FROM users WHERE email = ?1 LIMIT 1`,
    )
    .bind(email)
    .first<{
      id: string;
      email: string;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      has_password: number | null;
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
    hasPassword: row.has_password !== 0,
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

/** Reads whose token this is without consuming it. */
export async function findAuthTokenUser(
  db: D1Database,
  rawToken: string,
  purpose: AuthTokenPurpose,
): Promise<{ userId: string; email: string } | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.email FROM auth_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ?1 AND t.purpose = ?2 AND t.used_at IS NULL AND t.expires_at > ?3
        LIMIT 1`,
    )
    .bind(await sha256HexToken(rawToken.trim()), purpose, nowIso())
    .first<{ id: string; email: string }>();
  return row ? { userId: row.id, email: row.email.toLowerCase() } : null;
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
      .prepare(`UPDATE users SET password_hash = ?2, password_salt = ?3, has_password = 1, updated_at = ?4 WHERE id = ?1`)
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
  currentSessionId?: string | null,
): Promise<void> {
  const row = await db
    .prepare(`SELECT password_hash, password_salt, has_password FROM users WHERE id = ?1 LIMIT 1`)
    .bind(userId)
    .first<{ password_hash: string; password_salt: string; has_password: number | null }>();
  if (!row) throw unauthorized("Account not found.");
  const accountHasPassword = row.has_password !== 0;
  if (currentPassword) {
    if (!accountHasPassword) throw unauthorized("Current password is incorrect.");
    const ok = await verifyPassword(currentPassword, row.password_hash, row.password_salt);
    if (!ok) throw unauthorized("Current password is incorrect.");
  } else if (accountHasPassword) {
    throw unauthorized("Current password is required.");
  }
  const now = nowIso();
  const { hash, salt } = await hashPassword(newPassword);
  await db.batch([
    db
      .prepare(`UPDATE users SET password_hash = ?2, password_salt = ?3, has_password = 1, updated_at = ?4 WHERE id = ?1`)
      .bind(userId, hash, salt, now),
    db
      .prepare(
        `UPDATE user_sessions SET revoked_at = ?2
          WHERE user_id = ?1 AND revoked_at IS NULL AND (?3 IS NULL OR id <> ?3)`,
      )
      .bind(userId, now, currentSessionId ?? null),
  ]);
}

/** Find, link, or create a BYOC SaaS user authenticated via verified Google OAuth 2.0 identity. */
export async function upsertGoogleSaasUser(
  db: D1Database,
  input: {
    googleSub: string;
    email: string;
    emailVerified?: boolean;
    displayName: string | null;
    avatarUrl: string | null;
    allowCreate: boolean;
  },
): Promise<{ user: SaasUserRecord; workspace: SaasWorkspaceRecord }> {
  if (input.emailVerified === false) {
    throw forbidden("Google account email must be verified.");
  }
  const email = input.email.trim().toLowerCase();
  const now = nowIso();

  const existing = await db
    .prepare(
      `SELECT id, email, google_sub, display_name, status, email_verified_at, has_password, avatar_url, created_at
         FROM users
        WHERE google_sub = ?1 OR email = ?2
        ORDER BY CASE WHEN google_sub = ?1 THEN 0 ELSE 1 END
        LIMIT 1`,
    )
    .bind(input.googleSub, email)
    .first<{
      id: string;
      email: string;
      google_sub: string | null;
      display_name: string | null;
      status: string;
      email_verified_at: string | null;
      has_password: number | null;
      avatar_url: string | null;
      created_at: string;
    }>();

  if (existing) {
    if (existing.status !== "ACTIVE") {
      throw forbidden("This account is suspended.");
    }
    if (existing.google_sub && existing.google_sub !== input.googleSub) {
      throw forbidden("This email is already linked to a different Google account.");
    }

    const wasUnverifiedUnlinked = !existing.google_sub && !existing.email_verified_at;
    if (wasUnverifiedUnlinked) {
      // Defeat pre-account hijacking: wipe any unverified registrant password and revoke all prior sessions atomically.
      const randomHash = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const randomSalt = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      await db.batch([
        db
          .prepare(
            `UPDATE users
                SET google_sub = ?2,
                    email_verified_at = ?3,
                    password_hash = ?6,
                    password_salt = ?7,
                    has_password = 0,
                    avatar_url = COALESCE(?4, avatar_url),
                    display_name = COALESCE(?5, display_name),
                    last_login_at = ?3,
                    updated_at = ?3
              WHERE id = ?1`,
          )
          .bind(
            existing.id,
            input.googleSub,
            now,
            input.avatarUrl ?? null,
            input.displayName ?? null,
            randomHash,
            randomSalt,
          ),
        db
          .prepare(`UPDATE user_sessions SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL`)
          .bind(existing.id, now),
        db
          .prepare(`UPDATE auth_tokens SET used_at = ?2 WHERE user_id = ?1 AND used_at IS NULL`)
          .bind(existing.id, now),
      ]);
    } else {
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
        .bind(existing.id, input.googleSub, now, input.avatarUrl ?? null, input.displayName ?? null)
        .run();
    }

    const ws = await ensureWorkspaceForActor(db, { email: existing.email, userId: existing.id });
    return {
      user: {
        id: existing.id,
        email: existing.email,
        displayName: wasUnverifiedUnlinked
          ? (input.displayName ?? existing.display_name)
          : (existing.display_name ?? input.displayName),
        status: existing.status,
        emailVerifiedAt: existing.email_verified_at ?? now,
        hasPassword: wasUnverifiedUnlinked ? false : existing.has_password !== 0,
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
    hasPassword: false,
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

export interface UserWorkspaceRowSummary {
  id: string;
  slug: string;
  name: string;
  plan: WorkspacePlan;
  role: WorkspaceRole;
  mode: "BYOC" | "SELF_HOSTED";
  domainsCount: number;
  active: boolean;
}

/**
 * List every workspace a user belongs to, ordered with the active workspace first,
 * then by role priority (`owner` -> `admin` -> `member`), then oldest membership first.
 */
export async function listUserWorkspaces(
  db: D1Database,
  userId: string,
  activeWorkspaceId?: string | null,
): Promise<UserWorkspaceRowSummary[]> {
  const [{ results }, selfHostedDomainsRow] = await Promise.all([
    db
      .prepare(
        `SELECT w.id, w.slug, w.name, w.plan, w.mode, m.role,
                (SELECT COUNT(*) FROM byoc_domains bd WHERE bd.workspace_id = w.id) AS byoc_domains_count,
                CASE WHEN bc.primary_domain IS NOT NULL AND bc.primary_domain <> '' THEN 1 ELSE 0 END AS has_primary_domain
           FROM workspace_members m
           JOIN workspaces w ON w.id = m.workspace_id
           LEFT JOIN byoc_connections bc ON bc.workspace_id = w.id
          WHERE m.user_id = ?1
          ORDER BY
            CASE WHEN w.id = ?2 THEN 0 ELSE 1 END,
            CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
            m.created_at ASC`,
      )
      .bind(userId, activeWorkspaceId ?? "")
      .all<{
        id: string;
        slug: string;
        name: string;
        plan: WorkspacePlan;
        mode: "BYOC" | "SELF_HOSTED";
        role: WorkspaceRole;
        byoc_domains_count: number | null;
        has_primary_domain: number | null;
      }>(),
    db
      .prepare(`SELECT COUNT(*) AS c FROM domains`)
      .first<{ c: number }>()
      .catch(() => ({ c: 0 })),
  ]);

  const ownerDomainsCount = Number(selfHostedDomainsRow?.c ?? 0);
  return (results ?? []).map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    plan: r.plan,
    role: r.role,
    mode: r.mode,
    domainsCount:
      r.mode === "SELF_HOSTED"
        ? ownerDomainsCount
        : Math.max(Number(r.byoc_domains_count ?? 0), Number(r.has_primary_domain ?? 0)),
    active: Boolean(activeWorkspaceId && r.id === activeWorkspaceId),
  }));
}

/**
 * Switch the active workspace on the caller's live SaaS session after verifying membership.
 */
export async function switchUserSessionWorkspace(
  db: D1Database,
  input: {
    userId: string;
    sessionId: string | null | undefined;
    targetWorkspaceId: string;
  },
): Promise<SaasWorkspaceRecord> {
  const membership = await db
    .prepare(
      `SELECT w.id, w.slug, w.name, w.owner_user_id, w.plan, w.mode, m.role
         FROM workspace_members m
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = ?1 AND m.workspace_id = ?2
        LIMIT 1`,
    )
    .bind(input.userId, input.targetWorkspaceId)
    .first<{
      id: string;
      slug: string;
      name: string;
      owner_user_id: string;
      plan: WorkspacePlan;
      mode: "BYOC" | "SELF_HOSTED";
      role: WorkspaceRole;
    }>();

  if (!membership) {
    throw forbidden("You are not a member of the requested workspace.");
  }

  if (!input.sessionId) {
    throw badRequest("Workspace switching requires an active MailVault session.");
  }

  const res = await db
    .prepare(
      `UPDATE user_sessions
          SET workspace_id = ?1, last_seen_at = ?2
        WHERE id = ?3 AND user_id = ?4 AND revoked_at IS NULL`,
    )
    .bind(membership.id, nowIso(), input.sessionId, input.userId)
    .run();

  if (Number(res.meta.changes ?? 0) === 0) {
    throw unauthorized("Session is no longer active.");
  }

  return {
    id: membership.id,
    slug: membership.slug,
    name: membership.name,
    ownerUserId: membership.owner_user_id,
    plan: membership.plan,
    mode: membership.mode,
    role: membership.role,
  };
}
