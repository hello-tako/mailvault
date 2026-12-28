import type { Env } from "./env";
import { deliveryEventsQueue } from "./env";
import type {
  ExportedHandler,
  ExecutionContext,
  ForwardableEmailMessage,
  MessageBatch,
  ScheduledController,
} from "@cloudflare/workers-types";
import { createCloudflareClient } from "./cf/api-client";
import { createApp } from "./app";
import { decorateResponse } from "./security/headers";
import { stageEmail, commitIngest, type IngestJob } from "./mail/ingest";
import { isPortalHost } from "./portal/link";
import { gatewayRoute } from "./routes/gateway";
import { sweepImportCredentials } from "./import/jobs";
import { agentApiRoute } from "./routes/agent-api";
import { onAgentBatchCommitted, runAgentMaintenance } from "./agent/pipeline";
import { consumeDeliveryEvents } from "./mail/delivery";
import { pushToAll } from "./push";
import { Elapsed, writeMetric } from "./lib/metrics";
import { recordOpsFailure, sendWatchdogDriftAlert } from "./lib/ops-alert";
import { MailboxHub, notifyNewMail, notifySendFailed } from "./live/hub";
import { log } from "./lib/logging";
import { newTraceId, retryDelaySeconds } from "./lib/queue-retry";
import { runWatchdog } from "./provisioning/watchdog";
import { getSetting, setSetting } from "./db/settings";
import { backfillFtsBodies } from "./mail/fts-backfill";
import { processScheduledSend, sweepOverdueScheduledSends } from "./mail/scheduled";
import { runBriefingTick, runReminderTick } from "./ledger/briefing";
import { sweepLedgerCandidates } from "./ledger/ai";
import { isNotificationMuted } from "./db/notifications";
import { digestDueAt, isQuietAt, localDay, parseQuietHours } from "./lib/quiet-hours";
import { drainDeletionJobs } from "./db/deletions";
import { purgeExpiredTrash } from "./db/messages";
import { wakeDueSnoozedMessages } from "./db/snooze";
import { sweepExpiredStagedAttachments } from "./db/staged-attachments";
import { evaluateOpsGuardrails, sweepExpiredAuthArtifacts } from "./db/ops";
import { resolveAutoTriageAiConfig } from "./db/ai";
import { analyzeAndPersistMessageDecision } from "./ai/triage";
import { handleInvitationPreviewRequest } from "./routes/saas";
import { sweepExpiredBilling } from "./saas/billing";
import {
  SOVEREIGN_WORKER_VERSION,
  listFleetReleases,
  runRollingFleetUpgrade,
} from "./saas/fleet";
import { MailTimerWorkflow } from "./workflows/mail-timer";
import { MailboxShard } from "./storage/mailbox-shard";

// Durable Object and Cloudflare Workflow classes must be exported from the entry module.
export { MailboxHub, MailboxShard, MailTimerWorkflow };

function gatewayOriginHost(env: Env): string | null {
  if (!env.GATEWAY_ORIGIN) return null;
  try {
    return new URL(env.GATEWAY_ORIGIN).host;
  } catch {
    return null;
  }
}

function notFoundPlain(env: Env, requestUrl: string): Response {
  return decorateResponse(
    env,
    requestUrl,
    new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" },
    }),
  );
}

// One router instance per isolate is safe: Hono is stateless and env is per-request.
const app = createApp();

