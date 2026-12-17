import { Hono } from "hono";
import type { Context } from "hono";
import {
  FleetDeployInputSchema,
  FleetRolloutInputSchema,
  PublishFleetReleaseInputSchema,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner } from "../auth";
import { ensureWorkspaceForActor } from "../db/saas";
import { forbidden } from "../lib/errors";
import { assertFeatureEntitlement } from "../saas/entitlements";
import {
  deployWorkerBundleToCustomer,
  getWorkspaceFleetNode,
  listFleetNodes,
  listFleetReleases,
  publishFleetRelease,
  runRollingFleetUpgrade,
} from "../saas/fleet";
import { actorOf, readJson } from "./_helpers";

async function requireOwnerOrAdmin(c: Context<AppEnv>) {
  const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
  if (ws.role !== "owner" && ws.role !== "admin") {
    throw forbidden("Workspace owner or admin role is required for fleet operations.");
  }
  return ws;
}

function isPlatformOperator(c: Context<AppEnv>): boolean {
  const actor = actorOf(c);
  // Only platform operators (Cloudflare Access, dev bypass, or ALLOWED_EMAILS owners) may
  // publish global releases, view all customer fleet nodes, or trigger cross-tenant rollouts.
  return isDataPlaneOwner(c.env, actor);
}

function requirePlatformOperator(c: Context<AppEnv>): void {
  if (!isPlatformOperator(c)) {
    throw forbidden("Platform operator authorization is required for global fleet control.");
  }
}

/** Phase 5: BYOC Worker Bundle Uploader & Rolling Fleet Auto-Updater routes. */
export const fleetRoute = new Hono<AppEnv>()
  .get("/api/fleet/status", async (c) => {
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const [node, releases, nodes] = await Promise.all([
      getWorkspaceFleetNode(c.env.DB, ws.id),
      listFleetReleases(c.env.DB),
      isPlatformOperator(c) ? listFleetNodes(c.env.DB, 50) : Promise.resolve([]),
    ]);
    return c.json({ node, releases, fleetNodes: nodes });
  })

  .post("/api/fleet/releases", async (c) => {
    requirePlatformOperator(c);
    await requireOwnerOrAdmin(c);
    const input = await readJson(c, PublishFleetReleaseInputSchema, 6 * 1024 * 1024);
    const release = await publishFleetRelease(c.env, input);
    return c.json(release, 201);
  })

  .post("/api/fleet/deploy", async (c) => {
    const actor = actorOf(c);
    const ws = await requireOwnerOrAdmin(c);
    const input = await readJson(c, FleetDeployInputSchema);
    if (input.version) {
      await assertFeatureEntitlement(c.env, ws.id, actor, "byocFleetAutoUpdate");
    }
    const report = await deployWorkerBundleToCustomer(c.env, ws.id, {
      ...input,
      isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
    });
    return c.json(report, 200);
  })

  .post("/api/fleet/rollout", async (c) => {
    requirePlatformOperator(c);
    await requireOwnerOrAdmin(c);
    const input = await readJson(c, FleetRolloutInputSchema);
    const report = await runRollingFleetUpgrade(c.env, input);
    return c.json(report, 200);
  });
