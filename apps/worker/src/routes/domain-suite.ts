import { Hono } from "hono";
import { z } from "zod";
import { DomainSecurityPolicyInputSchema, ImportDmarcXmlInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { ensureWorkspaceForActor } from "../db/saas";
import { forbidden } from "../lib/errors";
import {
  getDomainSecurityPolicy,
  importDmarcAggregateReport,
  listDmarcReports,
  resolveMtaStsPolicyForHost,
  upsertDomainSecurityPolicy,
} from "../mail/domain-suite";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

/** Phase 6: Domain Reputation Suite — Live MTA-STS policy hosting, TLS-RPT & DMARC Aggregate XML. */
export const domainSuiteRoute = new Hono<AppEnv>()
  /** Public RFC 8461 MTA-STS policy endpoint (`https://mta-sts.<domain>/.well-known/mta-sts.txt`). */
  .get("/.well-known/mta-sts.txt", async (c) => {
    const host = c.req.header("host") || new URL(c.req.url).host;
    const policyText = await resolveMtaStsPolicyForHost(c.env.DB, host);
    if (!policyText) {
      return new Response("MTA-STS policy not found for this domain.\r\n", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response(policyText, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    });
  })

  .get("/api/domains/:id/reputation", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const policy = await getDomainSecurityPolicy(c.env.DB, id);
    const reports = await listDmarcReports(c.env.DB, policy.domainName, 30);
    return c.json({ policy, reports });
  })

  .put("/api/domains/:id/reputation", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can modify domain security policies.");
    }
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const input = await readJson(c, DomainSecurityPolicyInputSchema);
    const policy = await upsertDomainSecurityPolicy(c.env.DB, id, input);
    log.info("domain_reputation_policy_updated", {
      actor: actor.email,
      domain: policy.domainName,
      mtaStsMode: policy.mtaStsMode,
    });
    return c.json(policy);
  })

  .get("/api/dmarc/reports", async (c) => {
    const domain = c.req.query("domain") || undefined;
    return c.json({ items: await listDmarcReports(c.env.DB, domain, 50) });
  })

  .post("/api/dmarc/reports/import", async (c) => {
    const input = await readJson(c, ImportDmarcXmlInputSchema, 5 * 1024 * 1024);
    const report = await importDmarcAggregateReport(c.env.DB, input);
    log.info("dmarc_report_imported", {
      actor: actorOf(c).email,
      domain: report.domain,
      org: report.orgName,
      total: report.totalCount,
      passRatePct: report.passRatePct,
    });
    return c.json(report, 201);
  });