export default {
  /**
   * HTTP: `/api/*` is served by the authenticated router, `/c/*` by the customer code portal
   * (its own credential, no Access), and every other path falls through to Workers Static
   * Assets (the SPA), which handles its own routing. Responses are hardened with security
   * headers here so errors and assets are included.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // The IMAP/SMTP gateway API has its own hostname with exactly one job (/gw/v1/*, signed
    // requests only), like the portal host. Without GATEWAY_ORIGIN (local dev, tests) /gw/ is
    // answered on any host; with it, /gw/ is answered nowhere else.
    const gatewayHost = gatewayOriginHost(env);
    if (gatewayHost && url.host === gatewayHost) {
      if (!url.pathname.startsWith("/gw/")) return notFoundPlain(env, request.url);
      return gatewayRoute.fetch(request, env, ctx);
    }
    if (url.pathname.startsWith("/gw/")) {
      if (gatewayHost) return notFoundPlain(env, request.url);
      return gatewayRoute.fetch(request, env, ctx);
    }
    const portalOnly = isPortalHost(env, url.host);
    if (portalOnly && !url.pathname.startsWith("/c/")) {
      return decorateResponse(
        env,
        request.url,
        new Response("Not found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" },
        }),
      );
    }
    if (url.hostname.toLowerCase().startsWith("mta-sts.")) {
      if (request.method === "GET" && url.pathname === "/.well-known/mta-sts.txt") {
        return decorateResponse(env, request.url, await app.fetch(request, env, ctx));
      }
      return decorateResponse(
        env,
        request.url,
        new Response("Not found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" },
        }),
      );
    }
    // Agent & QA API: authenticated by a scoped agent key only, never by the owner's session,
    // so it is answered before the owner router and its Access/CSRF gate.
    if (url.pathname.startsWith("/api/agent/v1/") || url.pathname === "/api/agent/v1") {
      if (portalOnly) return notFoundPlain(env, request.url);
      return decorateResponse(env, request.url, await agentApiRoute.fetch(request, env, ctx));
    }
    if (request.method === "GET" && url.pathname === "/api/saas/workspace/invitations/preview") {
      const res = await handleInvitationPreviewRequest(request, env);
      return decorateResponse(env, request.url, res);
    }
    if (
      url.pathname === "/api" ||
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/c/") ||
      url.pathname === "/privacy" ||
      url.pathname === "/terms" ||
      url.pathname === "/.well-known/jmap" ||
      url.pathname === "/.well-known/mta-sts.txt"
    ) {
      const res = await app.fetch(request, env, ctx);
      return decorateResponse(env, request.url, res);
    }
    // Normalize non-hash SPA deep links (e.g. /pricing, /register?plan=PRO) into hash routes
    // so visiting them directly or via OAuth/email never silently drops the route to Landing.
    if (
      request.method === "GET" &&
      /^\/(?:pricing|login|register|forgot-password|reset-password|verify-email|accept-invite|onboarding|inbox|settings|billing|upgrade|cloud|console(?:\/[a-z0-9-]+)*|domains|aliases|contacts)$/i.test(
        url.pathname,
      )
    ) {
      const target = `${url.origin}/#${url.pathname}${url.search}`;
      return decorateResponse(
        env,
        request.url,
        new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store" } }),
      );
    }
    const assetRes = await env.ASSETS.fetch(request);
    const decorated = decorateResponse(env, request.url, assetRes);
    if (url.pathname === "/sw.js" || url.pathname === "/index.html" || url.pathname === "/") {
      const h = new Headers(decorated.headers);
      h.set("Cache-Control", "no-cache, must-revalidate");
      return new Response(decorated.body, {
        status: decorated.status,
        statusText: decorated.statusText,
        headers: h,
      });
    }
    return decorated;
  },

  /**
   * Incoming mail from a Cloudflare Email Routing catch-all rule. Acceptance is
   * gated on an ACTIVE alias in D1; unknown recipients are rejected (never
   * auto-created). Startup/deploy performs no domain mutation (section 9).
   *
   * This handler stages (parse + write R2) and hands the metadata commit to the queue.
   * A throw before the hand-off means nothing was durably written, so Cloudflare's own
   * delivery retry starts clean; after it, the message is safe in R2 either way.
   */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const timer = new Elapsed();
    const traceId = newTraceId("mail");
    try {
      const staged = await stageEmail(message, env, env.DB, env.MAIL_BUCKET, { traceId });
      const stageMs = timer.stop();
      if (staged.status !== "staged") {
        writeMetric(env, "ingest", {
          outcome: staged.status,
          reason: "reason" in staged.result ? staged.result.reason : undefined,
          stageMs,
        });
        return;
      }
      // Do not delete staged objects when send fails: the queue may have accepted the job.
      await env.MAIL_INGEST_QUEUE.send(staged.job);
      writeMetric(env, "ingest", { outcome: "staged", stageMs });
      log.info("mail_staged", {
        traceId,
        messageId: staged.job.messageId,
        aliasId: staged.job.aliasId,
        stageMs,
      });
    } catch (err) {
      // Rejected for retry; log without body/token (section 34). The throw is deliberate.
      writeMetric(env, "ingest", {
        outcome: "failed",
        reason: "handler_error",
        stageMs: timer.stop(),
      });
      log.error("email_handler_failed", { traceId, error: err instanceof Error ? err.message : "error" });
      throw err;
    }
  },

  /**
   * Commit staged messages to D1. This is the part that used to be able to lose a
   * message: a transient database failure inside the email handler had no retry of its
   * own. Here a failure re-delivers the job with the R2 objects untouched, and after the
   * consumer's retry budget the job parks in the dead-letter queue — still recoverable,
   * because the job carries keys only, never content.
   *
   * One Worker consumes two queues, so the batch is routed by the name it arrived on rather
   * than by its shape: guessing from field names would make an ingest job that happens to
   * look like a delivery event get applied as one.
   */
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    if (batch.queue === "mail-send-scheduler") {
      await consumeSchedulerBatch(batch as MessageBatch<{ id: string }>, env, ctx);
      return;
    }
    if (batch.queue === deliveryEventsQueue(env)) {
      await consumeDeliveryBatch(batch, env, ctx);
      return;
    }
    if (batch.queue === "mail-ingest") {
      await consumeIngestBatch(batch as MessageBatch<IngestJob>, env, ctx);
      return;
    }
    log.warn("unknown_queue_batch_ignored", { queue: batch.queue, count: batch.messages.length });
    for (const message of batch.messages) message.ack();
  },

  /**
   * Drift check. Cloudflare config can be changed from the dashboard by anyone, and then
   * mail silently stops arriving. This re-reads only what MailVault already believes
   * works and updates its own rows — it never enables routing, edits DNS or touches a
   * zone (section 9: no automatic domain mutation).
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Agent & QA inbox: expire CI namespaces and stale send requests, retry due webhooks.
    // Awaited (it never throws), so a CI namespace is closed before this sweep returns.
    await runAgentMaintenance(env);

    // Run purge BEFORE deletion drain so newly expired trash is cleaned in the same sweep.
    try {
      const purgedTrash = await purgeExpiredTrash(env.DB, 30);
      if (purgedTrash > 0) log.info("trash_auto_purged", { purgedTrash });
    } catch (err) {
      log.warn("trash_auto_purge_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const report = await drainDeletionJobs(env);
      log.info("deletion_drain", {
        cron: controller.cron,
        claimed: report.claimed,
        completed: report.completed,
        failed: report.failed,
        deferred: report.deferred,
      });
    } catch (err) {
      log.error("deletion_drain_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const swept = await sweepOverdueScheduledSends(env);
      if (swept > 0) log.info("scheduled_sends_swept", { swept });
    } catch (err) {
      log.error("scheduled_sends_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const { wokenIds } = await wakeDueSnoozedMessages(env);
      if (wokenIds.length > 0) log.info("snoozed_cron_woken", { count: wokenIds.length });
    } catch (err) {
      log.warn("snoozed_cron_wake_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const billingSweep = await sweepExpiredBilling(env.DB);
      if (billingSweep.expiredInvoices + billingSweep.downgradedWorkspaces > 0) {
        log.info("billing_expiry_swept", billingSweep);
      }
    } catch (err) {
      log.warn("billing_expiry_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    // M4: the daily briefing is due at the owner's chosen minute, so it is checked on every
    // tick; when nothing is due this is one settings read.
    try {
      const now = Number.isFinite(controller.scheduledTime) ? new Date(controller.scheduledTime) : new Date();
      await runBriefingTick(env, now);
    } catch (err) {
      log.warn("briefing_tick_failed", { error: err instanceof Error ? err.message : "error" });
    }

    // Throttle heavy hourly housekeeping (watchdog, FTS backfill, staged cleanup, ops guardrails)
    // to once per hour when running on a 5-minute cron schedule.
    const scheduledMinute = Number.isFinite(controller.scheduledTime)
      ? new Date(controller.scheduledTime).getUTCMinutes()
      : 0;
    const isHourlyTick = controller.cron === "7 * * * *" || scheduledMinute < 5 || !controller.scheduledTime;
    if (!isHourlyTick) {
      return;
    }

    try {
      const expiredStaged = await sweepExpiredStagedAttachments(env.DB, env.MAIL_BUCKET);
      if (expiredStaged > 0) log.info("staged_attachments_swept", { expiredStaged });
    } catch (err) {
      log.warn("staged_attachments_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      // Gateway housekeeping: used nonces past their window, sign-in audit older than 90 days.
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM gateway_nonces WHERE expires_at < ?`).bind(Math.floor(Date.now() / 1000)),
        env.DB.prepare(`DELETE FROM gateway_auth_events WHERE at < ?`).bind(
          new Date(Date.now() - 90 * 86_400_000).toISOString(),
        ),
      ]);
    } catch (err) {
      log.warn("gateway_prune_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      // Gmail-exit importer: no sealed source password outlives 7 days of inactivity.
      const wiped = await sweepImportCredentials(env.DB);
      if (wiped > 0) log.info("import_credentials_swept", { wiped });
    } catch (err) {
      log.warn("import_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const cleaned = await sweepExpiredAuthArtifacts(env.DB);
      if (
        cleaned.sessions +
          cleaned.authTokens +
          cleaned.oauthStates +
          cleaned.rateLimits +
          cleaned.stepUpGrants +
          cleaned.syncLog +
          cleaned.billingWebhookEvents +
          cleaned.inboundStaging >
        0
      ) {
        log.info("auth_artifacts_swept", cleaned);
      }
    } catch (err) {
      log.warn("auth_artifacts_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    try {
      const guard = await evaluateOpsGuardrails(env);
      if (guard.alertsTriggered.length > 0) {
        log.warn("ops_guardrails_triggered", { alerts: guard.alertsTriggered });
      }
    } catch (err) {
      log.warn("ops_guardrails_failed", { error: err instanceof Error ? err.message : "error" });
    }

    // Plan C1: until the whole archive carries a searchable body, spend a slice of each
    // hourly run backfilling from R2. Self-terminating: once nothing is left, the switch
    // in app_settings turns it off for good.
    try {
      if ((await getSetting(env.DB, "ftsBodyBackfill")) !== "done") {
        const fts = await backfillFtsBodies(env.DB, env.MAIL_BUCKET, 150);
        if (fts.remaining === 0) {
          await setSetting(env.DB, "ftsBodyBackfill", "done");
          log.info("fts_body_backfill_done", { processed: fts.processed });
        } else if (fts.processed > 0) {
          log.info("fts_body_backfill", { processed: fts.processed, remaining: fts.remaining });
        }
      }
    } catch (err) {
      log.warn("fts_body_backfill_failed", {
        error: err instanceof Error ? err.message : "error",
      });
    }

    // M4: trial-ending / renewal reminders, then a few Workers AI readings of money mail the
    // rules could not price (capped per run and per day).
    try {
      await runReminderTick(env);
    } catch (err) {
      log.warn("ledger_reminders_failed", { error: err instanceof Error ? err.message : "error" });
    }
    try {
      const ai = await sweepLedgerCandidates(env);
      if (ai.read > 0) log.info("ledger_ai_sweep", { read: ai.read, priced: ai.priced });
    } catch (err) {
      log.warn("ledger_ai_sweep_failed", { error: err instanceof Error ? err.message : "error" });
    }

    // D2: the hour the quiet window ends is the digest hour — send only when at least one
    // unmuted message was suppressed during quiet hours, regardless of Cloudflare API token.
    try {
      const now = new Date();
      const quiet = parseQuietHours(await getSetting(env.DB, "quietHours"));
      if (quiet && digestDueAt(quiet, now, await getSetting(env.DB, "lastDigestDay"))) {
        const pending = (await getSetting(env.DB, "quietHoursPending")) === "1";
        await setSetting(env.DB, "lastDigestDay", localDay(now, quiet.tzOffsetMin));
        if (pending) {
          await setSetting(env.DB, "quietHoursPending", "0");
          ctx.waitUntil(
            Promise.allSettled([pushToAll(env, env.DB), notifyNewMail(env)]).then(() => undefined),
          );
          log.info("quiet_hours_digest_sent", {});
        }
      }
    } catch (err) {
      log.warn("quiet_hours_digest_failed", { error: err instanceof Error ? err.message : "error" });
    }

    // Daily rolling fleet auto-upgrade for opted-in PRO/TEAM/AGENCY BYOC nodes (03:00 UTC window, once per 24h).
    // Runs independent of host CLOUDFLARE_API_TOKEN because each customer node uses its own encrypted BYOC token.
    try {
      const rolloutNow = Number.isFinite(controller.scheduledTime)
        ? new Date(controller.scheduledTime)
        : new Date();
      const utcDay = rolloutNow.toISOString().slice(0, 10);
      const utcHour = rolloutNow.getUTCHours();
      const lastRolloutDay = await getSetting(env.DB, "lastFleetRolloutDay");
      if (utcHour >= 3 && lastRolloutDay !== utcDay) {
        await setSetting(env.DB, "lastFleetRolloutDay", utcDay);
        const releases = await listFleetReleases(env.DB);
        const latestStable =
          releases.find((r) => r.channel === "stable")?.version ?? SOVEREIGN_WORKER_VERSION;
        const fleetReport = await runRollingFleetUpgrade(env, {
          targetVersion: latestStable,
          batchSize: 10,
          dryRun: false,
        });
        if (fleetReport.candidates > 0 || fleetReport.failed.length > 0) {
          log.info("fleet_daily_rollout", {
            targetVersion: fleetReport.targetVersion,
            candidates: fleetReport.candidates,
            upgraded: fleetReport.upgraded.length,
            failed: fleetReport.failed.length,
          });
        }
      }
    } catch (err) {
      log.warn("fleet_daily_rollout_failed", {
        error: err instanceof Error ? err.message : "error",
      });
    }

    const token = env.CLOUDFLARE_API_TOKEN;
    if (!token || !env.MAIL_WORKER_NAME) {
      log.warn("watchdog_skipped", {
        reason: token ? "MAIL_WORKER_NAME unset" : "API token unset",
      });
      return;
    }
    const timer = new Elapsed();
    try {
      const client = createCloudflareClient({ token, accountId: env.CF_ACCOUNT_ID || undefined });
      const report = await runWatchdog(env.DB, client, env.MAIL_WORKER_NAME);
      writeMetric(env, "watchdog", {
        outcome: report.drifted.length > 0 ? "drift" : "ok",
        reason: `checked=${report.checked} drifted=${report.drifted.length} restored=${report.restored.length} failed=${report.failed.length}`,
        commitMs: timer.stop(),
      });
      // D7: drift is out loud, once a day at most — silent drift is how mail quietly stops.
      if (report.drifted.length > 0) {
        const day = new Date().toISOString().slice(0, 10);
        if ((await getSetting(env.DB, "lastDriftAlertDay")) !== day) {
          ctx.waitUntil(
            sendWatchdogDriftAlert(env, report.drifted)
              .then(async (sent) => {
                if (sent) await setSetting(env.DB, "lastDriftAlertDay", day);
              })
              .catch(() => undefined),
          );
        }
      }

      log.info("watchdog_run", {
        cron: controller.cron,
        checked: report.checked,
        drifted: report.drifted.length,
        restored: report.restored.length,
        failed: report.failed.length,
      });
    } catch (err) {
      writeMetric(env, "watchdog", {
        outcome: "failed",
        reason: "run_error",
        commitMs: timer.stop(),
      });
      log.error("watchdog_run_failed", { error: err instanceof Error ? err.message : "error" });
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * The ingest half of the queue handler. Ack and retry are per message rather than per
 * batch: one unreadable job must not be delivered to every other message in the batch for
 * the rest of its retry budget.
 */
