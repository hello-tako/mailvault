import type { Env } from "../env";
import { log } from "../lib/logging";
import { wakeDueSnoozedMessages } from "../db/snooze";
import { processScheduledSend } from "../mail/scheduled";

export interface MailTimerParams {
  kind: "scheduled_send" | "snooze_wake";
  targetId: string;
  wakeAt: string;
}

export interface MailTimerStep {
  sleepUntil(name: string, timestamp: Date | number | string): Promise<void>;
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface MailTimerExecutionResult {
  kind: MailTimerParams["kind"];
  targetId: string;
  outcome: string;
}

/**
 * Durable workflow executor shared by Cloudflare Workflows (`MailTimerWorkflow`) and
 * deterministic unit/integration tests. Sleeps durably up to 365 days without holding memory,
 * then executes the scheduled send or snooze wake-up idempotently.
 */
export async function executeMailTimerWorkflow(
  env: Env,
  params: MailTimerParams,
  step: MailTimerStep,
): Promise<MailTimerExecutionResult> {
  const wakeMs = Date.parse(params.wakeAt);
  if (!Number.isNaN(wakeMs) && wakeMs > Date.now()) {
    await step.sleepUntil("wait-until-due", new Date(wakeMs));
  }

  const outcome = await step.do(`dispatch-${params.kind}`, async () => {
    if (params.kind === "scheduled_send") {
      return processScheduledSend(env, params.targetId);
    }
    const { wokenIds } = await wakeDueSnoozedMessages(env, { messageId: params.targetId });
    return wokenIds.includes(params.targetId) ? "woken" : "skipped";
  });

  log.info("mail_timer_workflow_completed", {
    kind: params.kind,
    targetId: params.targetId,
    outcome,
  });

  return {
    kind: params.kind,
    targetId: params.targetId,
    outcome,
  };
}

/**
 * Cloudflare Workflows entrypoint (`class_name = "MailTimerWorkflow"`).
 * Avoids a top-level `cloudflare:workers` import so Node-based Vitest runs stay portable while
 * preserving the exact Cloudflare Workflows runtime `run(event, step)` contract.
 */
export class MailTimerWorkflow {
  protected readonly ctx: unknown;
  protected readonly env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async run(
    event: { payload: MailTimerParams },
    step: MailTimerStep,
  ): Promise<MailTimerExecutionResult> {
    return executeMailTimerWorkflow(this.env, event.payload, step);
  }
}
