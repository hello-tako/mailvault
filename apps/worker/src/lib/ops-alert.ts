import type { Env } from "../env";
import { allowedEmails, authEmailFrom } from "../env";
import { getSetting, setSetting } from "../db/settings";
import { renderTransactionalEmail } from "../mail/templates";
import { log, safeErrorMessage } from "./logging";
import { writeMetric } from "./metrics";

/**
 * Operational failure alerts — the pipeline telling the owner it is losing.
 *
 * The queue consumers already retry and dead-letter; what they cannot do is make anybody
 * look at the dead letter. This watches the failure streak itself: a few failures inside
 * an hour means the D1 commit path (or the delivery-event path) is genuinely broken, and
 * one email says so. It is sent through this app's own `send_email` binding, so the alert
 * path is the same one the owner already trusts for mail — no second service to run, and
 * no credentials beyond the ones the Worker already holds.
 *
 * The streak lives in `app_settings` as one JSON blob per pipeline, so a failure costs one
 * read and one write — failures are rare, and the code that is failing must not be asked
 * to do more work while it fails.
 */
export type OpsAlertKind =
  | "ingest-commit"
  | "delivery-events"
  | "scheduled-send"
  | "billing-review"
  | "send-unknown"
  | "queue-backlog"
  | "cost-guardrail"
  | "bounce-rate";

/** Failures inside this window count as one streak; an older one starts fresh. */
const ALERT_WINDOW_MS = 60 * 60_000;
/** This many failures in a window means "broken", not "hiccup". */
const ALERT_THRESHOLD = 3;
/** At most one alert mail per pipeline per day: a broken inbox must not become a spammer. */
const ALERT_COOLDOWN_MS = 24 * 60 * 60_000;

export interface AlertState {
  count: number;
  firstAt: string;
  lastSentAt: string | null;
}

const KIND_LABEL: Record<OpsAlertKind, string> = {
  "ingest-commit": "incoming mail could not be committed",
  "delivery-events": "delivery events could not be recorded",
  "scheduled-send": "scheduled sends could not be dispatched",
  "billing-review": "payment review required",
  "send-unknown": "outbound result unknown",
  "queue-backlog": "queue or job backlog exceeded threshold",
  "cost-guardrail": "Cloudflare usage approaching configured budget",
  "bounce-rate": "outbound bounce or complaint rate exceeded threshold",
};

function stateKey(kind: OpsAlertKind): string {
  return `opsAlert:${kind}`;
}

async function readState(db: D1Database, kind: OpsAlertKind): Promise<AlertState | null> {
  const raw = await getSetting(db, stateKey(kind));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AlertState>;
    if (typeof parsed.count !== "number" || typeof parsed.firstAt !== "string") return null;
    return { count: parsed.count, firstAt: parsed.firstAt, lastSentAt: typeof parsed.lastSentAt === "string" ? parsed.lastSentAt : null };
  } catch {
    return null;
  }
}

/**
 * The whole decision, as a pure function of the previous state and the clock — the part
 * worth testing, separated from the D1 and the email that only carry it out.
 */
export function nextAlertState(prev: AlertState | null, nowMs: number): { state: AlertState; shouldAlert: boolean } {
  const now = new Date(nowMs).toISOString();
  if (!prev || nowMs - Date.parse(prev.firstAt) > ALERT_WINDOW_MS) {
    return { state: { count: 1, firstAt: now, lastSentAt: prev?.lastSentAt ?? null }, shouldAlert: false };
  }
  const count = prev.count + 1;
  const cooled = !prev.lastSentAt || nowMs - Date.parse(prev.lastSentAt) > ALERT_COOLDOWN_MS;
  const shouldAlert = count >= ALERT_THRESHOLD && cooled;
  return { state: { count, firstAt: prev.firstAt, lastSentAt: shouldAlert ? now : prev.lastSentAt }, shouldAlert };
}

/** An address the alert can leave from: the first active alias of a sending-enabled domain. */
async function alertSender(db: D1Database): Promise<{ address: string; via: string | null } | null> {
  const row = await db
    .prepare(
      `SELECT a.address AS address, d.sending_via AS via
       FROM aliases a JOIN domains d ON d.id = a.domain_id
       WHERE a.status = 'ACTIVE' AND d.sending_status = 'ENABLED'
       ORDER BY a.created_at ASC LIMIT 1`,
    )
    .first<{ address: string; via: string | null }>();
  return row ? { address: row.address, via: row.via } : null;
}

