import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import {
  ByocConnectInputSchema,
  ByocCreateAliasInputSchema,
  ByocExpressSetupInputSchema,
  ByocPatchMessageInputSchema,
  ByocProvisionInputSchema,
  SaasChangePasswordInputSchema,
  SaasForgotPasswordInputSchema,
  SaasLoginInputSchema,
  SaasRegisterInputSchema,
  SaasResetPasswordInputSchema,
  SaasVerifyEmailInputSchema,
  WorkspaceInviteMemberSchema,
  type SaasSessionView,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  SAAS_SESSION_COOKIE,
  extractSaasSessionToken,
  isDataPlaneOwner,
  verifyAccessIdentity,
} from "../auth";
import {
  addWorkspaceMember,
  authenticateSaasUser,
  changeUserPassword,
  consumeAuthToken,
  countSaasUsers,
  createAuthToken,
  createSaasSession,
  ensureWorkspaceForActor,
  findSaasUserByEmail,
  listWorkspaceMembers,
  markUserEmailVerified,
  registerSaasAccount,
  resetUserPassword,
  revokeSaasSession,
} from "../db/saas";
import { googleOAuthConfigured, isPublicSaasRequest } from "../env";
import { AppError, badRequest, forbidden, rateLimited } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, clientIpFromHeaders, rateLimitHeaders } from "../lib/rate-limit";
import { sendPasswordResetEmail, sendVerificationEmail } from "../saas/auth-mail";
import {
  buildCloudflareTokenGuide,
  connectCustomerCloudflare,
  disconnectByoc,
  expressSetupCustomerByoc,
  getByocConnectionSummary,
  listByocDeployments,
  provisionCustomerByocStack,
} from "../saas/byoc";
import {
  createByocAlias,
  deleteByocMessage,
  getByocMessage,
  listByocAliases,
  listByocMessages,
  patchByocMessage,
  sendByocMailboxTestEmail,
  summarizeByocMessage,
  type ByocMailboxFolder,
} from "../saas/byoc-mailbox";
import { completeGoogleOAuth, startGoogleOAuth } from "../saas/google-oauth";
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

const AUTH_JSON_CAP = 64 * 1024;
const TestEmailBodySchema = z.object({
  to: z.string().trim().email().max(320).optional(),
});

