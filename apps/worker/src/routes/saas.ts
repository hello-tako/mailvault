import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import {
  ByocBulkMessagesInputSchema,
  ByocConnectInputSchema,
  ByocCreateAliasInputSchema,
  ByocCreateZoneInputSchema,
  ByocExpressSetupInputSchema,
  ByocMarkAllReadInputSchema,
  ByocPatchAliasInputSchema,
  ByocPatchDomainInputSchema,
  ByocPatchMessageInputSchema,
  ByocPreflightInputSchema,
  ByocProbeInputSchema,
  ByocProvisionInputSchema,
  ByocRoutingAddressInputSchema,
  ByocSelectAccountInputSchema,
  ByocSendEmailInputSchema,
  ByocStepInputSchema,
  CfHexIdSchema,
  EmailLangSchema,
  SaasChangePasswordInputSchema,
  SaasForgotPasswordInputSchema,
  SaasLoginInputSchema,
  SaasRegisterInputSchema,
  SaasResetPasswordInputSchema,
  SaasVerifyEmailInputSchema,
  WorkspaceAcceptInviteSchema,
  WorkspaceInviteMemberSchema,
  WorkspaceUpdateMemberRoleSchema,
  type SaasSessionView,
  type WorkspaceInvitationPreview,
  type WorkspaceListItem,
  type WorkspaceRole,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  SAAS_SESSION_COOKIE,
  extractSaasSessionToken,
  isDataPlaneOwner,
  verifyAccessIdentity,
  type Actor,
} from "../auth";
import {
  acceptWorkspaceInvitation,
  authenticateSaasUser,
  changeUserPassword,
  consumeAuthToken,
  findAuthTokenUser,
  countSaasUsers,
  createAuthToken,
  createSaasSession,
  createWorkspaceInvitation,
  ensureWorkspaceForActor,
  findSaasUserByEmail,
  listUserSessions,
  listUserWorkspaces,
  listWorkspaceInvitations,
  listWorkspaceMembers,
  markUserEmailVerified,
  registerSaasAccount,
  removeWorkspaceMember,
  resetUserPassword,
  revokeSaasSession,
  revokeUserSessionById,
  revokeWorkspaceInvitation,
  switchUserSessionWorkspace,
  updateWorkspaceMemberRole,
} from "../db/saas";
import { allowedEmails, cloudflareOAuthConfigured, googleOAuthConfigured, isPublicSaasRequest } from "../env";
import { AppError, badRequest, forbidden, notFound, rateLimited } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, clientIpFromHeaders, rateLimitHeaders } from "../lib/rate-limit";
import { randomToken } from "../lib/util";
import {
  resolveEmailLang,
  sendPasswordResetEmail,
  sendVerificationEmail,
  sendWorkspaceInviteEmail,
} from "../saas/auth-mail";
import { sha256HexToken } from "../saas/crypto";
import {
  assertDailyQuota,
  assertFeatureEntitlement,
  assertWorkspaceLimit,
  cacheWorkspaceByocAliasCount,
  countWorkspaceByocDomains,
  countWorkspaceSeatsAndInvites,
  getEffectiveWorkspaceEntitlements,
  incrementDailyUsage,
  planLimitError,
  requiredPlanFor,
} from "../saas/entitlements";
import {
  auditByocDomainDeliverability,
  buildCloudflareTokenGuide,
  checkByocProbe,
  checkCustomerZoneActivation,
  connectCustomerCloudflare,
  createCustomerZone,
  createVerifiedRoutingAddress,
  deleteByocDomain,
  disconnectByoc,
  expressSetupCustomerByoc,
  getByocConnectionSummary,
  getByocDeployment,
  healByocDomain,
  listByocDeployments,
  listByocDomains,
  listByocProvisioningEvents,
  patchByocDomain,
  preflightCustomerZone,
  provisionCustomerByocStack,
  runByocDeploymentStep,
  selectCustomerCloudflareAccount,
  sendByocProbe,
} from "../saas/byoc";
import {
  clearCloudflareOAuthStateCookie,
  completeCloudflareOAuth,
  startCloudflareOAuth,
} from "../saas/cf-oauth";
import {
  addByocNote,
  analyzeByocMessage,
  bulkByocMessages,
  createByocAlias,
  deleteByocAlias,
  deleteByocMessage,
  deleteByocNote,
  emptyByocTrash,
  getByocAssignment,
  getByocCounters,
  getByocMessage,
  listByocAliases,
  listByocCorrespondents,
  listByocMessages,
  listByocNotes,
  markAllByocRead,
  patchByocAlias,
  patchByocMessage,
  proxyByocAttachment,
  proxyByocRawMessage,
  putByocAssignment,
  sendByocEmail,
  sendByocMailboxTestEmail,
  smartReplyByocMessage,
  summarizeByocMessage,
  type ByocMailboxFolder,
} from "../saas/byoc-mailbox";
import {
  clearGoogleOAuthStateCookie,
  completeGoogleOAuth,
  resolveAllowedAppOrigin,
  startGoogleOAuth,
} from "../saas/google-oauth";
import { actorOf, readJson } from "./_helpers";

function buildSessionCookie(requestUrl: string, token: string, maxAgeSeconds: number): string {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${SAAS_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function registrationAllowedForRequest(
  env: AppEnv["Bindings"],
  requestUrl: string,
  userCount: number,
): boolean {
  if (isPublicSaasRequest(env, requestUrl)) return true;
  const accessProtected = Boolean(env.CF_ACCESS_AUD?.trim() && env.CF_ACCESS_TEAM_DOMAIN?.trim());
  return !accessProtected && userCount === 0;
}

async function dispatchVerification(
  c: Context<AppEnv>,
  user: { id: string; email: string; displayName: string | null },
  lang?: string,
): Promise<boolean> {
  const verifyTok = await createAuthToken(c.env.DB, user.id, "verify_email", 24 * 60, true);
  if (!verifyTok || !c.env.EMAIL) return false;
  const origin = resolveAllowedAppOrigin(c.env, c.req.url);
  return sendVerificationEmail(c.env, {
    to: user.email,
    displayName: user.displayName,
    verifyUrl: `${origin}/#/verify-email?token=${encodeURIComponent(verifyTok.token)}`,
    lang: resolveEmailLang({ lang, acceptLanguage: c.req.header("accept-language") }),
  });
}

const AUTH_JSON_CAP = 64 * 1024;
const TestEmailBodySchema = z.object({
  to: z.string().trim().email().max(320).optional(),
});
const ZoneCheckBodySchema = z.object({
  apiToken: z.string().trim().min(20).max(512).optional(),
});
const SlugIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,128}$/, "Invalid identifier");
const ProbeIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, "Invalid probe identifier");
const MAILBOX_SEND_JSON_CAP = 2 * 1024 * 1024;
const MailboxItemIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,128}$/, "Invalid identifier")
  .refine((v) => v !== "." && v !== "..", "Invalid identifier");
const MailboxAliasAddressSchema = z.string().trim().toLowerCase().email().max(320);
const SmartReplyBodySchema = z.object({
  lang: z.enum(["vi", "en", "ja"]).optional(),
  instruction: z.string().trim().max(500).optional(),
});
const PutAssignmentBodySchema = z.object({
  assigneeEmail: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .transform((v) => (v === "" ? null : v.toLowerCase()))
        .refine((v) => v === null || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v), "Invalid email address"),
    ])
    .optional(),
  status: z.enum(["OPEN", "PENDING", "RESOLVED"]).optional(),
});
const CreateNoteBodySchema = z.object({
  body: z.string().trim().min(1).max(4000),
});
const ResendInviteBodySchema = z.object({
  lang: EmailLangSchema.optional(),
});
const ByocHealBodySchema = z.object({
  allowTakeover: z.boolean().optional(),
});

