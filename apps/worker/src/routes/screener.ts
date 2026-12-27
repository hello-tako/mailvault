import { Hono } from "hono";
import { z } from "zod";
import {
  ScreenerDecideInputSchema,
  ScreenerSettingsInputSchema,
  SenderDecisionScopeSchema,
  type ScreenerDecideResult,
  type ScreenerSettingsResult,
  type ScreenerUndoResult,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { badRequest } from "../lib/errors";
import { log } from "../lib/logging";
import {
  decideSender,
  listDecisions,
  listScreener,
  screenerEnabled,
  setScreenerEnabled,
  undoDecision,
} from "../db/screener";
import {
  isPublicMailDomain,
  normalizeDecisionDomain,
  senderAddressOf,
  senderDomainOfAddress,
} from "../mail/screener";
import { actorOf, readJson } from "./_helpers";

const UndoInputSchema = z.union([
  z.object({ id: z.string().min(1).max(64) }),
  z.object({ sender: z.string().trim().min(3).max(320), scope: SenderDecisionScopeSchema.default("address") }),
]);

/** The value a decision is stored under: the address itself, or its (non-public) domain. */
function decisionValue(raw: string, scope: "address" | "domain"): string {
  if (scope === "address") {
    const address = senderAddressOf(raw);
    if (!address) throw badRequest("Not a sender address");
    return address;
  }
  const domain = normalizeDecisionDomain(raw.includes("@") ? senderDomainOfAddress(raw) : raw);
  if (!domain) throw badRequest("Not a sender domain");
  if (isPublicMailDomain(domain)) {
    throw badRequest("A whole public mail provider cannot be allowed or blocked; decide per address");
  }
  return domain;
}

/**
 * The Screener (Sàng lọc): first-time senders wait here until the owner allows or blocks
 * them. Every decision is reversible; a block moves mail to Trash, never deletes it.
 */
export const screenerRoute = new Hono<AppEnv>()
  .get("/api/screener", async (c) => c.json(await listScreener(c.env.DB)))

  .post("/api/screener/decide", async (c) => {
    const body = await readJson(c, ScreenerDecideInputSchema);
    const value = decisionValue(body.sender, body.scope);
    const res = await decideSender(c.env.DB, { scope: body.scope, value, decision: body.decision });
    log.info("screener_decided", {
      actor: actorOf(c).email,
      scope: body.scope,
      decision: body.decision,
      moved: res.moved,
    });
    return c.json(res satisfies ScreenerDecideResult);
  })

  .post("/api/screener/undo", async (c) => {
    const body = await readJson(c, UndoInputSchema);
    const res =
      "id" in body
        ? await undoDecision(c.env.DB, { id: body.id })
        : await undoDecision(c.env.DB, { scope: body.scope, value: decisionValue(body.sender, body.scope) });
    log.info("screener_undone", { actor: actorOf(c).email, removed: res.removed, returned: res.returned });
    return c.json(res satisfies ScreenerUndoResult);
  })

  .get("/api/screener/decisions", async (c) =>
    c.json({ enabled: await screenerEnabled(c.env.DB), items: await listDecisions(c.env.DB) }),
  )

  .put("/api/screener/settings", async (c) => {
    const body = await readJson(c, ScreenerSettingsInputSchema);
    const res = await setScreenerEnabled(c.env.DB, body.enabled);
    log.info("screener_toggled", { actor: actorOf(c).email, enabled: res.enabled, released: res.released });
    return c.json(res satisfies ScreenerSettingsResult);
  });
