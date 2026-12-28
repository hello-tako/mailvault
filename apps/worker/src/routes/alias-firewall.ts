import { Hono } from "hono";
import { z } from "zod";
import {
  FirewallSenderDecisionSchema,
  FirewallUpdateSchema,
  type FirewallBreachCheck,
  type FirewallBurnResult,
  type FirewallSenderDecisionResult,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { badRequest } from "../lib/errors";
import { log } from "../lib/logging";
import {
  burnAndReplace,
  decideLaneSender,
  getAliasFirewall,
  listFirewallSummaries,
  listLeakLanes,
  removeAliasSender,
  unburnAlias,
  undoLaneSender,
  updateAliasFirewall,
} from "../db/alias-firewall";
import { normalizeSiteInput } from "../mail/alias-firewall";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1).max(64) });
const DomainInput = z.object({ domain: z.string().trim().min(3).max(320) });

function site(raw: string): string {
  const s = normalizeSiteInput(raw);
  if (!s) throw badRequest("Not a site domain");
  return s;
}

/**
 * Alias Firewall (Tường lửa alias). Behind the global `/api/*` gate like every data-plane
 * route (owner identity + CSRF on mutations). Every action is reversible and none deletes
 * mail: a burned alias can be restored, a lane decision undone.
 */
export const aliasFirewallRoute = new Hono<AppEnv>()
  .get("/api/firewall/aliases", async (c) => c.json({ items: await listFirewallSummaries(c.env.DB) }))

  .get("/api/firewall/lanes", async (c) => c.json(await listLeakLanes(c.env.DB)))

  .get("/api/firewall/aliases/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    return c.json(await getAliasFirewall(c.env.DB, id));
  })

  .put("/api/firewall/aliases/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, FirewallUpdateSchema);
    const madeFor =
      body.madeFor === undefined ? undefined : body.madeFor === null || body.madeFor === "" ? null : site(body.madeFor);
    await updateAliasFirewall(c.env.DB, id, {
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(madeFor !== undefined ? { madeFor } : {}),
    });
    log.info("alias_firewall_updated", { actor: actorOf(c).email, enabled: body.enabled, madeFor: madeFor !== undefined });
    return c.json(await getAliasFirewall(c.env.DB, id));
  })

  .post("/api/firewall/aliases/:id/senders", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, FirewallSenderDecisionSchema);
    const res = await decideLaneSender(c.env.DB, id, site(body.domain), body.decision);
    log.info("alias_firewall_lane_decided", { actor: actorOf(c).email, decision: body.decision, moved: res.moved });
    return c.json(res satisfies FirewallSenderDecisionResult);
  })

  .post("/api/firewall/aliases/:id/senders/undo", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, DomainInput);
    const res = await undoLaneSender(c.env.DB, id, site(body.domain));
    log.info("alias_firewall_lane_undone", { actor: actorOf(c).email, moved: res.moved });
    return c.json(res satisfies FirewallSenderDecisionResult);
  })

  .post("/api/firewall/aliases/:id/senders/remove", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, DomainInput);
    const removed = await removeAliasSender(c.env.DB, id, site(body.domain));
    return c.json({ removed });
  })

  .post("/api/firewall/aliases/:id/burn", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const res = await burnAndReplace(c.env.DB, id);
    log.info("alias_firewall_burned", { actor: actorOf(c).email, sites: res.sitesToUpdate.length, held: res.held });
    return c.json(res satisfies FirewallBurnResult);
  })

  .post("/api/firewall/aliases/:id/unburn", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const res = await unburnAlias(c.env.DB, id);
    log.info("alias_firewall_unburned", { actor: actorOf(c).email, restored: res.restored });
    return c.json(res);
  })

  /**
   * Have I Been Pwned: a stub. Turning it on needs an API key and a budget the owner has
   * not approved yet, so it answers "not configured" and never calls out.
   */
  .get("/api/firewall/aliases/:id/breaches", async (c) => {
    IdParam.parse({ id: c.req.param("id") });
    return c.json({ status: "not_configured", provider: "hibp", breaches: [] } satisfies FirewallBreachCheck);
  });