async function postOpsWebhook(
  env: Env,
  payload: { kind: OpsAlertKind | "watchdog-drift"; subject: string; text: string },
): Promise<boolean> {
  const url = env.OPS_ALERT_WEBHOOK_URL?.trim();
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const res = await fetch(parsed.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "mailvault",
        kind: payload.kind,
        subject: payload.subject,
        text: `${payload.subject}\n${payload.text}`,
        content: `${payload.subject}\n${payload.text}`,
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Send the alert mail. The body names where to look, not what failed in detail: `detail`
 * is an error message from the pipeline (never mail content), and it is kept to one line.
 */
async function sendAlert(env: Env, kind: OpsAlertKind, state: AlertState, detail: string): Promise<boolean> {
  const safeDetail = safeErrorMessage(detail).slice(0, 200);
  const subject = `[MailVault] ${state.count} failures: ${KIND_LABEL[kind]}`;
  const text = [
    `${state.count} failures in the last hour, first at ${state.firstAt}.`,
    "",
    `Pipeline: ${kind}`,
    `Last error: ${safeDetail}`,
    "",
    "Jobs that exhausted their retries are parked in the matching dead-letter queue",
    "(mail-ingest-dlq / mail-send-scheduler-dlq / mail-delivery-events-dlq) with their R2 objects untouched —",
    "see docs/OPS-RUNBOOK.md for inspection and replay steps.",
  ].join("\n");
  const html = renderTransactionalEmail({
    badge: "Operations Alert",
    tone: "danger",
    preheader: `${state.count} failures on ${kind}`,
    heading: `${state.count} failures: ${KIND_LABEL[kind]}`,
    bodyLines: [
      `MailVault recorded ${state.count} failure(s) inside the last hour (first seen ${state.firstAt}).`,
      "Jobs that exhaust their retries stay safely parked in their dead-letter queue with R2 objects untouched.",
    ],
    metaRows: [
      { label: "Pipeline", value: kind },
      { label: "Failures (1h)", value: String(state.count) },
      { label: "Last error", value: safeDetail },
    ],
    footnote: "See docs/OPS-RUNBOOK.md for dead-letter inspection, replay, and recovery procedures.",
  });

  const webhookSent = await postOpsWebhook(env, { kind, subject, text });
  const to = allowedEmails(env)[0];
  if (!to || !env.EMAIL) return webhookSent;
  const sender = await alertSender(env.DB);
  if (!sender) return webhookSent;

  // The same sending-name rule as a compose: when the domain leaves through one of its own
  // subdomains, the local part carries over and answers come back to the alias itself.
  const local = sender.address.split("@")[0] ?? "";
  const from = sender.via && local ? `${local}@${sender.via}` : sender.address;

  await env.EMAIL.send({ from, to: [to], subject, text, html, ...(sender.via ? { replyTo: sender.address } : {}) });
  return true;
}

/**
 * Record one failure. Call this detached (ctx.waitUntil) from a consumer's catch path:
 * alerting must never add a failure mode to a pipeline that is already failing.
 */
export async function recordOpsFailure(env: Env, kind: OpsAlertKind, detail: string): Promise<void> {
  try {
    const prev = await readState(env.DB, kind);
    const { state, shouldAlert } = nextAlertState(prev, Date.now());
    let sent = false;
    if (shouldAlert) {
      sent = await sendAlert(env, kind, state, detail);
      writeMetric(env, "ops_alert", { outcome: sent ? "ok" : "skipped", reason: sent ? undefined : "cannot-send" });
    }
    const persisted: AlertState = shouldAlert && !sent ? { ...state, lastSentAt: prev?.lastSentAt ?? null } : state;
    await setSetting(env.DB, stateKey(kind), JSON.stringify(persisted));
    if (shouldAlert) log.warn("ops_alert_sent", { kind, count: state.count, delivered: sent });
  } catch (err) {
    // The pipeline already logged its own failure; this only says the page could not go out.
    // Attempt the out-of-band webhook even when D1 is unavailable so total D1 outages still page.
    await postOpsWebhook(env, {
      kind,
      subject: `[MailVault] Pipeline alert (D1 unavailable): ${kind}`,
      text: safeErrorMessage(detail).slice(0, 200),
    }).catch(() => false);
    writeMetric(env, "ops_alert", { outcome: "failed", reason: "alert_error" });
    log.warn("ops_alert_failed", { kind, error: err instanceof Error ? err.message : "error" });
  }
}

/** Read current persisted operational alert streaks (used by `GET /api/ops/status`). */
export async function listOpsAlertStates(db: D1Database): Promise<Record<OpsAlertKind, AlertState | null>> {
  const kinds: OpsAlertKind[] = [
    "ingest-commit",
    "delivery-events",
    "scheduled-send",
    "billing-review",
    "send-unknown",
    "queue-backlog",
    "cost-guardrail",
    "bounce-rate",
  ];
  const entries = await Promise.all(kinds.map(async (k) => [k, await readState(db, k).catch(() => null)] as const));
  return Object.fromEntries(entries) as Record<OpsAlertKind, AlertState | null>;
}

/** Send a cooldown-protected (once per 24h) threshold alert for backlog, bounce rate, or cost guardrails. */
export async function sendOpsThresholdAlert(
  env: Env,
  kind: "billing-review" | "send-unknown" | "queue-backlog" | "cost-guardrail" | "bounce-rate",
  opts: { severity: "warning" | "danger"; subject: string; summaryLines: string[]; metaRows: Array<{ label: string; value: string }> },
): Promise<boolean> {
  try {
    const nowMs = Date.now();
    const prev = await readState(env.DB, kind);
    const cooled = !prev?.lastSentAt || nowMs - Date.parse(prev.lastSentAt) > ALERT_COOLDOWN_MS;
    if (!cooled) return false;

    const text = [
      ...opts.summaryLines,
      "",
      ...opts.metaRows.map((r) => `${r.label}: ${r.value}`),
    ].join("\n");
    const html = renderTransactionalEmail({
      badge: "Operations Guardrail",
      tone: opts.severity,
      heading: opts.subject,
      bodyLines: opts.summaryLines,
      metaRows: opts.metaRows,
      footnote: "Cooldown: at most one alert per guardrail category every 24 hours. See docs/OPS-RUNBOOK.md.",
    });

    const webhookSent = await postOpsWebhook(env, { kind, subject: opts.subject, text });
    let emailSent = false;
    const to = allowedEmails(env)[0];
    if (to && env.EMAIL) {
      const sender = await alertSender(env.DB);
      const from = sender
        ? sender.via
          ? `${sender.address.split("@")[0]}@${sender.via}`
          : sender.address
        : env.AUTH_EMAIL_FROM?.trim()
          ? authEmailFrom(env)
          : null;
      if (from) {
        await env.EMAIL.send({
          from,
          to: [to],
          subject: opts.subject,
          text,
          html,
          ...(sender?.via ? { replyTo: sender.address } : {}),
        });
        emailSent = true;
      }
    }
    const delivered = webhookSent || emailSent;
    if (delivered) {
      const now = new Date(nowMs).toISOString();
      await setSetting(env.DB, stateKey(kind), JSON.stringify({ count: (prev?.count ?? 0) + 1, firstAt: now, lastSentAt: now }));
      writeMetric(env, "ops_alert", { outcome: "ok", reason: kind });
    }
    return delivered;
  } catch (err) {
    log.warn("ops_threshold_alert_failed", { kind, error: err instanceof Error ? err.message : "error" });
    return false;
  }
}

/**
 * Send an immediate alert when the hourly DNS/Routing watchdog detects drifted domains.
 * Unlike queue retry streaks, drift happens on a daily cadence and must notify immediately.
 */
export async function sendWatchdogDriftAlert(env: Env, drifted: string[]): Promise<boolean> {
  if (drifted.length === 0) return false;
  try {
    const to = allowedEmails(env)[0];
    if (!to || !env.EMAIL) return false;
    const sender = await alertSender(env.DB);
    if (!sender) return false;
    const local = sender.address.split("@")[0] ?? "";
    const from = sender.via && local ? `${local}@${sender.via}` : sender.address;
    const subject = `[MailVault] Delivery drift detected on ${drifted.length} domain(s)`;
    const text = [
      "MailVault's hourly delivery watchdog detected configuration drift on:",
      "",
      ...drifted.map((d) => `- ${d}`),
      "",
      "Open MailVault -> Domains / Setup to inspect MX records and catch-all routing.",
    ].join("\n");
    await env.EMAIL.send({
      from,
      to: [to],
      subject,
      text,
      ...(sender.via ? { replyTo: sender.address } : {}),
    });
    writeMetric(env, "ops_alert", { outcome: "ok", reason: "watchdog-drift" });
    return true;
  } catch (err) {
    writeMetric(env, "ops_alert", { outcome: "failed", reason: "watchdog_drift_alert_error" });
    log.warn("watchdog_drift_alert_failed", { error: err instanceof Error ? err.message : "error" });
    return false;
  }
}
