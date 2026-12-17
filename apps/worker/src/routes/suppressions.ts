import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import {
  listSuppressions,
  removeSuppression,
  upsertSuppression,
  type SuppressionReason,
} from "../db/suppressions";
import { getDomainById, getDomainByZoneId } from "../db/domains";
import { badRequest, notFound } from "../lib/errors";
import { log, redactEmailForLog } from "../lib/logging";
import { assessEmailAuthAlignment } from "../mail/deliverability";
import { actorOf, asApiError, cfClient, parseQuery, readJson } from "./_helpers";

const ReasonEnum = z.enum(["BOUNCE_HARD", "COMPLAINT", "SUPPRESSED", "MANUAL"]);

const ListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  reason: ReasonEnum.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

const AddSuppressionSchema = z.object({
  address: z.string().trim().email().max(320),
  reason: ReasonEnum.default("MANUAL"),
  detail: z.string().trim().max(300).optional(),
});

const IdParam = z.object({ id: z.string().min(1).max(128) });

/**
 * Owner-only suppression list management and read-only SPF/DKIM/DMARC deliverability diagnostics.
 * Automatically protected by the data-plane owner gate in `app.ts`.
 */
export const suppressionsRoute = new Hono<AppEnv>()
  .get("/api/suppressions", async (c) => {
    const { q, reason, limit, offset } = parseQuery(c, ListQuerySchema);
    const result = await listSuppressions(c.env.DB, {
      query: q,
      reason: reason as SuppressionReason | undefined,
      limit,
      offset,
    });
    return c.json(result);
  })

  .post("/api/suppressions", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c, AddSuppressionSchema);
    const entry = await upsertSuppression(c.env.DB, {
      address: body.address,
      reason: body.reason,
      source: "ADMIN",
      detail: body.detail ?? "Added manually by operator",
      createdBy: actor.email,
    });
    if (!entry) throw badRequest("Invalid email address.");
    log.info("suppression_added", {
      reason: entry.reason,
      recipientDomain: redactEmailForLog(entry.address),
    });
    return c.json(entry, 201);
  })

  .delete("/api/suppressions/:address", async (c) => {
    const rawAddress = decodeURIComponent(c.req.param("address") ?? "").trim().toLowerCase();
    if (!rawAddress || !rawAddress.includes("@")) {
      throw badRequest("Valid email address is required.");
    }
    const removed = await removeSuppression(c.env.DB, rawAddress);
    if (!removed) throw notFound("Suppression entry not found.");
    log.info("suppression_removed", {
      recipientDomain: redactEmailForLog(rawAddress),
    });
    return c.json({ removed: true, address: rawAddress });
  })

  .get("/api/domains/:id/deliverability", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const domain = (await getDomainById(c.env.DB, id)) ?? (await getDomainByZoneId(c.env.DB, id));
    if (!domain) throw notFound("Domain not found.");
    try {
      const records = await cfClient(c.env).listDnsRecords(domain.cloudflareZoneId);
      const report = assessEmailAuthAlignment({
        domain: domain.name,
        sendingVia: domain.sendingVia,
        records: records.map((r) => ({
          type: r.type,
          name: r.name,
          content: r.content,
          priority: r.priority,
        })),
      });
      return c.json(report);
    } catch (err) {
      throw asApiError(err);
    }
  });