async function consumeIngestBatch(
  batch: MessageBatch<IngestJob>,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  // Read shared settings once per batch instead of repeating on every message.
  let cachedQuiet: ReturnType<typeof parseQuietHours> | undefined;
  let cachedAutoAi: Awaited<ReturnType<typeof resolveAutoTriageAiConfig>> | undefined;
  let batchNotify = false;
  // Screened mail updates open tabs (the Screener count) without a push notification.
  let batchLive = false;
  let batchSendFailed = false;
  const agentStored: string[] = [];

  for (const message of batch.messages) {
    const timer = new Elapsed();
    const traceId = message.body?.traceId;
    try {
      const result = await commitIngest(message.body, env.DB, env.MAIL_BUCKET, env);
      writeMetric(env, "ingest_commit", {
        outcome: result.status,
        verdict: result.status === "stored" ? result.verdict : undefined,
        commitMs: timer.stop(),
      });
      if (result.status === "stored") {
        agentStored.push(result.messageId);
        // A muted alias or sender keeps its mail — only the interruption is withheld, and
        // the choice is read after the commit so it can never affect delivery either.
        const msgRow = await env.DB.prepare(
          `SELECT header_from, screener_state, firewall_hold FROM messages WHERE id = ?1`,
        )
          .bind(result.messageId)
          .first<{ header_from: string | null; screener_state: string | null; firewall_hold: string | null }>();
        // Mail held by the Screener (or blocked) is stored and shown in its tab, but never
        // interrupts: a first-time sender has not earned a buzz on the owner's phone.
        const screened =
          msgRow?.screener_state === "pending" ||
          msgRow?.screener_state === "blocked" ||
          msgRow?.firewall_hold === "held" ||
          msgRow?.firewall_hold === "blocked";
        const muted = await isNotificationMuted(env.DB, {
          aliasId: message.body.aliasId,
          envelopeFrom: message.body.envelopeFrom,
          headerFrom: msgRow?.header_from ?? null,
        });
        if (cachedQuiet === undefined) {
          cachedQuiet = parseQuietHours(await getSetting(env.DB, "quietHours"));
        }
        if (screened) {
          batchLive = true;
          writeMetric(env, "notify", { outcome: "skipped", reason: "screener" });
        } else if (muted) {
          writeMetric(env, "notify", { outcome: "skipped", reason: "muted" });
        } else if (cachedQuiet && isQuietAt(cachedQuiet, new Date())) {
          // Quiet hours (D2): the mail is stored, the interruption waits for the digest.
          await setSetting(env.DB, "quietHoursPending", "1");
          writeMetric(env, "notify", { outcome: "skipped", reason: "quiet_hours" });
        } else {
          batchNotify = true;
        }

        if (result.dsnFailedOutboundId) {
          batchSendFailed = true;
        }

        // Detached System-1 (TypeSafe AI Jev) triage when configured: never blocks delivery ack.
        if (cachedAutoAi === undefined) {
          cachedAutoAi = await resolveAutoTriageAiConfig(env);
        }
        if (cachedAutoAi) {
          const messageId = result.messageId;
          ctx.waitUntil(
            analyzeAndPersistMessageDecision(env, messageId, cachedAutoAi).catch((err) => {
              log.warn("auto_triage_jev_failed", {
                traceId,
                messageId,
                error: err instanceof Error ? err.message : "error",
              });
            }),
          );
        }
      }
      message.ack();
    } catch (err) {
      const delaySeconds = retryDelaySeconds(message.attempts);
      writeMetric(env, "ingest_commit", {
        outcome: "failed",
        reason: "commit_error",
        commitMs: timer.stop(),
      });
      log.error("ingest_commit_failed", {
        traceId,
        messageId: message.body?.messageId,
        aliasId: message.body?.aliasId,
        attempt: message.attempts,
        delaySeconds,
        error: err instanceof Error ? err.message : "error",
      });
      message.retry({ delaySeconds });
      // Detached on purpose: the alert is about the streak, and asking a failing pipeline
      // to also send mail synchronously would put the alert inside the retry it reports on.
      ctx.waitUntil(recordOpsFailure(env, "ingest-commit", err instanceof Error ? err.message : "error"));
    }
  }

  // Coalesce push/websocket nudges once per batch after durable acks.
  if (batchNotify) {
    ctx.waitUntil(
      Promise.allSettled([pushToAll(env, env.DB), notifyNewMail(env)]).then(() => undefined),
    );
  } else if (batchLive) {
    ctx.waitUntil(notifyNewMail(env).catch(() => undefined));
  }
  if (batchSendFailed) {
    ctx.waitUntil(notifySendFailed(env).catch(() => undefined));
  }
  // Agent long-polls, webhooks and the injection verdict: independent of mute and quiet hours,
  // which only withhold interruptions meant for a person.
  if (agentStored.length > 0) {
    ctx.waitUntil(onAgentBatchCommitted(env, agentStored).catch(() => undefined));
  }
}

