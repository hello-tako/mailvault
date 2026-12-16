import { Hono } from "hono";
import { z } from "zod";
import {
  BulkLabelInputSchema,
  CreateLabelInputSchema,
  MessageLabelsPatchSchema,
  UpdateLabelInputSchema,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  bulkModifyLabel,
  createLabel,
  deleteLabel,
  listLabels,
  patchMessageLabels,
  updateLabel,
} from "../db/labels";
import { notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

export const labelsRoute = new Hono<AppEnv>()
  .get("/api/labels", async (c) => {
    return c.json({ items: await listLabels(c.env.DB) });
  })

  .post("/api/labels", async (c) => {
    const input = await readJson(c, CreateLabelInputSchema);
    const created = await createLabel(c.env.DB, input);
    log.info("label_created", { actor: actorOf(c).email, labelId: created.id });
    return c.json(created, 201);
  })

  .patch("/api/labels/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const patch = await readJson(c, UpdateLabelInputSchema);
    const updated = await updateLabel(c.env.DB, id, patch);
    return c.json(updated);
  })

  .delete("/api/labels/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const removed = await deleteLabel(c.env.DB, id);
    if (!removed) throw notFound("Label not found");
    log.info("label_deleted", { actor: actorOf(c).email, labelId: id });
    return c.json({ removed });
  })

  .patch("/api/messages/:id/labels", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const patch = await readJson(c, MessageLabelsPatchSchema);
    const labels = await patchMessageLabels(c.env.DB, id, patch);
    return c.json({ messageId: id, labels });
  })

  .put("/api/messages/:id/labels", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const patch = await readJson(c, MessageLabelsPatchSchema);
    const labels = await patchMessageLabels(c.env.DB, id, patch);
    return c.json({ messageId: id, labels });
  })

  .post("/api/messages/bulk/labels", async (c) => {
    const input = await readJson(c, BulkLabelInputSchema);
    const result = await bulkModifyLabel(c.env.DB, input);
    return c.json(result);
  });
