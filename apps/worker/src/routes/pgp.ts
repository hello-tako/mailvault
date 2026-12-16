import { Hono } from "hono";
import { z } from "zod";
import { UploadPgpKeyInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { deletePgpKey, listPgpKeys, lookupPublicPgpKey, savePgpKey } from "../db/pgp";
import { ensureWorkspaceForActor } from "../db/saas";
import { badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

/** Phase 6: Zero-Knowledge OpenPGP / Armored E2E Keyring API. */
export const pgpRoute = new Hono<AppEnv>()
  .get("/api/pgp/keys", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    return c.json({ items: await listPgpKeys(c.env.DB, ws.id, actor.email) });
  })

  .post("/api/pgp/keys", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const input = await readJson(c, UploadPgpKeyInputSchema);
    const saved = await savePgpKey(c.env.DB, ws.id, actor.email, input);
    log.info("pgp_key_saved", { workspaceId: ws.id, fingerprint: saved.fingerprint });
    return c.json(saved, 201);
  })

  .get("/api/pgp/lookup", async (c) => {
    const email = c.req.query("email")?.trim();
    if (!email) throw badRequest("email query parameter is required.");
    const key = await lookupPublicPgpKey(c.env.DB, email);
    return c.json({ key });
  })

  .delete("/api/pgp/keys/:id", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const removed = await deletePgpKey(c.env.DB, ws.id, id, actor.email);
    if (!removed) throw notFound("PGP key not found");
    return c.json({ removed });
  });
