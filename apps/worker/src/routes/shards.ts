import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner } from "../auth";
import { ensureWorkspaceForActor } from "../db/saas";
import { AppError, forbidden } from "../lib/errors";
import { getWorkspaceShardStatus, syncWorkspaceMailboxShard } from "../storage/mailbox-shard";
import { actorOf } from "./_helpers";

/** Phase 5: SQLite Durable Object per-mailbox 10 GB Sharding management endpoints. */
export const shardsRoute = new Hono<AppEnv>()
  .get("/api/shards/status", async (c) => {
    const actor = actorOf(c);
    if (!isDataPlaneOwner(c.env, actor)) {
      return c.json({
        bindingAvailable: Boolean(c.env.MAILBOX_SHARD),
        shard: null,
        d1Stats: { messageCount: 0, bytesEstimated: 0 },
      });
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    return c.json(await getWorkspaceShardStatus(c.env, ws.id, actor.email));
  })

  .post("/api/shards/migrate", async (c) => {
    const actor = actorOf(c);
    if (!isDataPlaneOwner(c.env, actor)) {
      throw forbidden("Mailbox SQLite sharding runs inside your dedicated BYOC Cloudflare account.");
    }
    if (!c.env.MAILBOX_SHARD) {
      throw new AppError(
        503,
        "SHARDING_NOT_BOUND",
        "MAILBOX_SHARD Durable Object binding is not enabled on this deployment.",
      );
    }
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const outcome = await syncWorkspaceMailboxShard(c.env, ws.id, actor.email);
    return c.json(outcome, 200);
  });