/** The scheduler's queue: each message is one scheduled_sends row id (B6). */
async function consumeSchedulerBatch(
  batch: MessageBatch<{ id: string }>,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  for (const message of batch.messages) {
    const timer = new Elapsed();
    try {
      const outcome = await processScheduledSend(env, message.body.id);
      writeMetric(env, "scheduled_send", { outcome, commitMs: timer.stop() });
      message.ack();
    } catch (err) {
      const delaySeconds = retryDelaySeconds(message.attempts, 30, 1800);
      writeMetric(env, "scheduled_send", { outcome: "failed", reason: "dispatch_error", commitMs: timer.stop() });
      log.error("scheduled_send_error", {
        id: message.body?.id,
        attempt: message.attempts,
        delaySeconds,
        error: err instanceof Error ? err.message : "error",
      });
      message.retry({ delaySeconds });
      ctx.waitUntil(recordOpsFailure(env, "scheduled-send", err instanceof Error ? err.message : "error"));
    }
  }
}

async function consumeDeliveryBatch(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
  try {
    const tally = await consumeDeliveryEvents(
      batch.messages.map((m) => m.body),
      env,
      env.DB,
    );
    for (const message of batch.messages) message.ack();
    if (tally.failedMessages.length > 0) {
      ctx.waitUntil(notifySendFailed(env).catch(() => undefined));
    }
    return;
  } catch (batchErr) {
    // Isolate per message so one poison/failing event never forces healthy events to retry.
    log.warn("delivery_batch_fallback_per_message", {
      size: batch.messages.length,
      error: batchErr instanceof Error ? batchErr.message : "error",
    });
  }

  let notifyFailed = false;
  let lastError: string | null = null;
  for (const message of batch.messages) {
    try {
      const tally = await consumeDeliveryEvents([message.body], env, env.DB);
      if (tally.failedMessages.length > 0) notifyFailed = true;
      message.ack();
    } catch (err) {
      const delaySeconds = retryDelaySeconds(message.attempts);
      lastError = err instanceof Error ? err.message : "error";
      writeMetric(env, "delivery", { outcome: "failed", reason: "db_error" });
      log.error("delivery_event_failed", {
        attempt: message.attempts,
        delaySeconds,
        error: lastError,
      });
      message.retry({ delaySeconds });
    }
  }
  if (notifyFailed) {
    ctx.waitUntil(notifySendFailed(env).catch(() => undefined));
  }
  if (lastError) {
    ctx.waitUntil(recordOpsFailure(env, "delivery-events", lastError));
  }
}