/**
 * Public unauthenticated preview of a workspace invitation token.
 * Safe to invoke directly from the Worker entry point before session auth so
 * invitees can inspect the workspace name, invited email, and role before signing in.
 */
export async function handleInvitationPreviewRequest(
  request: Request,
  env: AppEnv["Bindings"],
): Promise<Response> {
  const rl = await checkRateLimit(env.DB, {
    key: `ws:invprev:ip:${clientIpFromHeaders(request.headers)}`,
    limit: 30,
    windowSeconds: 60,
    failClosed: true,
  });
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    ...rateLimitHeaders(rl),
  });
  if (!rl.allowed) {
    headers.set("Retry-After", String(rl.retryAfterSeconds));
    return new Response(
      JSON.stringify({
        error: { code: "RATE_LIMITED", message: "Too many requests. Please try again shortly." },
      }),
      { status: 429, headers },
    );
  }

  const invalid: WorkspaceInvitationPreview = {
    valid: false,
    expired: false,
    workspaceName: null,
    invitedEmail: null,
    role: null,
    existingAccount: false,
  };

  const url = new URL(request.url);
  const rawToken = url.searchParams.get("token")?.trim() ?? "";
  if (rawToken.length < 10 || rawToken.length > 256) {
    return new Response(JSON.stringify(invalid), { status: 200, headers });
  }

  const tokenHash = await sha256HexToken(rawToken);
  const row = await env.DB.prepare(
    `SELECT i.email, i.role, i.expires_at, i.accepted_at, i.revoked_at, w.name AS workspace_name
       FROM workspace_invitations i
       JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.token_hash = ?1
      LIMIT 1`,
  )
    .bind(tokenHash)
    .first<{
      email: string;
      role: WorkspaceRole;
      expires_at: string;
      accepted_at: string | null;
      revoked_at: string | null;
      workspace_name: string;
    }>();

  if (!row || row.accepted_at || row.revoked_at) {
    return new Response(JSON.stringify(invalid), { status: 200, headers });
  }

  const expiresMs = Date.parse(row.expires_at);
  const expired = !Number.isFinite(expiresMs) || expiresMs <= Date.now();
  const existingUser = await findSaasUserByEmail(env.DB, row.email).catch(() => null);

  const payload: WorkspaceInvitationPreview = {
    valid: !expired,
    expired,
    workspaceName: row.workspace_name,
    invitedEmail: row.email,
    role: row.role === "admin" || row.role === "member" ? row.role : "member",
    existingAccount: Boolean(existingUser),
  };
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

async function readOptionalJson<T extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: T,
  maxBytes = AUTH_JSON_CAP,
): Promise<z.output<T>> {
  const declaredLen = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size");
  }
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size");
  }
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw badRequest("Request body must be valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw badRequest("Validation failed", z.flattenError(parsed.error).fieldErrors);
  }
  return parsed.data as z.output<T>;
}

async function enforceAuthRateLimit(
  c: Context<AppEnv>,
  key: string,
  limit: number,
  windowSeconds = 60,
): Promise<void> {
  const rl = await checkRateLimit(c.env.DB, { key, limit, windowSeconds, failClosed: true });
  for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
  if (!rl.allowed) {
    throw rateLimited("Too many requests. Please try again shortly.", rl.retryAfterSeconds);
  }
}

async function requireAdminWorkspace(c: Context<AppEnv>) {
  const actor = actorOf(c);
  const ws = await ensureWorkspaceForActor(c.env.DB, actor);
  if (ws.role !== "owner" && ws.role !== "admin") {
    throw forbidden("Only workspace owners or admins can perform this action.");
  }
  return { actor, ws };
}

async function listEnrichedWorkspaces(
  c: Context<AppEnv>,
  actor: Actor,
  userId: string | null,
  activeWorkspaceId: string,
): Promise<WorkspaceListItem[]> {
  if (!userId) return [];
  const raw = await listUserWorkspaces(c.env.DB, userId, activeWorkspaceId);
  return Promise.all(
    raw.map(async (item) => {
      const eff = await getEffectiveWorkspaceEntitlements(c.env, item.id, actor).catch(() => null);
      return {
        ...item,
        plan: eff?.storedPlan ?? item.plan,
        effectivePlan: eff?.effectivePlan ?? item.plan,
      };
    }),
  );
}

async function buildSaasSessionView(
  c: Context<AppEnv>,
  actor: Actor | null,
): Promise<SaasSessionView> {
  const publicHost = isPublicSaasRequest(c.env, c.req.url);
  const openSignup = publicHost
    ? true
    : registrationAllowedForRequest(c.env, c.req.url, await countSaasUsers(c.env.DB).catch(() => 0));
  const googleEnabled = googleOAuthConfigured(c.env);
  const cfOAuthEnabled = cloudflareOAuthConfigured(c.env);
  const emailSendingAvailable = Boolean(c.env.EMAIL);

  if (!actor) {
    return {
      authenticated: false,
      authMode: "unauthenticated",
      saasRegistrationOpen: openSignup,
      controlPlaneOnly: false,
      isOperator: false,
      googleOAuthEnabled: googleEnabled,
      cloudflareOAuthEnabled: cfOAuthEnabled,
      emailSendingAvailable,
      user: null,
      workspace: null,
      workspaces: [],
      byoc: null,
    };
  }

  const ws = await ensureWorkspaceForActor(c.env.DB, actor);
  const isOwner = isDataPlaneOwner(c.env, actor);
  const [byoc, profile, eff] = await Promise.all([
    getByocConnectionSummary(c.env.DB, ws.id),
    findSaasUserByEmail(c.env.DB, actor.email).catch(() => null),
    getEffectiveWorkspaceEntitlements(c.env, ws.id, actor).catch(() => null),
  ]);
  const resolvedUserId = profile?.id ?? actor.userId ?? null;
  const workspaces = await listEnrichedWorkspaces(c, actor, resolvedUserId, ws.id);

  return {
    authenticated: true,
    authMode: actor.authMode ?? "cloudflare-access",
    saasRegistrationOpen: openSignup,
    controlPlaneOnly: !isOwner,
    isOperator: isOwner,
    googleOAuthEnabled: googleEnabled,
    cloudflareOAuthEnabled: cfOAuthEnabled,
    emailSendingAvailable,
    user: {
      id: profile?.id ?? actor.userId ?? actor.sub,
      email: actor.email,
      displayName: profile?.displayName ?? (actor.email.split("@")[0] || null),
      emailVerified:
        actor.authMode === "cloudflare-access" || actor.authMode === "dev-bypass"
          ? true
          : Boolean(profile?.emailVerifiedAt),
      hasPassword: profile?.hasPassword ?? true,
      avatarUrl: profile?.avatarUrl ?? null,
    },
    workspace: {
      id: ws.id,
      slug: ws.slug,
      name: ws.name,
      plan: eff?.storedPlan ?? ws.plan,
      effectivePlan: eff?.effectivePlan ?? ws.plan,
      role: ws.role,
      mode: ws.mode,
    },
    workspaces:
      workspaces.length > 0
        ? workspaces
        : [
            {
              id: ws.id,
              slug: ws.slug,
              name: ws.name,
              plan: eff?.storedPlan ?? ws.plan,
              effectivePlan: eff?.effectivePlan ?? ws.plan,
              role: ws.role,
              mode: ws.mode,
              domainsCount: 0,
              active: true,
            },
          ],
    byoc,
  };
}

