import { Hono } from "hono";
import { z } from "zod";
import { UpdateContactInputSchema, UpsertContactInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { deleteContact, listContacts, updateContact, upsertContact } from "../db/contacts";
import { actorOf, asApiError, readJson } from "./_helpers";
import { log } from "../lib/logging";

const IdParam = z.object({ id: z.string().min(1) });

/** The owner's kept addresses & VIP Contacts Hub (B10 + Phase 4). */
export const contactsRoute = new Hono<AppEnv>()
  .get("/api/contacts", async (c) => {
    try {
      const q = c.req.query("q") || undefined;
      const vipOnly = ["1", "true"].includes((c.req.query("vip") ?? "").toLowerCase());
      return c.json({ items: await listContacts(c.env.DB, q, { vipOnly }) });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .post("/api/contacts", async (c) => {
    const body = await readJson(c, UpsertContactInputSchema);
    const contact = await upsertContact(c.env.DB, body);
    log.info("contact_saved", { actor: actorOf(c).email, address: contact.address, vip: contact.isVip });
    return c.json(contact, 201);
  })
  .patch("/api/contacts/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const patch = await readJson(c, UpdateContactInputSchema);
    const updated = await updateContact(c.env.DB, id, patch);
    log.info("contact_updated", { actor: actorOf(c).email, contactId: id, vip: updated.isVip });
    return c.json(updated);
  })
  .delete("/api/contacts/:id", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const removed = await deleteContact(c.env.DB, id);
    return c.json({ removed });
  });
