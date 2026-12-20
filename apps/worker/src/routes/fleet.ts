import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import {
  FleetDeployInputSchema,
  FleetRolloutInputSchema,
  FleetRotateKeyInputSchema,
  PublishFleetReleaseInputSchema,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner } from "../auth";
import { ensureWorkspaceForActor } from "../db/saas";
import { AppError, badRequest, forbidden } from "../lib/errors";
import { assertFeatureEntitlement } from "../saas/entitlements";
import {
  checkFleetNodeHealth,
  deployWorkerBundleToCustomer,
  getWorkspaceFleetNode,
  listFleetNodes,
  listFleetReleases,
  publishFleetRelease,
  rotateFleetNodeAccessKey,
  runRollingFleetUpgrade,
} from "../saas/fleet";
import { listPasskeys } from "../db/security";
import { STEP_UP_HEADER, requireIrreversibleStepUp } from "../security/irreversible";
import { actorOf, readJson } from "./_helpers";

async function requireFleetStepUpIfEnrolled(
  c: Context<AppEnv>,
  operation: "fleet.publish" | "fleet.rollout",
): Promise<void> {
  const enrolled = await listPasskeys(c.env.DB);
  if (enrolled.length === 0) return;
  const actor = actorOf(c);
  await requireIrreversibleStepUp(c.env.DB, c.req.header(STEP_UP_HEADER), operation, {
    actorEmail: actor.email,
    sessionId: actor.sessionId ?? null,
  });
}

async function readOptionalJson<T extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: T,
  maxBytes = 64 * 1024,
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
  if (text.trim()) {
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

async function handleFleetStatus(c: Context<AppEnv>) {
  const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
  const [node, releases, nodes] = await Promise.all([
    getWorkspaceFleetNode(c.env.DB, ws.id),
    listFleetReleases(c.env.DB),
    isPlatformOperator(c) ? listFleetNodes(c.env.DB, 50) : Promise.resolve([]),
  ]);
  return c.json({ node, releases, fleetNodes: nodes });
}

async function handleFleetHealth(c: Context<AppEnv>) {
  const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
  return c.json(await checkFleetNodeHealth(c.env, ws.id));
}

async function handleFleetDeploy(c: Context<AppEnv>) {
  const actor = actorOf(c);
  const ws = await requireOwnerOrAdmin(c);
  const input = await readJson(c, FleetDeployInputSchema);
  const existingNode = await getWorkspaceFleetNode(c.env.DB, ws.id);
  // Enforce entitlement whenever pinning a version OR upgrading an already-deployed node.
  if (input.version || existingNode?.currentVersion) {
    await assertFeatureEntitlement(c.env, ws.id, actor, "byocFleetAutoUpdate");
  }
  const report = await deployWorkerBundleToCustomer(c.env, ws.id, {
    ...input,
    isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
  });
  return c.json(report, 200);
}

async function handleFleetRotateKey(c: Context<AppEnv>) {
  const actor = actorOf(c);
  const ws = await requireOwnerOrAdmin(c);
  const input = await readOptionalJson(c, FleetRotateKeyInputSchema);
  const report = await rotateFleetNodeAccessKey(c.env, ws.id, {
    ...input,
    isDataPlaneOwner: isDataPlaneOwner(c.env, actor),
  });
  return c.json(report, 200);
}

/** Phase 5: BYOC Worker Bundle Uploader, Node Health, Key Rotation & Rolling Fleet Auto-Updater routes. */
export const fleetRoute = new Hono<AppEnv>()
  .get("/api/fleet/status", handleFleetStatus)
  .get("/api/saas/fleet/status", handleFleetStatus)

  .get("/api/fleet/health", handleFleetHealth)
  .get("/api/saas/fleet/health", handleFleetHealth)

  .post("/api/fleet/releases", async (c) => {
    requirePlatformOperator(c);
    await requireOwnerOrAdmin(c);
    await requireFleetStepUpIfEnrolled(c, "fleet.publish");
    const input = await readJson(c, PublishFleetReleaseInputSchema, 6 * 1024 * 1024);
    const release = await publishFleetRelease(c.env, input);
    return c.json(release, 201);
  })

  .post("/api/fleet/deploy", handleFleetDeploy)
  .post("/api/saas/fleet/deploy", handleFleetDeploy)

  .post("/api/fleet/rotate-key", handleFleetRotateKey)
  .post("/api/saas/fleet/rotate-key", handleFleetRotateKey)

  .post("/api/fleet/rollout", async (c) => {
    requirePlatformOperator(c);
    await requireOwnerOrAdmin(c);
    await requireFleetStepUpIfEnrolled(c, "fleet.rollout");
    const input = await readJson(c, FleetRolloutInputSchema);
    const report = await runRollingFleetUpgrade(c.env, input, fetch, actorOf(c).email);
    return c.json(report, 200);
  });