export const saasRoute = new Hono<AppEnv>()
  /** Public session introspection: tells the SPA whether Access, SaaS session, Google OAuth, or Sign-Up applies. */
  .get("/api/saas/session", async (c) => {
    const actor = await verifyAccessIdentity(c.env, c.req.raw);
    return c.json(await buildSaasSessionView(c, actor));
  })

  .get("/api/saas/workspaces", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const profile = actor.userId ? null : await findSaasUserByEmail(c.env.DB, actor.email).catch(() => null);
    const userId = actor.userId ?? profile?.id ?? null;
    const items = await listEnrichedWorkspaces(c, actor, userId, ws.id);
    return c.json({ items, activeWorkspaceId: ws.id });
  })

  .post("/api/saas/workspaces/:id/switch", async (c) => {
    const actor = actorOf(c);
    const parsedId = SlugIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid workspace ID.");
    const profile = actor.userId ? null : await findSaasUserByEmail(c.env.DB, actor.email).catch(() => null);
    const userId = actor.userId ?? profile?.id;
    if (!userId) {
      throw forbidden("Workspace switching requires a MailVault user account.");
    }
    const switched = await switchUserSessionWorkspace(c.env.DB, {
      userId,
      sessionId: actor.sessionId,
      targetWorkspaceId: parsedId.data,
    });
    const nextActor: Actor = {
      ...actor,
      userId,
      workspaceId: switched.id,
      role: switched.role,
    };
    return c.json(await buildSaasSessionView(c, nextActor));
  })

  .post("/api/saas/auth/register", async (c) => {
    await enforceAuthRateLimit(c, `auth:reg:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 10);
    const userCount = isPublicSaasRequest(c.env, c.req.url) ? 1 : await countSaasUsers(c.env.DB);
    const allowed = registrationAllowedForRequest(c.env, c.req.url, userCount);
    if (!allowed) {
      throw forbidden(
        "Public self-registration is disabled on this host. Enable SAAS_PUBLIC_SIGNUP=true or register on mail.tung.codes.",
      );
    }
    const body = await readJson(c, SaasRegisterInputSchema, AUTH_JSON_CAP);
    const { user, workspace } = await registerSaasAccount(c.env.DB, {
      email: body.email,
      password: body.password,
      displayName: body.displayName,
      workspaceName: body.workspaceName,
      mode: "BYOC",
    });
    const session = await createSaasSession(c.env.DB, {
      userId: user.id,
      workspaceId: workspace.id,
      userAgent: c.req.header("user-agent"),
      ipHint: c.req.header("cf-connecting-ip"),
    });

    const verificationEmailSent = await dispatchVerification(c, user, body.lang);

    c.header("Set-Cookie", buildSessionCookie(c.req.url, session.token, 14 * 86_400));
    log.info("saas_user_registered", {
      userId: user.id,
      workspaceId: workspace.id,
      verificationEmailSent,
    });
    return c.json(
      {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          emailVerified: false,
        },
        workspace,
        expiresAt: session.expiresAt,
        verificationEmailSent,
      },
      201,
    );
  })

  .post("/api/saas/auth/login", async (c) => {
    await enforceAuthRateLimit(c, `auth:login:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 15);
    const body = await readJson(c, SaasLoginInputSchema, AUTH_JSON_CAP);
    await enforceAuthRateLimit(c, `auth:login:em:${body.email.trim().toLowerCase()}`, 10);
    const { user, workspace } = await authenticateSaasUser(c.env.DB, body);
    const session = await createSaasSession(c.env.DB, {
      userId: user.id,
      workspaceId: workspace.id,
      userAgent: c.req.header("user-agent"),
      ipHint: c.req.header("cf-connecting-ip"),
    });
    c.header("Set-Cookie", buildSessionCookie(c.req.url, session.token, 14 * 86_400));
    log.info("saas_user_logged_in", { userId: user.id, workspaceId: workspace.id });
    return c.json({
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        emailVerified: Boolean(user.emailVerifiedAt),
      },
      workspace,
      expiresAt: session.expiresAt,
    });
  })

  .post("/api/saas/auth/logout", async (c) => {
    const token = extractSaasSessionToken(c.req.raw);
    if (token) await revokeSaasSession(c.env.DB, token);
    c.header("Set-Cookie", buildSessionCookie(c.req.url, "", 0));
    return c.json({ ok: true });
  })

  /** Public: verify a 24h email verification token dispatched via Cloudflare Email Sending. */
  .post("/api/saas/auth/verify-email", async (c) => {
    await enforceAuthRateLimit(c, `auth:verify:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 15);
    const body = await readJson(c, SaasVerifyEmailInputSchema, AUTH_JSON_CAP);
    const pending = await findAuthTokenUser(c.env.DB, body.token, "verify_email");
    if (pending && allowedEmails(c.env).includes(pending.email)) {
      const signedIn = await verifyAccessIdentity(c.env, c.req.raw);
      if (signedIn?.userId !== pending.userId) {
        throw forbidden("Sign in to this account first, then open the verification link again.");
      }
    }
    const userId = await consumeAuthToken(c.env.DB, body.token, "verify_email");
    if (!userId) {
      throw badRequest("Verification link is invalid or has expired.");
    }
    await markUserEmailVerified(c.env.DB, userId);
    log.info("saas_email_verified", { userId });
    return c.json({ verified: true });
  })

  /** Authenticated: resend verification email (45s cooldown enforced in DB). */
  .post("/api/saas/auth/resend-verification", async (c) => {
    const actor = actorOf(c);
    await enforceAuthRateLimit(c, `auth:resend:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 6, 300);
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) throw badRequest("Account not found.");
    if (user.emailVerifiedAt) return c.json({ sent: false, alreadyVerified: true });
    const tok = await createAuthToken(c.env.DB, user.id, "verify_email", 24 * 60, false);
    if (!tok) {
      return c.json({ sent: false, cooldown: true }, 200);
    }
    const origin = resolveAllowedAppOrigin(c.env, c.req.url);
    const verifyUrl = `${origin}/#/verify-email?token=${encodeURIComponent(tok.token)}`;
    const lang = resolveEmailLang({
      lang: c.req.query("lang"),
      acceptLanguage: c.req.header("accept-language"),
    });
    const sent = await sendVerificationEmail(c.env, {
      to: user.email,
      displayName: user.displayName,
      verifyUrl,
      lang,
    });
    return c.json({ sent });
  })

  /** Public: request a 30-minute single-use password reset link via Cloudflare Email Sending (anti-enumeration). */
  .post("/api/saas/auth/forgot-password", async (c) => {
    await enforceAuthRateLimit(c, `auth:forgot:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 6);
    const body = await readJson(c, SaasForgotPasswordInputSchema, AUTH_JSON_CAP);
    const user = await findSaasUserByEmail(c.env.DB, body.email);
    if (user && user.status === "ACTIVE") {
      const tok = await createAuthToken(c.env.DB, user.id, "password_reset", 30, false);
      if (tok) {
        const origin = resolveAllowedAppOrigin(c.env, c.req.url);
        const resetUrl = `${origin}/#/reset-password?token=${encodeURIComponent(tok.token)}`;
        const lang = resolveEmailLang({
          lang: body.lang,
          acceptLanguage: c.req.header("accept-language"),
        });
        await sendPasswordResetEmail(c.env, {
          to: user.email,
          displayName: user.displayName,
          resetUrl,
          lang,
        });
        log.info("saas_password_reset_requested", { userId: user.id });
      }
    }
    // Always return identical 200 payload so callers cannot enumerate registered accounts.
    return c.json({ ok: true });
  })

  /** Public: consume a password reset token, update PBKDF2 password hash, and revoke all prior sessions. */
  .post("/api/saas/auth/reset-password", async (c) => {
    await enforceAuthRateLimit(c, `auth:reset:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 10);
    const body = await readJson(c, SaasResetPasswordInputSchema, AUTH_JSON_CAP);
    const userId = await consumeAuthToken(c.env.DB, body.token, "password_reset");
    if (!userId) {
      throw badRequest("Password reset link is invalid or has expired.");
    }
    await resetUserPassword(c.env.DB, userId, body.newPassword);
    log.info("saas_password_reset_completed", { userId });
    return c.json({ ok: true });
  })

  /** Authenticated: change password for an active account (or set a password on a Google-only account). */
  .post("/api/saas/auth/change-password", async (c) => {
    const actor = actorOf(c);
    await enforceAuthRateLimit(c, `auth:chpw:${actor.userId ?? actor.email}`, 6, 300);
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) throw badRequest("Account not found.");
    const body = await readJson(c, SaasChangePasswordInputSchema, AUTH_JSON_CAP);
    await changeUserPassword(
      c.env.DB,
      user.id,
      body.currentPassword,
      body.newPassword,
      actor.sessionId ?? null,
    );
    log.info("saas_password_changed", { userId: user.id });
    return c.json({ ok: true });
  })

  /** Authenticated: list active native SaaS sessions for the current user. */
  .get("/api/saas/sessions", async (c) => {
    const actor = actorOf(c);
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) return c.json({ items: [] });
    return c.json({ items: await listUserSessions(c.env.DB, user.id, actor.sessionId ?? null) });
  })

  /** Authenticated: revoke a specific native SaaS session owned by the current user. */
  .delete("/api/saas/sessions/:id", async (c) => {
    const actor = actorOf(c);
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) throw notFound("Session not found.");
    const revoked = await revokeUserSessionById(c.env.DB, user.id, c.req.param("id"));
    if (!revoked) throw notFound("Session not found.");
    return c.json({ revoked: true });
  })

  /** Public: start Google OAuth 2.0 PKCE flow ("Continue with Google"). */
  .get("/api/saas/auth/google/start", async (c) => {
    await enforceAuthRateLimit(c, `auth:gstart:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 20, 60);
    const { authorizeUrl, stateCookie } = await startGoogleOAuth(c.env, c.req.url, {
      returnTo: c.req.query("next"),
      planIntent: c.req.query("plan"),
    });
    const headers = new Headers({ Location: authorizeUrl, "Cache-Control": "no-store" });
    headers.append("Set-Cookie", stateCookie);
    return new Response(null, { status: 302, headers });
  })

  /** Public: Google OAuth 2.0 callback — validates PKCE & CSRF state, links/creates user, sets session cookie. */
  .get("/api/saas/auth/google/callback", async (c) => {
    await enforceAuthRateLimit(c, `auth:gcb:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 20, 60);
    const origin = resolveAllowedAppOrigin(c.env, c.req.url);
    try {
      const userCount = await countSaasUsers(c.env.DB).catch(() => 0);
      const allowNewRegistration = registrationAllowedForRequest(c.env, c.req.url, userCount);
      const outcome = await completeGoogleOAuth(c.env, c.req.raw, { allowNewRegistration });
      const headers = new Headers({ Location: outcome.redirectUrl, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", outcome.clearStateCookie);
      headers.append("Set-Cookie", buildSessionCookie(c.req.url, outcome.sessionToken, 14 * 86_400));
      return new Response(null, { status: 302, headers });
    } catch (err) {
      const errorCode = err instanceof AppError ? String(err.code) : "OAUTH_FAILED";
      log.warn("google_oauth_callback_failed", { errorCode });
      const failUrl = `${origin}/#/login?authError=${encodeURIComponent(errorCode)}`;
      const headers = new Headers({ Location: failUrl, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", clearGoogleOAuthStateCookie(c.req.url));
      return new Response(null, { status: 302, headers });
    }
  })

  .get("/api/saas/workspace/members", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const [items, invitations, eff, seatCounts] = await Promise.all([
      listWorkspaceMembers(c.env.DB, ws.id),
      ws.role === "owner" || ws.role === "admin"
        ? listWorkspaceInvitations(c.env.DB, ws.id)
        : Promise.resolve([]),
      getEffectiveWorkspaceEntitlements(c.env, ws.id, actor),
      countWorkspaceSeatsAndInvites(c.env.DB, ws.id),
    ]);
    return c.json({
      workspace: ws,
      items,
      invitations,
      seats: {
        members: seatCounts.members,
        pendingInvites: seatCounts.pendingInvites,
        used: seatCounts.total,
        limit: eff.entitlements.seatsLimit,
      },
    });
  })

  .post("/api/saas/workspace/members", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `ws:invite:${ws.id}`, 15, 300);
    const body = await readJson(c, WorkspaceInviteMemberSchema, AUTH_JSON_CAP);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    const counts = await countWorkspaceSeatsAndInvites(c.env.DB, ws.id);
    if (!eff.isSelfHostedExempt && counts.total >= eff.entitlements.seatsLimit) {
      throw planLimitError(
        `Seat limit reached (${counts.total}/${eff.entitlements.seatsLimit}) for your ${eff.effectivePlan} plan.`,
        {
          feature: "seatsLimit",
          currentPlan: eff.effectivePlan,
          requiredPlan: requiredPlanFor((e) => e.seatsLimit > counts.total),
          limit: eff.entitlements.seatsLimit,
          current: counts.total,
        },
      );
    }
    const inviter = await findSaasUserByEmail(c.env.DB, actor.email);
    const inviterId = inviter?.id ?? ws.ownerUserId;
    const { invitation, rawToken } = await createWorkspaceInvitation(c.env.DB, ws.id, inviterId, body);
    const origin = resolveAllowedAppOrigin(c.env, c.req.url);
    const inviteUrl = `${origin}/#/accept-invite?token=${encodeURIComponent(rawToken)}`;
    const lang = resolveEmailLang({
      lang: body.lang,
      acceptLanguage: c.req.header("accept-language"),
    });
    const emailSent = await sendWorkspaceInviteEmail(c.env, {
      to: invitation.email,
      workspaceName: ws.name,
      inviterEmail: actor.email,
      role: invitation.role,
      inviteUrl,
      lang,
    });
    log.info("saas_member_invited", {
      workspaceId: ws.id,
      invitationId: invitation.id,
      role: invitation.role,
      emailSent,
    });
    return c.json(
      {
        ...invitation,
        emailSent,
        inviteUrl,
      },
      201,
    );
  })

  .get("/api/saas/workspace/invitations/preview", (c) =>
    handleInvitationPreviewRequest(c.req.raw, c.env),
  )

  .post("/api/saas/workspace/invitations/:id/resend", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `ws:invresend:${ws.id}`, 15, 300);
    const parsedId = SlugIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid invitation ID.");
    const body = await readOptionalJson(c, ResendInviteBodySchema, AUTH_JSON_CAP);

    const existing = await c.env.DB.prepare(
      `SELECT id, email, display_name, role
         FROM workspace_invitations
        WHERE id = ?1 AND workspace_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL
        LIMIT 1`,
    )
      .bind(parsedId.data, ws.id)
      .first<{
        id: string;
        email: string;
        display_name: string | null;
        role: WorkspaceRole;
      }>();

    if (!existing) {
      throw notFound("Invitation not found or is no longer pending.");
    }

    const rawToken = `mv_inv_${randomToken(32)}`;
    const tokenHash = await sha256HexToken(rawToken);
    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();

    await c.env.DB.prepare(
      `UPDATE workspace_invitations
          SET token_hash = ?3, expires_at = ?4
        WHERE id = ?1 AND workspace_id = ?2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    )
      .bind(existing.id, ws.id, tokenHash, expiresAt)
      .run();

    const origin = resolveAllowedAppOrigin(c.env, c.req.url);
    const inviteUrl = `${origin}/#/accept-invite?token=${encodeURIComponent(rawToken)}`;
    const lang = resolveEmailLang({
      lang: body.lang,
      acceptLanguage: c.req.header("accept-language"),
    });
    const emailSent = await sendWorkspaceInviteEmail(c.env, {
      to: existing.email,
      workspaceName: ws.name,
      inviterEmail: actor.email,
      role: existing.role,
      inviteUrl,
      lang,
    });

    log.info("saas_invitation_resent", {
      workspaceId: ws.id,
      invitationId: existing.id,
      emailSent,
    });

    return c.json({
      id: existing.id,
      email: existing.email,
      displayName: existing.display_name,
      role: existing.role,
      status: "PENDING",
      expiresAt,
      emailSent,
      inviteUrl,
    });
  })

  .delete("/api/saas/workspace/invitations/:id", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const revoked = await revokeWorkspaceInvitation(c.env.DB, ws.id, c.req.param("id"));
    if (!revoked) throw notFound("Invitation not found.");
    return c.json({ revoked: true });
  })

  .post("/api/saas/workspace/invitations/accept", async (c) => {
    await enforceAuthRateLimit(c, `ws:accinv:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 15, 60);
    const body = await readJson(c, WorkspaceAcceptInviteSchema, AUTH_JSON_CAP);
    const existingActor = await verifyAccessIdentity(c.env, c.req.raw).catch(() => null);
    const outcome = await acceptWorkspaceInvitation(c.env.DB, body.token, {
      authenticatedUserId: existingActor?.userId,
      password: body.password,
      displayName: body.displayName,
    });
    const session = await createSaasSession(c.env.DB, {
      userId: outcome.user.id,
      workspaceId: outcome.workspaceId,
      userAgent: c.req.header("user-agent"),
      ipHint: c.req.header("cf-connecting-ip"),
    });
    c.header("Set-Cookie", buildSessionCookie(c.req.url, session.token, 14 * 86_400));
    if (outcome.createdAccount) await dispatchVerification(c, outcome.user);
    log.info("saas_invitation_accepted", {
      workspaceId: outcome.workspaceId,
      userId: outcome.user.id,
      role: outcome.role,
    });
    return c.json({
      accepted: true,
      workspaceId: outcome.workspaceId,
      role: outcome.role,
      user: {
        id: outcome.user.id,
        email: outcome.user.email,
        displayName: outcome.user.displayName,
        emailVerified: Boolean(outcome.user.emailVerifiedAt),
      },
    });
  })

  .patch("/api/saas/workspace/members/:userId", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, WorkspaceUpdateMemberRoleSchema, AUTH_JSON_CAP);
    await updateWorkspaceMemberRole(c.env.DB, ws.id, c.req.param("userId"), body.role, ws.role);
    log.info("saas_member_role_updated", {
      workspaceId: ws.id,
      targetUserId: c.req.param("userId"),
      role: body.role,
    });
    return c.json({ updated: true, role: body.role });
  })

  .delete("/api/saas/workspace/members/:userId", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    await removeWorkspaceMember(c.env.DB, ws.id, c.req.param("userId"), ws.role);
    log.info("saas_member_removed", {
      workspaceId: ws.id,
      targetUserId: c.req.param("userId"),
    });
    return c.json({ removed: true });
  })

  .get("/api/saas/cloudflare/guide", (c) => {
    c.header("Cache-Control", "private, max-age=3600");
    return c.json(
      buildCloudflareTokenGuide({
        lang: c.req.query("lang"),
        oauthAvailable: cloudflareOAuthConfigured(c.env),
      }),
    );
  })

  .get("/api/saas/cloudflare/oauth/start", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:oauth:${ws.id}`, 15, 60);
    const { authorizeUrl, stateCookie } = await startCloudflareOAuth(c.env, c.req.url, ws.id, {
      returnTo: c.req.query("next"),
    });
    const headers = new Headers({ Location: authorizeUrl, "Cache-Control": "no-store" });
    headers.append("Set-Cookie", stateCookie);
    return new Response(null, { status: 302, headers });
  })

  .get("/api/saas/cloudflare/oauth/callback", async (c) => {
    await enforceAuthRateLimit(c, `byoc:oauthcb:ip:${clientIpFromHeaders(c.req.raw.headers)}`, 20, 60);
    const origin = resolveAllowedAppOrigin(c.env, c.req.url);
    try {
      const actor = await verifyAccessIdentity(c.env, c.req.raw).catch(() => null);
      const outcome = await completeCloudflareOAuth(c.env, c.req.raw, {
        isDataPlaneOwner: actor ? isDataPlaneOwner(c.env, actor) : false,
      });
      log.info("byoc_cloudflare_oauth_connected", {
        workspaceId: outcome.workspaceId,
        cfAccountId: outcome.accountId,
        zones: outcome.zonesCount,
      });
      const headers = new Headers({ Location: outcome.redirectUrl, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", outcome.clearStateCookie);
      return new Response(null, { status: 302, headers });
    } catch (err) {
      const errorCode = err instanceof AppError ? String(err.code) : "OAUTH_FAILED";
      log.warn("byoc_cloudflare_oauth_callback_failed", { errorCode });
      const failUrl = `${origin}/#/onboarding?cfError=${encodeURIComponent(errorCode)}`;
      const headers = new Headers({ Location: failUrl, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", clearCloudflareOAuthStateCookie(c.req.url));
      return new Response(null, { status: 302, headers });
    }
  })

  .get("/api/saas/cloudflare/status", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json(await getByocConnectionSummary(c.env.DB, ws.id));
  })

  .post("/api/saas/cloudflare/connect", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:conn:${ws.id}`, 12, 300);
    const body = await readJson(c, ByocConnectInputSchema, AUTH_JSON_CAP);
    const summary = await connectCustomerCloudflare(
      c.env,
      ws.id,
      { ...body, isDataPlaneOwner: isDataPlaneOwner(c.env, actor) },
    );
    log.info("byoc_cloudflare_connected", {
      workspaceId: ws.id,
      cfAccountId: summary.cfAccountId,
      storageMode: summary.storageMode,
      zones: summary.zones.length,
    });
    return c.json(summary);
  })

  .delete("/api/saas/cloudflare/connect", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const removed = await disconnectByoc(c.env.DB, ws.id);
    log.info("byoc_cloudflare_disconnected", { workspaceId: ws.id, removed });
    return c.json({ removed });
  })

  .post("/api/saas/cloudflare/select-account", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:selacc:${ws.id}`, 15, 300);
    const body = await readJson(c, ByocSelectAccountInputSchema, AUTH_JSON_CAP);
    const summary = await selectCustomerCloudflareAccount(c.env, ws.id, body.accountId, {
      isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
    });
    log.info("byoc_cloudflare_account_selected", {
      workspaceId: ws.id,
      cfAccountId: summary.cfAccountId,
      zones: summary.zones.length,
    });
    return c.json(summary);
  })

  .post("/api/saas/cloudflare/provision", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:prov:${ws.id}`, 8, 300);
    const body = await readJson(c, ByocProvisionInputSchema, AUTH_JSON_CAP);
    if (body.provisionDomain && body.zoneId) {
      const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
      if (!eff.isSelfHostedExempt) {
        const alreadyTracked = await c.env.DB.prepare(
          `SELECT 1 FROM byoc_domains WHERE workspace_id = ?1 AND cf_zone_id = ?2
           UNION ALL
           SELECT 1 FROM byoc_connections WHERE workspace_id = ?1 AND zone_id = ?2
           LIMIT 1`,
        )
          .bind(ws.id, body.zoneId)
          .first();
        if (!alreadyTracked) {
          const currentDomains = await countWorkspaceByocDomains(c.env.DB, ws.id);
          if (currentDomains >= eff.entitlements.domainsLimit) {
            throw planLimitError(
              `Domain limit reached (${currentDomains}/${eff.entitlements.domainsLimit}) for your ${eff.effectivePlan} plan.`,
              {
                feature: "domainsLimit",
                currentPlan: eff.effectivePlan,
                requiredPlan: requiredPlanFor((e) => e.domainsLimit > currentDomains),
                limit: eff.entitlements.domainsLimit,
                current: currentDomains,
              },
            );
          }
        }
      }
    }
    const report = await provisionCustomerByocStack(
      c.env,
      ws.id,
      { ...body, isDataPlaneOwner: isDataPlaneOwner(c.env, actor) },
    );
    log.info("byoc_stack_provisioned", {
      workspaceId: ws.id,
      deploymentId: report.deploymentId,
      status: report.status,
    });
    return c.json(report);
  })

  .post("/api/saas/cloudflare/express-setup", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:express:${ws.id}`, 6, 300);
    const body = await readJson(c, ByocExpressSetupInputSchema, AUTH_JSON_CAP);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    if (!eff.isSelfHostedExempt) {
      if (body.zoneId) {
        await assertWorkspaceLimit(c.env, ws.id, actor, "domains", { targetZoneId: body.zoneId });
      } else if (!body.apiToken) {
        // When zoneId is omitted and a stored connection is used, enforce domain limit
        // against the auto-selected candidate zone before spawning a deployment.
        const connSummary = await getByocConnectionSummary(c.env.DB, ws.id);
        const candidate =
          connSummary.zones.find((z) => z.status === "active") ?? connSummary.zones[0] ?? null;
        if (candidate?.id) {
          await assertWorkspaceLimit(c.env, ws.id, actor, "domains", { targetZoneId: candidate.id });
        }
      }
    }
    const lang = resolveEmailLang({
      lang: body.lang,
      acceptLanguage: c.req.header("accept-language"),
    });
    const result = await expressSetupCustomerByoc(
      c.env,
      ws.id,
      {
        ...body,
        lang,
        isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
        actorEmailVerified: Boolean(actor.emailVerified || isDataPlaneOwner(c.env, actor)),
        enforceDomainLimit: !eff.isSelfHostedExempt,
      },
    );
    log.info("byoc_express_setup_completed", {
      workspaceId: ws.id,
      deploymentId: result.deploymentId,
      domain: result.domain,
      status: result.status,
      durationMs: result.durationMs,
    });
    return c.json(result);
  })

  .get("/api/saas/cloudflare/deployments", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json({ items: await listByocDeployments(c.env.DB, ws.id) });
  })

  .get("/api/saas/cloudflare/deployments/:id", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const parsedId = SlugIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid deployment ID.");
    return c.json(await getByocDeployment(c.env.DB, ws.id, parsedId.data));
  })

  .post("/api/saas/cloudflare/deployments/:id/step", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:step:${ws.id}`, 40, 300);
    const parsedId = SlugIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid deployment ID.");
    const body = await readOptionalJson(c, ByocStepInputSchema, AUTH_JSON_CAP);
    return c.json(await runByocDeploymentStep(c.env, ws.id, parsedId.data, body));
  })

  .post("/api/saas/cloudflare/preflight", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:preflight:${ws.id}`, 20, 60);
    const body = await readJson(c, ByocPreflightInputSchema, AUTH_JSON_CAP);
    return c.json(
      await preflightCustomerZone(c.env, ws.id, {
        ...body,
        isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
      }),
    );
  })

  .post("/api/saas/cloudflare/zones", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:zone:${ws.id}`, 10, 300);
    const body = await readJson(c, ByocCreateZoneInputSchema, AUTH_JSON_CAP);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    if (!eff.isSelfHostedExempt) {
      const currentDomains = await countWorkspaceByocDomains(c.env.DB, ws.id);
      if (currentDomains >= eff.entitlements.domainsLimit) {
        throw planLimitError(
          `Domain limit reached (${currentDomains}/${eff.entitlements.domainsLimit}) for your ${eff.effectivePlan} plan.`,
          {
            feature: "domainsLimit",
            currentPlan: eff.effectivePlan,
            requiredPlan: requiredPlanFor((e) => e.domainsLimit > currentDomains),
            limit: eff.entitlements.domainsLimit,
            current: currentDomains,
          },
        );
      }
    }
    const created = await createCustomerZone(c.env, ws.id, {
      ...body,
      isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
    });
    log.info("byoc_cloudflare_zone_created", {
      workspaceId: ws.id,
      cfZoneId: created.id,
      domain: created.name,
    });
    return c.json(created, 201);
  })

  .post("/api/saas/cloudflare/zones/:id/check", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:zchk:${ws.id}`, 15, 60);
    const parsedId = CfHexIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Expected a 32-character hexadecimal Cloudflare zone ID.");
    const body = await readOptionalJson(c, ZoneCheckBodySchema, AUTH_JSON_CAP);
    return c.json(
      await checkCustomerZoneActivation(c.env, ws.id, parsedId.data, {
        apiToken: body.apiToken,
        isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
      }),
    );
  })

  .post("/api/saas/cloudflare/routing-addresses", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:raddr:${ws.id}`, 10, 300);
    const body = await readJson(c, ByocRoutingAddressInputSchema, AUTH_JSON_CAP);
    return c.json(
      await createVerifiedRoutingAddress(c.env, ws.id, {
        ...body,
        isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
      }),
    );
  })

  .get("/api/saas/cloudflare/domains", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json({ items: await listByocDomains(c.env.DB, ws.id) });
  })

  .patch("/api/saas/cloudflare/domains/:id", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid domain ID.");
    const body = await readJson(c, ByocPatchDomainInputSchema, AUTH_JSON_CAP);
    const domain = await patchByocDomain(c.env.DB, ws.id, parsedId.data, body);
    return c.json({ domain });
  })

  .delete("/api/saas/cloudflare/domains/:id", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid domain ID.");
    return c.json(await deleteByocDomain(c.env.DB, ws.id, parsedId.data));
  })

  .get("/api/saas/cloudflare/domains/:zoneId/deliverability", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("zoneId"));
    if (!parsedId.success) throw badRequest("Invalid zone or domain ID.");
    return c.json(await auditByocDomainDeliverability(c.env, ws.id, parsedId.data));
  })

  .post("/api/saas/cloudflare/domains/:zoneId/heal", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    await enforceAuthRateLimit(c, `byoc:heal:${ws.id}`, 10, 300);
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("zoneId"));
    if (!parsedId.success) throw badRequest("Invalid zone or domain ID.");
    const body = await readOptionalJson(c, ByocHealBodySchema, AUTH_JSON_CAP);
    const result = await healByocDomain(c.env, ws.id, parsedId.data, {
      allowTakeover: body.allowTakeover,
    });
    log.info("byoc_domain_healed", {
      workspaceId: ws.id,
      zoneId: result.zoneId,
      repairedCount: result.repaired.length,
      score: result.deliverability.score,
    });
    return c.json(result);
  })

  .get("/api/saas/cloudflare/events", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const limitRaw = Number(c.req.query("limit") || 30);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 30;
    return c.json({ items: await listByocProvisioningEvents(c.env.DB, ws.id, limit) });
  })

  .post("/api/saas/cloudflare/probe", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    if (!isDataPlaneOwner(c.env, actor) && !actor.emailVerified) {
      throw forbidden("Verify your email address before sending a probe email.");
    }
    await enforceAuthRateLimit(c, `byoc:probe:${ws.id}`, 6, 300);
    await assertDailyQuota(c.env, ws.id, actor, "test_emails", 1);
    const body = await readOptionalJson(c, ByocProbeInputSchema, 8 * 1024);
    const out = await sendByocProbe(c.env, ws.id, { to: body.to, mode: body.mode });
    if (out.sent) {
      await incrementDailyUsage(c.env.DB, ws.id, "test_emails", 1);
    }
    return c.json(out);
  })

  .get("/api/saas/cloudflare/probe/:id", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const parsedId = ProbeIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid probe ID.");
    const cleanupRaw = (c.req.query("cleanup") ?? "").toLowerCase();
    const cleanup = cleanupRaw === "1" || cleanupRaw === "true";
    return c.json(await checkByocProbe(c.env, ws.id, parsedId.data, { cleanup }));
  })

  // --- Sovereign BYOC Live Mailbox API (queries customer's own Cloudflare D1 directly) ---

  .get("/api/saas/mailbox/messages", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const folderRaw = c.req.query("folder") || "inbox";
    const allowedFolders: ByocMailboxFolder[] = [
      "inbox",
      "unread",
      "starred",
      "sent",
      "archived",
      "spam",
      "trash",
      "all",
    ];
    const folder: ByocMailboxFolder = allowedFolders.includes(folderRaw as ByocMailboxFolder)
      ? (folderRaw as ByocMailboxFolder)
      : "inbox";
    const q = c.req.query("q") || undefined;
    const cursor = c.req.query("cursor") || undefined;
    const domain = c.req.query("domain") || undefined;
    const alias = c.req.query("alias") || undefined;
    const threadedRaw = (c.req.query("threaded") ?? "").toLowerCase();
    const threaded = threadedRaw === "1" || threadedRaw === "true";
    const limitRaw = Number(c.req.query("limit") || 50);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
    const data = await listByocMessages(c.env, ws.id, {
      folder,
      q,
      limit,
      cursor,
      domain,
      alias,
      threaded,
    });
    return c.json(data);
  })

  .get("/api/saas/mailbox/counters", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const domain = c.req.query("domain") || undefined;
    const alias = c.req.query("alias") || undefined;
    return c.json(await getByocCounters(c.env, ws.id, { domain, alias }));
  })

  .post("/api/saas/mailbox/mark-all-read", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const body = await readOptionalJson(c, ByocMarkAllReadInputSchema, AUTH_JSON_CAP);
    return c.json(await markAllByocRead(c.env, ws.id, body));
  })

  .get("/api/saas/mailbox/correspondents", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const q = c.req.query("q") || undefined;
    return c.json(await listByocCorrespondents(c.env, ws.id, { q }));
  })

  .get("/api/saas/mailbox/messages/:id/raw", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    return proxyByocRawMessage(c.env, ws.id, parsedId.data);
  })

  .get("/api/saas/mailbox/messages/:id/attachments/:attId", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    const parsedAttId = MailboxItemIdSchema.safeParse(c.req.param("attId"));
    if (!parsedAttId.success) throw badRequest("Invalid attachment ID.");
    const inlineRaw = (c.req.query("inline") ?? "").toLowerCase();
    const inline = inlineRaw === "1" || inlineRaw === "true";
    return proxyByocAttachment(c.env, ws.id, parsedId.data, parsedAttId.data, fetch, { inline });
  })

  .get("/api/saas/mailbox/messages/:id/assignment", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    return c.json(await getByocAssignment(c.env, ws.id, parsedId.data));
  })

  .put("/api/saas/mailbox/messages/:id/assignment", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    const body = await readJson(c, PutAssignmentBodySchema, AUTH_JSON_CAP);
    return c.json(await putByocAssignment(c.env, ws.id, parsedId.data, body, actor.email));
  })

  .get("/api/saas/mailbox/messages/:id/notes", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    return c.json(await listByocNotes(c.env, ws.id, parsedId.data));
  })

  .post("/api/saas/mailbox/messages/:id/notes", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    const body = await readJson(c, CreateNoteBodySchema, AUTH_JSON_CAP);
    const profile = await findSaasUserByEmail(c.env.DB, actor.email).catch(() => null);
    const out = await addByocNote(c.env, ws.id, parsedId.data, body.body, {
      email: actor.email,
      displayName: profile?.displayName ?? null,
    });
    return c.json(out, 201);
  })

  .delete("/api/saas/mailbox/messages/:id/notes/:noteId", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const parsedId = MailboxItemIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) throw badRequest("Invalid message ID.");
    const parsedNoteId = MailboxItemIdSchema.safeParse(c.req.param("noteId"));
    if (!parsedNoteId.success) throw badRequest("Invalid note ID.");
    return c.json(
      await deleteByocNote(c.env, ws.id, parsedId.data, parsedNoteId.data, {
        email: actor.email,
        isAdminOrOwner: ws.role === "owner" || ws.role === "admin",
      }),
    );
  })

  .get("/api/saas/mailbox/messages/:id", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const allowRemote = c.req.query("remoteImages") === "1";
    const msg = await getByocMessage(c.env, ws.id, c.req.param("id"), {
      allowRemoteImages: allowRemote,
    });
    return c.json(msg);
  })

  .patch("/api/saas/mailbox/messages/:id", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const body = await readJson(c, ByocPatchMessageInputSchema, AUTH_JSON_CAP);
    const out = await patchByocMessage(c.env, ws.id, c.req.param("id"), body);
    return c.json(out);
  })

  .delete("/api/saas/mailbox/messages/:id", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const out = await deleteByocMessage(c.env, ws.id, c.req.param("id"));
    return c.json(out);
  })

  .post("/api/saas/mailbox/bulk", async (c) => {
    const body = await readJson(c, ByocBulkMessagesInputSchema, AUTH_JSON_CAP);
    const ws =
      body.action === "delete"
        ? (await requireAdminWorkspace(c)).ws
        : await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const out = await bulkByocMessages(c.env, ws.id, body);
    return c.json(out);
  })

  .post("/api/saas/mailbox/empty-trash", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const out = await emptyByocTrash(c.env, ws.id);
    return c.json(out);
  })

  .post("/api/saas/mailbox/send", async (c) => {
    const actor = actorOf(c);
    if (!isDataPlaneOwner(c.env, actor) && !actor.emailVerified) {
      throw forbidden("Verify your email address before sending email.");
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await enforceAuthRateLimit(c, `byoc:send:${ws.id}`, 30, 60);
    await assertDailyQuota(c.env, ws.id, actor, "sends", 1);
    const body = await readJson(c, ByocSendEmailInputSchema, MAILBOX_SEND_JSON_CAP);
    const out = await sendByocEmail(c.env, ws.id, body);
    if (out.sent) {
      await incrementDailyUsage(c.env.DB, ws.id, "sends", 1);
    }
    return c.json(out);
  })

  .post("/api/saas/mailbox/messages/:id/summarize", async (c) => {
    const actor = actorOf(c);
    const isOwner = isDataPlaneOwner(c.env, actor);
    if (!isOwner && !actor.emailVerified) {
      throw forbidden("Verify your email address before running AI summarization.");
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await enforceAuthRateLimit(c, `byoc:ai:${ws.id}`, 10, 60);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const langParam = c.req.query("lang");
    const lang = langParam === "en" || langParam === "ja" ? langParam : "vi";
    const out = await summarizeByocMessage(c.env, ws.id, c.req.param("id"), lang, fetch, {
      allowHostWorkersAi: isOwner,
    });
    await incrementDailyUsage(c.env.DB, ws.id, "ai_requests", 1);
    return c.json(out);
  })

  .post("/api/saas/mailbox/messages/:id/smart-reply", async (c) => {
    const actor = actorOf(c);
    const isOwner = isDataPlaneOwner(c.env, actor);
    if (!isOwner && !actor.emailVerified) {
      throw forbidden("Verify your email address before running AI smart reply.");
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await enforceAuthRateLimit(c, `byoc:ai:${ws.id}`, 10, 60);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const body = await readOptionalJson(c, SmartReplyBodySchema, AUTH_JSON_CAP);
    const queryLang = c.req.query("lang");
    const lang: "vi" | "en" | "ja" =
      body.lang ?? (queryLang === "en" || queryLang === "ja" ? queryLang : "vi");
    const out = await smartReplyByocMessage(
      c.env,
      ws.id,
      c.req.param("id"),
      { lang, instruction: body.instruction },
      fetch,
      { allowHostWorkersAi: isOwner },
    );
    await incrementDailyUsage(c.env.DB, ws.id, "ai_requests", 1);
    return c.json(out);
  })

  .post("/api/saas/mailbox/messages/:id/analyze", async (c) => {
    const actor = actorOf(c);
    const isOwner = isDataPlaneOwner(c.env, actor);
    if (!isOwner && !actor.emailVerified) {
      throw forbidden("Verify your email address before running AI triage analysis.");
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await enforceAuthRateLimit(c, `byoc:ai:${ws.id}`, 10, 60);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const out = await analyzeByocMessage(c.env, ws.id, c.req.param("id"), fetch, {
      allowHostWorkersAi: isOwner,
    });
    await incrementDailyUsage(c.env.DB, ws.id, "ai_requests", 1);
    return c.json(out);
  })

  .get("/api/saas/mailbox/aliases", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const data = await listByocAliases(c.env, ws.id);
    await cacheWorkspaceByocAliasCount(c.env.DB, ws.id, data.items.length);
    return c.json(data);
  })

  .post("/api/saas/mailbox/aliases", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, ByocCreateAliasInputSchema, AUTH_JSON_CAP);
    const eff = await getEffectiveWorkspaceEntitlements(c.env, ws.id, actor);
    let knownAliasCount: number | null = null;
    let alreadyExists = false;
    if (!eff.isSelfHostedExempt) {
      const existing = await listByocAliases(c.env, ws.id);
      knownAliasCount = existing.items.length;
      const targetDomain = (body.domain ?? existing.primaryDomain ?? "").toLowerCase();
      alreadyExists = existing.items.some(
        (a) => a.address.toLowerCase() === `${body.localPart}@${targetDomain}`.toLowerCase(),
      );
      if (!alreadyExists && existing.items.length >= eff.entitlements.aliasesLimit) {
        throw planLimitError(
          `Alias limit reached (${existing.items.length}/${eff.entitlements.aliasesLimit}) for your ${eff.effectivePlan} plan.`,
          {
            feature: "aliasesLimit",
            currentPlan: eff.effectivePlan,
            requiredPlan: requiredPlanFor((e) => e.aliasesLimit > existing.items.length),
            limit: eff.entitlements.aliasesLimit,
            current: existing.items.length,
          },
        );
      }
    }
    const alias = await createByocAlias(c.env, ws.id, body);
    if (knownAliasCount !== null) {
      await cacheWorkspaceByocAliasCount(
        c.env.DB,
        ws.id,
        alreadyExists ? knownAliasCount : knownAliasCount + 1,
      );
    }
    return c.json(alias, 201);
  })

  .patch("/api/saas/mailbox/aliases/:address", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const parsedAddr = MailboxAliasAddressSchema.safeParse(c.req.param("address"));
    if (!parsedAddr.success) throw badRequest("Invalid alias address.");
    const body = await readJson(c, ByocPatchAliasInputSchema, AUTH_JSON_CAP);
    const out = await patchByocAlias(c.env, ws.id, parsedAddr.data, body);
    return c.json(out);
  })

  .delete("/api/saas/mailbox/aliases/:address", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const parsedAddr = MailboxAliasAddressSchema.safeParse(c.req.param("address"));
    if (!parsedAddr.success) throw badRequest("Invalid alias address.");
    const out = await deleteByocAlias(c.env, ws.id, parsedAddr.data);
    const refreshed = await listByocAliases(c.env, ws.id).catch(() => null);
    if (refreshed) {
      await cacheWorkspaceByocAliasCount(c.env.DB, ws.id, refreshed.items.length);
    }
    return c.json(out);
  })

  .post("/api/saas/mailbox/test-email", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    if (!isDataPlaneOwner(c.env, actor) && !actor.emailVerified) {
      throw forbidden("Verify your email address before sending a test email.");
    }
    await enforceAuthRateLimit(c, `byoc:test:${ws.id}`, 5, 300);
    await assertDailyQuota(c.env, ws.id, actor, "test_emails", 1);
    const body = await readJson(c, TestEmailBodySchema, 8 * 1024);
    const out = await sendByocMailboxTestEmail(c.env, ws.id, body.to);
    if (out.sent) {
      await incrementDailyUsage(c.env.DB, ws.id, "test_emails", 1);
    }
    return c.json(out);
  });
