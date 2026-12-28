import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SECRET_CATALOG,
  executeInfra,
  extractDesiredState,
  parseJsonc,
  planInfraChanges,
  runHealthChecks,
} from "../../../../scripts/ops/cf-infra.mjs";

const WRANGLER_PATH = resolve(import.meta.dirname, "../../wrangler.jsonc");

describe("cf-infra IaC planner (dry-run & idempotency)", () => {
  it("parses JSONC with comments, trailing commas, and https:// URLs inside strings", () => {
    const parsed = parseJsonc(`{
      // line comment
      "url": "https://mail.tung.codes/api", /* inline block */
      "list": ["a", "b",],
    }`);
    expect(parsed).toEqual({ url: "https://mail.tung.codes/api", list: ["a", "b"] });

    const real = parseJsonc(readFileSync(WRANGLER_PATH, "utf8")) as {
      name: string;
      vars: { SAAS_PUBLIC_HOSTS: string };
    };
    expect(real.name).toBe("mail-vault");
    expect(real.vars.SAAS_PUBLIC_HOSTS).toBe("mail.tung.codes,mail.tungjp.store,mail.omnipos.tech");
  });

  it("extracts desired state with DLQs ordered before primary queues and all local migrations", () => {
    const real = parseJsonc(readFileSync(WRANGLER_PATH, "utf8")) as {
      name: string;
      vars: { SAAS_PUBLIC_HOSTS: string };
    };
    const desired = extractDesiredState(real, { config: WRANGLER_PATH });

    const queueNames = desired.queues.map((q: { name: string }) => q.name);
    expect(queueNames.indexOf("mail-ingest-dlq")).toBeLessThan(queueNames.indexOf("mail-ingest"));
    expect(queueNames.indexOf("mail-send-scheduler-dlq")).toBeLessThan(queueNames.indexOf("mail-send-scheduler"));
    expect(queueNames.indexOf("mail-delivery-events-dlq")).toBeLessThan(queueNames.indexOf("mail-delivery-events"));
    expect(desired.r2Buckets.map((b: { name: string }) => b.name)).toContain("mail-vault-backups");
    expect(desired.d1Databases[0]!.migrations.length).toBeGreaterThanOrEqual(34);
    expect(desired.d1Databases[0]!.migrations).toContain("0034_backend_hardening_and_indexes.sql");
    expect(desired.zones).toEqual(["omnipos.tech", "tung.codes", "tungjp.store"]);
    expect(desired.portalHost).toBe("code.tungjp.store");
  });

  it("produces an offline blueprint plan without calling Cloudflare", async () => {
    const real = parseJsonc(readFileSync(WRANGLER_PATH, "utf8")) as {
      name: string;
      vars: { SAAS_PUBLIC_HOSTS: string };
    };
    const desired = extractDesiredState(real, { config: WRANGLER_PATH });
    const plan = await executeInfra({
      desired,
      mode: "plan",
      offlinePlan: true,
      fetchImpl: (() => {
        throw new Error("offline plan must never call fetch");
      }) as unknown as typeof fetch,
    });
    expect(plan.offline).toBe(true);
    expect(plan.summary.create).toBeGreaterThan(0);
    expect(plan.summary.blocked).toBe(0);
    expect(plan.summary.manual).toBeGreaterThanOrEqual(SECRET_CATALOG.length);
  });

  it("is strictly idempotent when live state matches desired state", () => {
    const desired = extractDesiredState(
      {
        name: "mail-vault",
        vars: { ENVIRONMENT: "production", CF_ACCOUNT_ID: "acc1234567890" },
        routes: [{ pattern: "mail.example.com", custom_domain: true }],
        d1_databases: [{ binding: "DB", database_name: "mv-db", database_id: "d1-uuid", migrations_dir: "none" }],
        r2_buckets: [{ binding: "MAIL_BUCKET", bucket_name: "mv-store" }],
        queues: {
          producers: [{ binding: "Q", queue: "mail-ingest" }],
          consumers: [{ queue: "mail-ingest", dead_letter_queue: "mail-ingest-dlq" }],
        },
        vectorize: [{ binding: "V", index_name: "mv-vec" }],
        durable_objects: { bindings: [{ name: "HUB", class_name: "MailboxHub" }] },
        migrations: [{ tag: "v1" }],
      },
      { configDir: "/tmp", includeBackupBucket: true },
    );

    const actual = {
      d1Databases: [{ name: "mv-db", uuid: "d1-uuid" }],
      appliedMigrationsByDb: { "mv-db": [] },
      r2Buckets: [{ name: "mv-store" }, { name: "mail-vault-backups" }],
      kvNamespaces: [],
      queues: [{ queue_name: "mail-ingest-dlq" }, { queue_name: "mail-ingest" }],
      vectorizeIndexes: [{ name: "mv-vec" }],
      workerExists: true,
      customDomains: [{ hostname: "mail.example.com" }],
      zones: [{ id: "z1", name: "example.com" }],
      zoneDetails: {
        z1: {
          routingEnabled: true,
          catchAll: { enabled: true, actions: [{ type: "worker", value: ["mail-vault"] }] },
          dnsRecords: [
            { id: "1", type: "MX", name: "example.com", content: "route1.mx.cloudflare.net" },
            { id: "2", type: "MX", name: "example.com", content: "route2.mx.cloudflare.net" },
            { id: "3", type: "MX", name: "example.com", content: "route3.mx.cloudflare.net" },
            { id: "4", type: "TXT", name: "example.com", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' },
            { id: "5", type: "TXT", name: "_dmarc.example.com", content: '"v=DMARC1; p=reject; rua=mailto:dmarc@example.com"' },
            { id: "6", type: "CNAME", name: "cf1._domainkey.example.com", content: "dkim.cloudflare.net" },
          ],
        },
      },
      secretNames: SECRET_CATALOG.filter((s) => s.required).map((s) => s.name),
    };

    const plan = planInfraChanges(desired, actual, { mode: "plan" });
    expect(plan.summary.create).toBe(0);
    expect(plan.summary.update).toBe(0);
    expect(plan.summary.blocked).toBe(0);
  });

  it("blocks foreign MX and catch-all takeover unless --allow-takeover is set, and never mutates in plan mode", async () => {
    const desired = extractDesiredState(
      {
        name: "mail-vault",
        vars: { ENVIRONMENT: "production" },
        routes: [{ pattern: "mail.corp.example", custom_domain: true }],
      },
      { configDir: "/tmp", includeBackupBucket: false },
    );
    const methods: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      methods.push(String(init?.method ?? "GET").toUpperCase());
      if (url.includes("/zones?")) return new Response(JSON.stringify({ success: true, result: [{ id: "z1", name: "corp.example" }] }));
      if (url.endsWith("/dns_records?per_page=200")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "mx1", type: "MX", name: "corp.example", content: "aspmx.l.google.com" }],
          }),
        );
      }
      if (url.endsWith("/email/routing")) return new Response(JSON.stringify({ success: true, result: { enabled: false } }));
      if (url.endsWith("/catch_all")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: { enabled: true, actions: [{ type: "forward", value: ["other@gmail.com"] }] },
          }),
        );
      }
      return new Response(JSON.stringify({ success: true, result: [] }));
    };

    const plan = await executeInfra({
      desired,
      mode: "plan",
      accountId: "acc1234567890",
      token: "secret-cf-token-value-must-not-appear",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(methods.every((m) => m === "GET")).toBe(true);
    expect(JSON.stringify(plan)).not.toContain("secret-cf-token-value-must-not-appear");
    expect(plan.actions.find((a: { kind: string }) => a.kind === "email_routing")?.op).toBe("blocked");
    expect(plan.actions.find((a: { kind: string }) => a.kind === "email_catch_all")?.op).toBe("blocked");
    expect(plan.summary.blocked).toBe(2);

    // Apply without --confirm-production must fail immediately without sending any mutation.
    methods.length = 0;
    await expect(
      executeInfra({
        desired,
        mode: "apply",
        accountId: "acc1234567890",
        token: "secret-cf-token",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow("--confirm-production");
    expect(methods.every((m) => m === "GET")).toBe(true);

    // Apply WITH --confirm-production still refuses while blocked (unless --allow-takeover).
    await expect(
      executeInfra({
        desired,
        mode: "apply",
        confirmProduction: true,
        accountId: "acc1234567890",
        token: "secret-cf-token",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow("blocked");
  });

  it("evaluates health checks accurately with stubbed fetch", async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/api/health")) return new Response(JSON.stringify({ ok: true, checks: { d1: "ok", r2: "ok" } }));
      if (url.endsWith("/api/saas/session")) return new Response(JSON.stringify({ saasRegistrationOpen: true }));
      if (url.endsWith("/api/billing/plans")) return new Response(JSON.stringify({ plans: [{ id: "free" }] }));
      return new Response("<html>ok</html>", { status: 200 });
    };
    const res = await runHealthChecks({ saasOrigin: "https://mail.test", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(5);
  });
});
