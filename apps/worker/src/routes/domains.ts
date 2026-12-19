import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import {
  AuthPolicy,
  ConfirmationTokenSchema,
  DomainIdsBodySchema,
  PreflightClassification,
  UpdateDomainMetadataSchema,
  isValidLocalPart,
  type DiscoveredZone,
  type OwnerDomainHealResult,
  type OwnerProbeAuthResults,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { deliveryEventsQueue, domainDenylist } from "../env";
import {
  getDomainById,
  getDomainByZoneId,
  listDomains,
  listProvisioningEvents,
  recordProvisioningEvent,
  setDomainAuthPolicy,
  updateDomainMetadata,
  upsertDiscoveredZones,
} from "../db/domains";
import { preflightMany, provisionMany, provisionDomain } from "../provisioning/provisioner";
import { buildSetupNext, mergeSpfRecords, type SetupSnapshot } from "../provisioning/setup";
import { runFullSetup, tokenReport } from "../provisioning/setup-run";
import { publicMxResolvable, runWatchdog } from "../provisioning/watchdog";
import { log } from "../lib/logging";
import { badRequest, notFound, AppError } from "../lib/errors";
import { actorOf, asApiError, cfClient, parseQuery, readJson } from "./_helpers";
import { requireStepUp } from "./security";
import { preflightZoneWithPath, verifyDeliveryPath } from "../provisioning/preflight";
import { getSetting, setSetting } from "../db/settings";
import { newId } from "../lib/util";
import { sendOutbound } from "../mail/send";
import { createAlias, deleteAlias } from "../db/aliases";
import { drainDeletionJobs, requestAliasPurge } from "../db/deletions";
import { assessEmailAuthAlignment } from "../mail/deliverability";
import { getDomainSecurityPolicy } from "../mail/domain-suite";
import { isApexDnsRecord } from "../provisioning/mx";
import { CloudflareApiError } from "../cf/api-client";
import type { CfDnsRecord, CfEventSubscription } from "../cf/types";

const ZoneIdParam = z.object({ id: z.string().min(1) });
const EventsQuery = z.object({
  limit: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.coerce.number().int().min(1).max(200).optional(),
  ),
});

function findMatchingEventSubscription(
  subs: CfEventSubscription[],
  zoneId: string,
  targetDomain: string,
): CfEventSubscription | undefined {
  const wanted = targetDomain.toLowerCase();
  return subs.find(
    (sub) =>
      sub.enabled !== false &&
      sub.source?.type === "email.sending" &&
      sub.source?.zone_id === zoneId &&
      (!sub.source?.domain || sub.source.domain.toLowerCase() === wanted),
  );
}
const SetupRunBody = z.object({
  primaryLocal: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .transform((v) => v.toLowerCase())
    .refine(isValidLocalPart, "Invalid or reserved local part")
    .optional(),
});

/** The auto-provision switch: "1" means a Sync may itself provision newly discovered zones
 * that preflight clears as READY_TO_PROVISION — never anything with a conflict, because
 * provisionDomain refuses those without the owner's explicit takeover confirmations. */
const AUTO_PROVISION_KEY = "autoProvisionCleanZones";
const AutoProvisionBody = z.object({ enabled: z.boolean() });

/** Provision/preflight bodies accept explicit, dangerous-action takeover confirmations. */
const ProvisionBodySchema = DomainIdsBodySchema.extend({
  allowCatchAllTakeover: z.boolean().default(false),
  allowMxTakeover: z.boolean().default(false),
});

function requireWorkerName(env: AppEnv["Bindings"]): string {
  const name = env.MAIL_WORKER_NAME;
  if (!name) {
    throw new AppError(
      503,
      "WORKER_NAME_UNSET",
      "MAIL_WORKER_NAME must be configured so catch-all rules can target this Worker.",
    );
  }
  return name;
}

async function authorizeTakeovers(
  c: Context<AppEnv>,
  zoneIds: string[],
  workerName: string,
  flags: { allowMxTakeover: boolean; allowCatchAllTakeover: boolean },
): Promise<void> {
  if (!flags.allowMxTakeover && !flags.allowCatchAllTakeover) return;
  const client = cfClient(c.env);
  const results = await preflightMany(c.env.DB, client, zoneIds, workerName);
  const eligible = new Set<PreflightClassification>([
    PreflightClassification.MxConflict,
    PreflightClassification.CatchAllConflict,
    PreflightClassification.ReadyToProvision,
    PreflightClassification.AlreadyConfigured,
  ]);

  // Resolve authorization for the entire batch before any domain can be mutated.
  for (const result of results) {
    if (!eligible.has(result.classification)) continue;
    const path = await verifyDeliveryPath(client, result.zoneId, workerName, result.name || undefined);
    if (flags.allowMxTakeover && path.mx.foreign.length > 0)
      await requireStepUp(c, "provision.mx-takeover");
    if (flags.allowCatchAllTakeover && path.foreignCatchAll)
      await requireStepUp(c, "provision.catch-all-takeover");
  }
}