async function enforceAuthRateLimit(
  c: Context<AppEnv>,
  key: string,
  limit: number,
  windowSeconds = 60,
): Promise<void> {
  const rl = await checkRateLimit(c.env.DB, { key, limit, windowSeconds });
  for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
  if (!rl.allowed) {
    throw rateLimited("Too many authentication attempts. Please try again shortly.", rl.retryAfterSeconds);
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

export const saasRoute = new Hono<AppEnv>()
  /** Public session introspection: tells the SPA whether Access, SaaS session, Google OAuth, or Sign-Up applies. */
  .get("/api/saas/session", async (c) => {
    const publicHost = isPublicSaasRequest(c.env, c.req.url);
    const openSignup = publicHost
      ? true
      : registrationAllowedForRequest(c.env, c.req.url, await countSaasUsers(c.env.DB).catch(() => 0));
    const googleEnabled = googleOAuthConfigured(c.env);
    const emailSendingAvailable = Boolean(c.env.EMAIL);
    const actor = await verifyAccessIdentity(c.env, c.req.raw);
    if (!actor) {
      const view: SaasSessionView = {
        authenticated: false,
        authMode: "unauthenticated",
        saasRegistrationOpen: openSignup,
        controlPlaneOnly: false,
        googleOAuthEnabled: googleEnabled,
        emailSendingAvailable,
        user: null,
        workspace: null,
        byoc: null,
      };
      return c.json(view);
    }

    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const [byoc, profile] = await Promise.all([
      getByocConnectionSummary(c.env.DB, ws.id),
      findSaasUserByEmail(c.env.DB, actor.email).catch(() => null),
    ]);
    const view: SaasSessionView = {
      authenticated: true,
      authMode: actor.authMode ?? "cloudflare-access",
      saasRegistrationOpen: openSignup,
      controlPlaneOnly: !isDataPlaneOwner(c.env, actor),
      googleOAuthEnabled: googleEnabled,
      emailSendingAvailable,
      user: {
        id: profile?.id ?? actor.userId ?? actor.sub,
        email: actor.email,
        displayName: profile?.displayName ?? (actor.email.split("@")[0] || null),
        emailVerified:
          actor.authMode === "cloudflare-access" || actor.authMode === "dev-bypass"
            ? true
            : Boolean(profile?.emailVerifiedAt),
        avatarUrl: profile?.avatarUrl ?? null,
      },
      workspace: {
        id: ws.id,
        slug: ws.slug,
        name: ws.name,
        plan: ws.plan,
        role: ws.role,
        mode: ws.mode,
      },
      byoc,
    };
    return c.json(view);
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

    let verificationEmailSent = false;
    const verifyTok = await createAuthToken(c.env.DB, user.id, "verify_email", 24 * 60, true);
    if (verifyTok && c.env.EMAIL) {
      const origin = new URL(c.req.url).origin;
      const verifyUrl = `${origin}/#/verify-email?token=${encodeURIComponent(verifyTok.token)}`;
      verificationEmailSent = await sendVerificationEmail(c.env, {
        to: user.email,
        displayName: user.displayName,
        verifyUrl,
      });
    }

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
      user: { id: user.id, email: user.email, displayName: user.displayName },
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
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) throw badRequest("Account not found.");
    if (user.emailVerifiedAt) return c.json({ sent: false, alreadyVerified: true });
    const tok = await createAuthToken(c.env.DB, user.id, "verify_email", 24 * 60, false);
    if (!tok) {
      return c.json({ sent: false, cooldown: true }, 429);
    }
    const origin = new URL(c.req.url).origin;
    const verifyUrl = `${origin}/#/verify-email?token=${encodeURIComponent(tok.token)}`;
    const sent = await sendVerificationEmail(c.env, {
      to: user.email,
      displayName: user.displayName,
      verifyUrl,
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
        const origin = new URL(c.req.url).origin;
        const resetUrl = `${origin}/#/reset-password?token=${encodeURIComponent(tok.token)}`;
        await sendPasswordResetEmail(c.env, {
          to: user.email,
          displayName: user.displayName,
          resetUrl,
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

  /** Authenticated: change password for an active account (or set a password on a Google OAuth account). */
  .post("/api/saas/auth/change-password", async (c) => {
    const actor = actorOf(c);
    const user = await findSaasUserByEmail(c.env.DB, actor.email);
    if (!user) throw badRequest("Account not found.");
    const body = await readJson(c, SaasChangePasswordInputSchema);
    await changeUserPassword(c.env.DB, user.id, body.currentPassword, body.newPassword);
    log.info("saas_password_changed", { userId: user.id });
    return c.json({ ok: true });
  })

  /** Public: start Google OAuth 2.0 PKCE flow ("Continue with Google"). */
  .get("/api/saas/auth/google/start", async (c) => {
    const { authorizeUrl, stateCookie } = await startGoogleOAuth(c.env, c.req.url);
    const headers = new Headers({ Location: authorizeUrl, "Cache-Control": "no-store" });
    headers.append("Set-Cookie", stateCookie);
    return new Response(null, { status: 302, headers });
  })

  /** Public: Google OAuth 2.0 callback — validates PKCE & CSRF state, links/creates user, sets session cookie. */
  .get("/api/saas/auth/google/callback", async (c) => {
    const origin = new URL(c.req.url).origin;
    try {
      const userCount = await countSaasUsers(c.env.DB).catch(() => 0);
      const allowNewRegistration = registrationAllowedForRequest(c.env, c.req.url, userCount);
      const outcome = await completeGoogleOAuth(c.env, c.req.raw, { allowNewRegistration });
      const headers = new Headers({ Location: outcome.redirectUrl, "Cache-Control": "no-store" });
      headers.append("Set-Cookie", outcome.clearStateCookie);
      headers.append("Set-Cookie", buildSessionCookie(c.req.url, outcome.sessionToken, 14 * 86_400));
      return new Response(null, { status: 302, headers });
    } catch (err) {
      log.warn("google_oauth_callback_failed", {
        errorCode: err instanceof AppError ? err.code : "OAUTH_FAILED",
      });
      const msg = err instanceof AppError ? err.message : "Google sign-in failed. Please try again.";
      const failUrl = `${origin}/#/login?authError=${encodeURIComponent(msg)}`;
      return new Response(null, {
        status: 302,
        headers: { Location: failUrl, "Cache-Control": "no-store" },
      });
    }
  })

  .get("/api/saas/workspace/members", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json({ workspace: ws, items: await listWorkspaceMembers(c.env.DB, ws.id) });
  })

  .post("/api/saas/workspace/members", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, WorkspaceInviteMemberSchema, AUTH_JSON_CAP);
    if (body.role === "owner" && ws.role !== "owner") {
      throw forbidden("Only a workspace owner can assign the owner role.");
    }
    const member = await addWorkspaceMember(c.env.DB, ws.id, body);
    log.info("saas_member_added", { workspaceId: ws.id, memberUserId: member.userId, role: member.role });
    return c.json(member, 201);
  })

  .get("/api/saas/cloudflare/guide", (c) => {
    c.header("Cache-Control", "public, max-age=3600");
    return c.json(buildCloudflareTokenGuide());
  })

  .get("/api/saas/cloudflare/status", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json(await getByocConnectionSummary(c.env.DB, ws.id));
  })

  .post("/api/saas/cloudflare/connect", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, ByocConnectInputSchema);
    const summary = await connectCustomerCloudflare(c.env, ws.id, body);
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

  .post("/api/saas/cloudflare/provision", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, ByocProvisionInputSchema);
    const report = await provisionCustomerByocStack(c.env, ws.id, body);
    log.info("byoc_stack_provisioned", {
      workspaceId: ws.id,
      deploymentId: report.deploymentId,
      status: report.status,
    });
    return c.json(report);
  })

  .post("/api/saas/cloudflare/express-setup", async (c) => {
    const { ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, ByocExpressSetupInputSchema);
    const result = await expressSetupCustomerByoc(c.env, ws.id, body);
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

  // --- Sovereign BYOC Live Mailbox API (queries customer's own Cloudflare D1 directly) ---

  .get("/api/saas/mailbox/messages", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const folderRaw = c.req.query("folder") || "inbox";
    const allowedFolders: ByocMailboxFolder[] = ["inbox", "unread", "starred", "archived", "trash", "all"];
    const folder: ByocMailboxFolder = allowedFolders.includes(folderRaw as ByocMailboxFolder)
      ? (folderRaw as ByocMailboxFolder)
      : "inbox";
    const q = c.req.query("q") || undefined;
    const limitRaw = Number(c.req.query("limit") || 50);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
    const data = await listByocMessages(c.env, ws.id, { folder, q, limit });
    return c.json(data);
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
    const body = await readJson(c, ByocPatchMessageInputSchema);
    const out = await patchByocMessage(c.env, ws.id, c.req.param("id"), body);
    return c.json(out);
  })

  .delete("/api/saas/mailbox/messages/:id", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const out = await deleteByocMessage(c.env, ws.id, c.req.param("id"));
    return c.json(out);
  })

  .post("/api/saas/mailbox/messages/:id/summarize", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const langParam = c.req.query("lang");
    const lang = langParam === "en" || langParam === "ja" ? langParam : "vi";
    const out = await summarizeByocMessage(c.env, ws.id, c.req.param("id"), lang);
    return c.json(out);
  })

  .get("/api/saas/mailbox/aliases", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    return c.json(await listByocAliases(c.env, ws.id));
  })

  .post("/api/saas/mailbox/aliases", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const body = await readJson(c, ByocCreateAliasInputSchema);
    const alias = await createByocAlias(c.env, ws.id, body);
    return c.json(alias, 201);
  })

  .post("/api/saas/mailbox/test-email", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    await enforceAuthRateLimit(c, `byoc:test:${ws.id}`, 5, 300);
    const body = await readJson(c, TestEmailBodySchema, 8 * 1024);
    const out = await sendByocMailboxTestEmail(c.env, ws.id, body.to);
    return c.json(out);
  });
