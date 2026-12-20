import { grantIsValid } from "../db/security";
import { forbidden } from "../lib/errors";
import { log } from "../lib/logging";

/** Operations that require proof of a recent passkey assertion. */
export type IrreversibleOperation =
  | "message.delete"
  | "message.bulk-delete"
  | "message.empty-trash"
  | "alias.purge"
  | "domain.forget"
  | "provision.mx-takeover"
  | "provision.catch-all-takeover"
  | "semantic.purge"
  | "dmarc.takeover"
  | "provision.spf-merge"
  | "auth-policy.weaken"
  | "passkey.remove"
  | "passkey.enroll"
  | "fleet.publish"
  | "fleet.rollout";

export const STEP_UP_HEADER = "x-mailvault-stepup";

export interface StepUpContext {
  actorEmail?: string;
  sessionId?: string | null;
}

/** Shared server policy for handlers that cannot be undone. */
export async function requireIrreversibleStepUp(
  db: D1Database,
  token: string | undefined,
  operation: IrreversibleOperation,
  ctx?: StepUpContext,
): Promise<void> {
  if (
    await grantIsValid(db, token, {
      actorEmail: ctx?.actorEmail,
      sessionId: ctx && "sessionId" in ctx ? ctx.sessionId : undefined,
      operation,
    })
  ) {
    return;
  }
  log.warn("step_up_required", { operation });
  throw forbidden("Unlock with your passkey first", { stepUpRequired: true });
}
