import { Hono } from "hono";
import { z } from "zod";
import { CreateMailTemplateInputSchema, UpdateMailTemplateInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  createMailTemplate,
  deleteMailTemplate,
  listMailTemplates,
  updateMailTemplate,
} from "../db/templates";
import { notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

/** Phase 4: Canned Email Templates for the Rich WYSIWYG Composer. */
export const templatesRoute = new Hono<AppEnv>()
  .get("/api/templates", async (c) => {
    return c.json({ items: await listMailTemplates(c.env.DB) });
  })
  .post("/api/templates", async (c) => {
    const input = await readJson(c, CreateMailTemplateInputSchema);
    const created = await createMailTemplate(c.env.DB, input);
    log.info("mail_template_created", { actor: actorOf(c).email, templateId: created.id });
    return c.json(created, 201);
  })
  .patch("/api/templates/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const patch = await readJson(c, UpdateMailTemplateInputSchema);
    const updated = await updateMailTemplate(c.env.DB, id, patch);
    return c.json(updated);
  })
  .delete("/api/templates/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const removed = await deleteMailTemplate(c.env.DB, id);
    if (!removed) throw notFound("Template not found");
    log.info("mail_template_deleted", { actor: actorOf(c).email, templateId: id });
    return c.json({ removed });
  });