/** The probe's sender: prefer an active alias on targetDomainId when enabled, else any sending-enabled domain. */
async function listSendingEnabledDomains(
  db: D1Database,
  preferDomainId?: string,
): Promise<Array<{ aliasAddress: string; domainId: string }>> {
  const { results } = await db
    .prepare(
      `SELECT a.address AS aliasAddress, d.id AS domainId
         FROM aliases a JOIN domains d ON d.id = a.domain_id
        WHERE d.sending_status = 'ENABLED' AND a.status = 'ACTIVE'
        ORDER BY CASE WHEN d.id = ?1 THEN 0 ELSE 1 END ASC, a.created_at ASC
        LIMIT 5`,
    )
    .bind(preferDomainId ?? "")
    .all<{ aliasAddress: string; domainId: string }>();
  return (results ?? []).map((r) => ({ aliasAddress: r.aliasAddress, domainId: r.domainId }));
}

function parseOwnerAuthResults(authJson: string | null | undefined): OwnerProbeAuthResults | null {
  if (!authJson) return null;
  try {
    const parsed = JSON.parse(authJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const norm = (val: unknown): string => {
      if (typeof val === "string" && val.trim()) return val.trim().toLowerCase();
      return "none";
    };
    return {
      spf: norm(parsed.spf),
      dkim: norm(parsed.dkim),
      dmarc: norm(parsed.dmarc),
    };
  } catch {
    return null;
  }
}

export const domainsRoute = new Hono<AppEnv>()
  .get("/api/domains", async (c) => c.json({ items: await listDomains(c.env.DB) }))

  /** Opt-in: Sync may itself enable mail on newly discovered zones that preflight clears. */
  .get("/api/domains/auto-provision", async (c) => {
    try {
      return c.json({ enabled: (await getSetting(c.env.DB, AUTO_PROVISION_KEY)) === "1" });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .on(["PUT", "POST"], "/api/domains/auto-provision", async (c) => {
    try {
      const body = await readJson(c, AutoProvisionBody);
      await setSetting(c.env.DB, AUTO_PROVISION_KEY, body.enabled ? "1" : "0");
      log.info("auto_provision_setting", { actor: actorOf(c).email, enabled: body.enabled });
      return c.json({ enabled: body.enabled });
    } catch (err) {
      throw asApiError(err);
    }
  })

  /** Discovery is read-only against Cloudflare — it never mutates a zone (section 9). */
  .post("/api/domains/sync", async (c) => {
    try {
      const client = cfClient(c.env);
      const zones = await client.listAllZones();
      const discovered: DiscoveredZone[] = zones.map((z) => ({
        cloudflareZoneId: z.id,
        cloudflareAccountId: z.account?.id ?? c.env.CF_ACCOUNT_ID ?? null,
        name: z.name,
        status: z.status,
        type: z.type,
        account: z.account ? { id: z.account.id ?? null, name: z.account.name ?? null } : null,
      }));
      await upsertDiscoveredZones(c.env.DB, discovered);
      log.info("domains_synced", { actor: actorOf(c).email, discovered: discovered.length });
      let autoProvisioned: string[] = [];
      if ((await getSetting(c.env.DB, AUTO_PROVISION_KEY)) === "1") {
        // Only zones this sync brought in as DISCOVERED are candidates — a row in any other
        // state is history the owner already shaped. provisionDomain re-runs its own
        // preflight and refuses anything short of clean, so this can never take over an MX
        // or a catch-all; those still wait for the explicit button with its confirmations.
        const fresh = await c.env.DB
          .prepare(`SELECT cloudflare_zone_id AS id FROM domains WHERE mail_status = 'DISCOVERED'`)
          .all<{ id: string }>();
        const zoneIds = (fresh.results ?? []).map((r) => r.id);
        if (zoneIds.length) {
          const workerName = requireWorkerName(c.env);
          const outcomes = await provisionMany(c.env.DB, client, zoneIds, workerName, {
            denyDomains: domainDenylist(c.env),
          });
          autoProvisioned = outcomes.filter((o) => o.ok).map((o) => o.name);
          log.info("domains_auto_provisioned", {
            attempted: zoneIds.length,
            ok: autoProvisioned.length,
          });
        }
      }
      return c.json({
        discovered: discovered.length,
        autoProvisioned,
        items: await listDomains(c.env.DB),
      });
    } catch (err) {
      throw asApiError(err);
    }
  })

  /** Preflight classifies safety for each selected zone. Performs no mutation. */
  .post("/api/domains/preflight", async (c) => {
    try {
      const body = await readJson(c, DomainIdsBodySchema);
      const client = cfClient(c.env);
      const workerName = requireWorkerName(c.env);
      const results = await preflightMany(c.env.DB, client, body.zoneIds, workerName);
      return c.json({ results });
    } catch (err) {
      throw asApiError(err);
    }
  })

  /** Provision mutates Cloudflare — only ever after this explicit, authenticated action. */
  .post("/api/domains/provision", async (c) => {
    try {
      const body = await readJson(c, ProvisionBodySchema);
      const client = cfClient(c.env);
      const workerName = requireWorkerName(c.env);
      await authorizeTakeovers(c, body.zoneIds, workerName, {
        allowMxTakeover: body.allowMxTakeover,
        allowCatchAllTakeover: body.allowCatchAllTakeover,
      });
      const results = await provisionMany(c.env.DB, client, body.zoneIds, workerName, {
        allowCatchAllTakeover: body.allowCatchAllTakeover,
        allowMxTakeover: body.allowMxTakeover,
        denyDomains: domainDenylist(c.env),
        authorizeTakeover: (operation) => requireStepUp(c, operation),
      });
      log.info("domains_provisioned", {
        actor: actorOf(c).email,
        count: results.length,
        ok: results.filter((r) => r.ok).length,
        takeover: body.allowCatchAllTakeover,
        mxTakeover: body.allowMxTakeover,
      });
      return c.json({ results });
    } catch (err) {
      throw asApiError(err);
    }
  })

  /** The one button (W6): token doctor, receiving, first alias, sending, sending-via,
   * verify — server-side, clean path only, every blocker said out loud. */
  .post("/api/domains/:id/setup-run", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, SetupRunBody);
    const workerName = requireWorkerName(c.env);
    if (!c.env.CLOUDFLARE_API_TOKEN) {
      throw new AppError(503, "NO_TOKEN", "This server has no Cloudflare API token configured.");
    }
    const result = await runFullSetup(c.env, zoneId, { primaryLocal: body.primaryLocal, workerName });
    log.info("domains_setup_run", { zoneId, actor: actorOf(c).email, ok: result.ok });
    return c.json(result);
  })

  /** Per-capability token report (W5): read-only probes, each naming its permission. */
  .get("/api/domains/:id/token-report", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    const client = cfClient(c.env);
    return c.json({ checks: await tokenReport(client, zoneId, domain.name) });
  })

  /**
   * Merge a zone's duplicate SPF records into one (plan W3). Destructive — old records are
   * deleted, each one logged to the event stream first, exactly like the MX take-over — so
   * it needs the owner's explicit tick and the passkey.
   */
  .post("/api/domains/:id/spf-merge", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    await readJson(c, ConfirmationTokenSchema);
    await requireStepUp(c, "provision.spf-merge");
    const client = cfClient(c.env);

    const records = await client.listDnsRecords(zoneId, "TXT", domain.name);
    const spf = records.filter(
      (r) =>
        isApexDnsRecord(r.name, domain.name) &&
        /^"?v=spf1(?:\s|"$|$)/i.test((r.content ?? "").trim()),
    );
    if (spf.length < 2) return c.json({ merged: false, reason: "fewer than two SPF records" });

    const merged = mergeSpfRecords(spf.map((r) => r.content ?? ""));
    if (!merged) return c.json({ merged: false, reason: "merge produced nothing" });

    // Say what is about to be replaced, then do it: create, verify, delete — the same
    // order that keeps a domain never without its records.
    await recordProvisioningEvent(c.env.DB, domain.id, "provision:spf_merge", "RUNNING", {
      removing: spf.map((r) => ({ id: r.id, name: r.name, content: r.content })),
      creating: merged,
    });
    const created = await client.createDnsRecord(zoneId, { type: "TXT", name: domain.name, content: merged });
    const after = await client.listDnsRecords(zoneId, "TXT", domain.name);
    if (!after.some((r) => r.id === created.id)) {
      await recordProvisioningEvent(c.env.DB, domain.id, "provision:spf_merge", "FAILED", {
        reason: "created record did not appear",
      });
      return c.json({ merged: false, reason: "created record did not appear" });
    }
    for (const r of spf) {
      await client.deleteDnsRecord(zoneId, r.id);
    }
    await recordProvisioningEvent(c.env.DB, domain.id, "provision:spf_merge", "DONE", { content: merged });
    log.info("spf_merged", { zoneId, removed: spf.length, actor: actorOf(c).email });
    return c.json({ merged: true, content: merged, removed: spf.length });
  })

  /**
   * 1-Click Auto-Heal for owner-managed Cloudflare domains: idempotently repairs
   * MX/catch-all (when clean), merges duplicate SPF (or creates baseline SPF),
   * publishes _dmarc / _mta-sts / _smtp._tls TXT records, ensures the Email Sending
   * Queue Event Subscription exists, and returns a fresh deliverability report.
   */
  .post("/api/domains/:id/heal", async (c) => {
    const { id } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = (await getDomainByZoneId(c.env.DB, id)) ?? (await getDomainById(c.env.DB, id));
    if (!domain) throw notFound("Domain not found");
    const zoneId = domain.cloudflareZoneId;
    const client = cfClient(c.env);
    const workerName = requireWorkerName(c.env);
    const repaired: string[] = [];
    const skipped: string[] = [];
    const errors: string[] = [];

    // 1. Repair MX + catch-all when clean (preserve foreign MX / catch-all safely)
    try {
      const path = await verifyDeliveryPath(client, zoneId, workerName, domain.name);
      const needsRoutingHeal = !path.routing || !path.catchAllOurs || path.mx.cloudflareRouting < 3;
      if (!needsRoutingHeal) {
        skipped.push("mx_and_catch_all");
      } else if (path.mx.foreign.length > 0 || path.foreignCatchAll) {
        skipped.push("mx_or_catch_all_conflict_preserved");
      } else {
        const outcome = await provisionDomain(c.env.DB, client, zoneId, workerName, {
          denyDomains: domainDenylist(c.env),
        });
        if (outcome.ok) {
          repaired.push("mx_and_catch_all");
        } else {
          errors.push(`mx_and_catch_all: ${outcome.error ?? "provision failed"}`);
        }
      }
    } catch (err) {
      errors.push(`mx_and_catch_all: ${err instanceof Error ? err.message : "failed"}`);
    }

    const normHost = (v: string) => v.trim().toLowerCase().replace(/\.+$/, "");
    const domainHost = normHost(domain.name);
    let allRecords = await client.listDnsRecords(zoneId).catch(() => [] as CfDnsRecord[]);

    // 2. Merge duplicate apex SPF records or publish baseline SPF if missing
    try {
      const spf = allRecords.filter(
        (r) =>
          r.type.toUpperCase() === "TXT" &&
          isApexDnsRecord(r.name, domainHost) &&
          /^"?v=spf1(?:\s|"$|$)/i.test((r.content ?? "").trim()),
      );
      if (spf.length >= 2) {
        const mergedRaw = mergeSpfRecords(spf.map((r) => r.content ?? ""));
        const merged = mergedRaw
          ? /include:_spf\.mx\.cloudflare\.net/i.test(mergedRaw)
            ? mergedRaw
            : mergedRaw.replace(/\s+([+\-~?]?all)\s*$/i, " include:_spf.mx.cloudflare.net $1")
          : "v=spf1 include:_spf.mx.cloudflare.net ~all";
        await recordProvisioningEvent(c.env.DB, domain.id, "provision:spf_merge", "RUNNING", {
          removing: spf.map((r) => ({ id: r.id, name: r.name, content: r.content })),
          creating: merged,
          source: "auto_heal",
        });
        await client.createDnsRecord(zoneId, { type: "TXT", name: domainHost, content: merged });
        for (const r of spf) {
          if (r.id) await client.deleteDnsRecord(zoneId, r.id);
        }
        repaired.push("spf_merged");
      } else if (spf.length === 0) {
        await client.createDnsRecord(zoneId, {
          type: "TXT",
          name: domainHost,
          content: "v=spf1 include:_spf.mx.cloudflare.net ~all",
        });
        repaired.push("spf_created");
      } else {
        skipped.push("spf");
      }
    } catch (err) {
      errors.push(`spf: ${err instanceof Error ? err.message : "failed"}`);
    }

    // 3. Publish _dmarc, _mta-sts, and _smtp._tls TXT records if missing
    try {
      const policy = await getDomainSecurityPolicy(c.env.DB, domain.id);
      const targets: Array<{ key: string; host: string; prefixRe: RegExp; content: string }> = [
        {
          key: "dmarc_txt",
          host: `_dmarc.${domainHost}`,
          prefixRe: /^"?v=DMARC1\b/i,
          content:
            policy.recommendedDns.find((d) => normHost(d.name) === `_dmarc.${domainHost}`)?.content ??
            `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domainHost}; adkim=s; aspf=r; pct=100`,
        },
        {
          key: "mta_sts_txt",
          host: `_mta-sts.${domainHost}`,
          prefixRe: /^"?v=STSv1\b/i,
          content:
            policy.recommendedDns.find((d) => normHost(d.name) === `_mta-sts.${domainHost}`)?.content ??
            `v=STSv1; id=${policy.mtaStsId}`,
        },
        {
          key: "tls_rpt_txt",
          host: `_smtp._tls.${domainHost}`,
          prefixRe: /^"?v=TLSRPTv1\b/i,
          content:
            policy.recommendedDns.find((d) => normHost(d.name) === `_smtp._tls.${domainHost}`)?.content ??
            `v=TLSRPTv1; rua=mailto:tls-rpt@${domainHost}`,
        },
      ];
      for (const item of targets) {
        const exists = allRecords.some(
          (r) =>
            r.type.toUpperCase() === "TXT" &&
            normHost(r.name) === item.host &&
            item.prefixRe.test((r.content ?? "").trim()),
        );
        if (!exists) {
          await client.createDnsRecord(zoneId, { type: "TXT", name: item.host, content: item.content });
          repaired.push(item.key);
        } else {
          skipped.push(item.key);
        }
      }
    } catch (err) {
      errors.push(`security_dns: ${err instanceof Error ? err.message : "failed"}`);
    }

    // 4. Ensure Email Sending Queue Event Subscription exists when sending & account are configured
    const accountId = c.env.CF_ACCOUNT_ID?.trim() || "";
    if (
      domain.sendingStatus === "ENABLED" &&
      accountId &&
      client.listQueues &&
      client.listEventSubscriptions &&
      client.createEventSubscription
    ) {
      try {
        const queueName = deliveryEventsQueue(c.env);
        const targetDomain = domain.sendingVia ?? domain.name;
        const [queues, existingSubs] = await Promise.all([
          client.listQueues(accountId),
          client.listEventSubscriptions(accountId),
        ]);
        const queue = queues.find((q) => q.queue_name === queueName);
        const existing = findMatchingEventSubscription(existingSubs, zoneId, targetDomain);
        if (existing) {
          skipped.push("event_subscription");
        } else if (queue) {
          await client.createEventSubscription(accountId, {
            name: `mailvault-delivery-${targetDomain}`.slice(0, 64),
            zoneId,
            domain: targetDomain,
            queueId: queue.queue_id,
          });
          repaired.push("event_subscription");
        } else {
          skipped.push("event_subscription:queue_missing");
        }
      } catch (err) {
        errors.push(`event_subscription: ${err instanceof Error ? err.message : "failed"}`);
      }
    } else {
      skipped.push("event_subscription");
    }

    // 5. Re-read DNS records and score deliverability after healing
    allRecords = await client.listDnsRecords(zoneId).catch(() => allRecords);
    const deliverability = assessEmailAuthAlignment({
      domain: domain.name,
      sendingVia: domain.sendingVia,
      records: allRecords.map((r) => ({
        type: r.type,
        name: r.name,
        content: r.content,
        priority: r.priority ?? null,
      })),
    });

    await recordProvisioningEvent(
      c.env.DB,
      domain.id,
      "provision:auto_heal",
      errors.length === 0 ? "DONE" : "FAILED",
      { repaired, skipped, errors, score: deliverability.score, grade: deliverability.grade },
    );
    log.info("domain_auto_healed", {
      actor: actorOf(c).email,
      zoneId,
      repaired: repaired.length,
      errors: errors.length,
      score: deliverability.score,
    });

    const body: OwnerDomainHealResult = {
      ok: errors.length === 0,
      domain: domain.name,
      zoneId,
      repaired,
      skipped,
      errors,
      deliverability,
    };
    return c.json(body);
  })

  /**
   * Send a probe — prefer sending directly from target domain :id when sending is enabled
   * (true outbound + inbound self-test), falling back to another sending-enabled domain if :id is receive-only.
   */
  .post("/api/domains/:id/probe", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    if (domain.mailStatus !== "READY") {
      throw new AppError(409, "NOT_READY", "Enable receiving on this domain first — the probe has nowhere to land.");
    }
    const senders = await listSendingEnabledDomains(c.env.DB, domain.id);
    const targetSelfSending = domain.sendingStatus === "ENABLED";
    if (senders.length === 0 && !targetSelfSending) {
      throw new AppError(
        409,
        "NO_SENDER",
        "No domain is enabled for sending yet. Enable Email Sending on one domain first, then the probe can travel.",
      );
    }
    const local = `setup-probe-${newId().slice(0, 8)}`;
    const alias = await createAlias(c.env.DB, {
      domainId: domain.id,
      domainName: domain.name,
      localPart: local,
      label: "Setup probe",
    });
    const preferredOwnSender = senders.find((s) => s.domainId === domain.id);
    const senderAddress = targetSelfSending
      ? (preferredOwnSender?.aliasAddress ?? alias.address)
      : senders[0]!.aliasAddress;
    const selfTest = targetSelfSending && (preferredOwnSender !== undefined || senderAddress === alias.address);

    const result = await sendOutbound(
      {
        idempotencyKey: `probe-${alias.id}`,
        fromAddress: senderAddress,
        to: [alias.address],
        subject: `MailVault setup probe — ${domain.name}`,
        text:
          "This is an automated probe sent by Mail Setup to prove the whole road works: " +
          "out through Email Sending, back in through Email Routing. It may be deleted.",
      },
      c.env,
      c.env.DB,
      c.env.MAIL_BUCKET,
    );
    if (!result.ok) {
      await deleteAlias(c.env.DB, alias.id, false);
      throw new AppError(502, result.code, result.message);
    }
    log.info("setup_probe_sent", { zoneId, aliasId: alias.id, from: senderAddress, selfTest });
    return c.json(
      {
        probeAddress: alias.address,
        aliasId: alias.id,
        sentFrom: senderAddress,
        selfTest,
        sentAt: new Date().toISOString(),
      },
      201,
    );
  })

  /** Did the probe arrive? When it does, return parsed auth verdict/results and schedule cleanup. */
  .get("/api/domains/:id/probe", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    const aliasId = c.req.query("aliasId") ?? "";
    if (!aliasId) return c.json({ arrived: false });
    const sinceIso = new Date(Date.now() - 15 * 60_000).toISOString();
    const arrived = await c.env.DB
      .prepare(
        `SELECT m.id AS mid, m.auth_verdict, m.auth_json, m.received_at
           FROM messages m JOIN aliases a ON a.id = m.alias_id
          WHERE a.id = ?1 AND a.domain_id = ?2
            AND a.local_part LIKE 'setup-probe-%' AND a.label = 'Setup probe'
            AND m.direction = 'IN' AND m.received_at >= ?3
          LIMIT 1`,
      )
      .bind(aliasId, domain.id, sinceIso)
      .first<{
        mid: string;
        auth_verdict: string | null;
        auth_json: string | null;
        received_at: string | null;
      }>();
    if (arrived) {
      const authResults = parseOwnerAuthResults(arrived.auth_json);
      // The probe proved the road; schedule durable cleanup of the probe alias and its message.
      await requestAliasPurge(c.env.DB, aliasId);
      try {
        c.executionCtx.waitUntil(drainDeletionJobs(c.env).catch(() => undefined));
      } catch {
        /* executionCtx may be absent in isolated unit tests */
      }
      return c.json({
        arrived: true,
        messageId: arrived.mid,
        receivedAt: arrived.received_at ?? null,
        authVerdict: arrived.auth_verdict ?? null,
        authResults,
      });
    }
    return c.json({ arrived: false });
  })

  /**
   * The Mail Setup wizard's one-read diagnosis (plan W1): receiving, sending, public DNS
   * and the token's reach for one zone, plus the ordered next actions. Read-only.
   */
  .get("/api/domains/:id/setup", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    const workerName = requireWorkerName(c.env);
    const client = cfClient(c.env);

    // Parallel, best-effort: one read failing says something about the token, not the zone.
    const previewTarget = domain.sendingVia ?? domain.name;
    const accountId = c.env.CF_ACCOUNT_ID?.trim() || "";
    const fetchEventSubs = () =>
      client.listEventSubscriptions
        ? client
            .listEventSubscriptions(accountId)
            .then((items) => ({ ok: true as const, items }))
            .catch((err: unknown) => ({
              ok: false as const,
              error: err instanceof CloudflareApiError ? err.message : "event-subscriptions-unavailable",
            }))
        : Promise.resolve(null);
    const eagerSubs =
      accountId && domain.sendingStatus === "ENABLED" ? fetchEventSubs() : null;

    const [pfRes, txt, sendingPreview, sendingNames, dnsPublic, eagerSubsRes] = await Promise.all([
      preflightZoneWithPath(
        client,
        { zoneId, name: domain.name, status: domain.zoneStatus, type: domain.zoneType },
        workerName,
      ).catch(() => null),
      client.listDnsRecords(zoneId, "TXT", domain.name).catch(() => null) as Promise<CfDnsRecord[] | null>,
      client.previewSending(zoneId, previewTarget).catch(() => null),
      client.listSendingDomains(zoneId).catch(() => null),
      publicMxResolvable(domain.name),
      eagerSubs ?? Promise.resolve(null),
    ]);
    const pf = pfRes?.preflight ?? null;
    const path = pfRes?.path ?? null;

    const readsZone = !!pf && pf.classification !== PreflightClassification.ApiPermissionError;
    const tokenHint = readsZone
      ? null
      : "MailVault's API token cannot read this zone. Add the zone (or 'All zones from an " +
        "account') to the token's Zone Resources, and give it Zone → Email Routing Rules → Edit " +
        "and Email Sending → Edit — then reopen this screen.";

    const spfRecords = (txt ?? [])
      .filter((r: CfDnsRecord) => isApexDnsRecord(r.name, domain.name))
      .map((r: CfDnsRecord) => r.content ?? "")
      .filter((v: string) => /^"?v=spf1(?:\s|"$|$)/i.test(v.trim()));
    const sendingEnabled =
      domain.sendingStatus === "ENABLED" ||
      (sendingNames ?? []).some((n: { name?: string; enabled?: boolean }) => n.enabled);
    const dmarcConflict =
      sendingPreview?.errors?.some((e: { code?: string }) => ["dmarc.multiple", "dmarc.incompatible"].includes(e.code ?? "")) ?? false;

    let queueSubscription: SetupSnapshot["queueSubscription"];
    if (sendingEnabled && accountId && client.listEventSubscriptions) {
      const subsRes = eagerSubs ? eagerSubsRes : await fetchEventSubs();
      if (subsRes?.ok) {
        const match = findMatchingEventSubscription(subsRes.items, zoneId, previewTarget);
        queueSubscription = {
          subscribed: !!match,
          subscriptionId: match?.id ?? null,
          domain: previewTarget,
          queueId: match?.destination?.queue_id ?? null,
          error: null,
        };
      } else if (subsRes) {
        queueSubscription = {
          subscribed: false,
          subscriptionId: null,
          domain: previewTarget,
          queueId: null,
          error: subsRes.error,
        };
      }
    }

    const snapshot: SetupSnapshot = {
      domain: {
        id: domain.id,
        zoneId,
        name: domain.name,
        mailStatus: domain.mailStatus,
        sendingStatus: domain.sendingStatus,
        sendingVia: domain.sendingVia,
      },
      token: { readsZone, hint: tokenHint },
      receiving: {
        classification: pf?.classification ?? PreflightClassification.ProvisioningError,
        conflict: pf?.conflict ?? null,
        routing: path?.routing ?? false,
        catchAllOurs: path?.catchAllOurs ?? false,
        mxCloudflare: path?.mx.cloudflareRouting ?? 0,
        mxForeign: path?.mx.foreign.length ?? 0,
        mxProviders: path?.mx.providers ?? [],
      },
      dnsPublic: { resolvable: dnsPublic },
      sending: {
        enabled: !!sendingEnabled,
        records: (sendingPreview?.records ?? []) as unknown as Array<Record<string, unknown>>,
        dmarcConflict,
        unavailableReason: sendingPreview ? null : "sending-preview-unavailable",
      },
      spf: { count: spfRecords.length, records: spfRecords },
      ...(queueSubscription ? { queueSubscription } : {}),
    };

    return c.json({ ...snapshot, next: buildSetupNext(snapshot) });
  })

  /** Create (or confirm existing) Email Sending → Queues event subscription for this domain. */
  .post("/api/domains/:id/event-subscription", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    const accountId = c.env.CF_ACCOUNT_ID?.trim();
    if (!accountId) {
      throw new AppError(
        503,
        "ACCOUNT_ID_UNSET",
        "CF_ACCOUNT_ID must be configured before creating a delivery-event queue subscription.",
      );
    }
    const client = cfClient(c.env);
    if (!client.listQueues || !client.listEventSubscriptions || !client.createEventSubscription) {
      throw new AppError(501, "NOT_SUPPORTED", "Cloudflare client does not support event subscriptions.");
    }
    const queueName = deliveryEventsQueue(c.env);
    const targetDomain = domain.sendingVia ?? domain.name;
    try {
      const [queues, existingSubs] = await Promise.all([
        client.listQueues(accountId),
        client.listEventSubscriptions(accountId),
      ]);
      const queue = queues.find((q) => q.queue_name === queueName);
      if (!queue) {
        throw new AppError(
          404,
          "QUEUE_NOT_FOUND",
          `Cloudflare queue "${queueName}" was not found in the configured account.`,
        );
      }
      const existing = findMatchingEventSubscription(existingSubs, zoneId, targetDomain);
      if (existing) {
        return c.json({
          subscribed: true,
          subscriptionId: existing.id,
          domain: targetDomain,
          queueId: existing.destination?.queue_id ?? queue.queue_id,
          alreadyExisted: true,
        });
      }
      const created = await client.createEventSubscription(accountId, {
        name: `mailvault-delivery-${targetDomain}`.slice(0, 64),
        zoneId,
        domain: targetDomain,
        queueId: queue.queue_id,
      });
      await recordProvisioningEvent(c.env.DB, domain.id, "provision:event_subscription", "DONE", {
        subscriptionId: created.id ?? null,
        domain: targetDomain,
        queueId: queue.queue_id,
        queueName,
      });
      log.info("domain_event_subscription_created", {
        actor: actorOf(c).email,
        zoneId,
        domain: targetDomain,
        queueId: queue.queue_id,
        subscriptionId: created.id ?? null,
      });
      return c.json(
        {
          subscribed: true,
          subscriptionId: created.id ?? null,
          domain: targetDomain,
          queueId: queue.queue_id,
          alreadyExisted: false,
        },
        201,
      );
    } catch (err) {
      throw asApiError(err);
    }
  })

  /** Read-only provisioning audit trail (including backed-up MX/SPF records before takeovers). */
  .get("/api/domains/:id/events", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const { limit } = parseQuery(c, EventsQuery);
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    return c.json({ items: await listProvisioningEvents(c.env.DB, domain.id, limit ?? 30) });
  })

  /** Retry = provision one domain; :id is the Cloudflare zone id. */
  .post("/api/domains/:id/retry", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    try {
      // Retry may be sent with no body; absence means "no takeover confirmation".
      let allowCatchAllTakeover = false;
      let allowMxTakeover = false;
      try {
        const body = await readJson(
          c,
          z.object({
            allowCatchAllTakeover: z.boolean().optional(),
            allowMxTakeover: z.boolean().optional(),
          }),
        );
        allowCatchAllTakeover = body.allowCatchAllTakeover ?? false;
        allowMxTakeover = body.allowMxTakeover ?? false;
      } catch {
        /* empty/absent body is fine for a retry */
      }
      const client = cfClient(c.env);
      const workerName = requireWorkerName(c.env);
      await authorizeTakeovers(c, [zoneId], workerName, { allowCatchAllTakeover, allowMxTakeover });
      const result = await provisionDomain(c.env.DB, client, zoneId, workerName, {
        allowCatchAllTakeover,
        allowMxTakeover,
        denyDomains: domainDenylist(c.env),
        authorizeTakeover: (operation) => requireStepUp(c, operation),
      });
      return c.json(result);
    } catch (err) {
      throw asApiError(err);
    }
  })

  /**
   * Re-verify the delivery path of every domain MailVault believes works (or flagged as
   * drifted). Read-only against Cloudflare; updates MailVault's own rows only.
   */
  .post("/api/domains/verify", async (c) => {
    try {
      const client = cfClient(c.env);
      const report = await runWatchdog(c.env.DB, client, requireWorkerName(c.env));
      log.info("domains_verified", {
        actor: actorOf(c).email,
        checked: report.checked,
        drifted: report.drifted.length,
        failed: report.failed.length,
      });
      return c.json({ report, items: await listDomains(c.env.DB) });
    } catch (err) {
      throw asApiError(err);
    }
  })

  /**
   * Owner sets how this domain treats mail whose sender failed authentication.
   * Local setting only — it never touches Cloudflare.
   */
  .patch("/api/domains/:id/auth-policy", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, z.object({ policy: z.nativeEnum(AuthPolicy) }));
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    // Weakening this is exactly what an attacker with a stolen session would want, and it
    // is invisible in the mail that then arrives.
    if (body.policy === AuthPolicy.Off) await requireStepUp(c, "auth-policy.weaken");
    await setDomainAuthPolicy(c.env.DB, domain.id, body.policy);
    log.info("domain_auth_policy_set", { actor: actorOf(c).email, zoneId, policy: body.policy });
    return c.json({ zoneId, authPolicy: body.policy });
  })

  /**
   * Owner customizes visual metadata (accent color & display label) for a domain.
   * Accepts either the internal domain ID or Cloudflare zone ID.
   */
  .patch("/api/domains/:id", async (c) => {
    const { id } = ZoneIdParam.parse({ id: c.req.param("id") });
    const body = await readJson(c, UpdateDomainMetadataSchema);
    const domain = (await getDomainById(c.env.DB, id)) ?? (await getDomainByZoneId(c.env.DB, id));
    if (!domain) throw notFound("Domain not found");
    const updated = await updateDomainMetadata(c.env.DB, domain.id, body);
    if (!updated) throw notFound("Domain not found");
    log.info("domain_metadata_updated", {
      actor: actorOf(c).email,
      domainId: domain.id,
      accentColor: updated.accentColor ?? null,
      displayLabel: updated.displayLabel ?? null,
    });
    return c.json(updated);
  })

  /**
   * Forget a domain from MailVault. This ONLY removes local tracking rows —
   * it never deletes or mutates the Cloudflare zone (section: removing must not
   * delete the zone). Refuses while aliases still depend on it to avoid a
   * surprising cascade.
   */
  .delete("/api/domains/:id", async (c) => {
    const { id: zoneId } = ZoneIdParam.parse({ id: c.req.param("id") });
    const domain = await getDomainByZoneId(c.env.DB, zoneId);
    if (!domain) throw notFound("Domain not found");
    await requireStepUp(c, "domain.forget");
    const deleted = await c.env.DB.prepare(
      `DELETE FROM domains
         WHERE id = ?1
           AND NOT EXISTS (SELECT 1 FROM aliases WHERE domain_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM messages WHERE domain_id = ?1)`,
    )
      .bind(domain.id)
      .run();
    if (!deleted.meta.changes) {
      const [aliasCount, messageCount] = await Promise.all([
        c.env.DB.prepare(`SELECT COUNT(*) AS c FROM aliases WHERE domain_id = ?1`)
          .bind(domain.id)
          .first<{ c: number }>(),
        c.env.DB.prepare(`SELECT COUNT(*) AS c FROM messages WHERE domain_id = ?1`)
          .bind(domain.id)
          .first<{ c: number }>(),
      ]);
      if (Number(messageCount?.c ?? 0) > 0) {
        throw badRequest(
          "This domain still has historical mail. Purge or otherwise resolve those messages before forgetting the domain.",
          {
            messageCount: Number(messageCount?.c ?? 0),
          },
        );
      }
      if (Number(aliasCount?.c ?? 0) > 0) {
        throw badRequest("Remove or reassign this domain's aliases before removing it.", {
          aliasCount: Number(aliasCount?.c ?? 0),
        });
      }
      throw notFound("Domain not found");
    }
    log.info("domain_forgotten", { actor: actorOf(c).email, zoneId });
    return c.json({ removed: true, zoneId });
  });
