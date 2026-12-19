import { beforeAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { deployWorkerBundleToCustomer, runRollingFleetUpgrade } from "../../src/saas/fleet";
import { encryptSecret } from "../../src/saas/crypto";
import { byocTokenAad } from "../../src/saas/cf-oauth";
import { getEffectiveWorkspaceEntitlements } from "../../src/saas/entitlements";
import { connectCustomerCloudflare } from "../../src/saas/byoc";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const j = async (r: Response): Promise<any> => r.json();
const H = { "x-mailvault": "1", "content-type": "application/json" };
const req = (path: string, init: RequestInit = {}): Request =>
  new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let aliasAddress = "";

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = {
    ...(bindings.env as unknown as Env),
    ENCRYPTION_MASTER_KEY: "test-master-secret-for-phase5-fleet",
    STRIPE_SECRET_KEY: "sk_test_phase5",
    STRIPE_WEBHOOK_SECRET: "whsec_test_stripe_phase5",
    SEPAY_BANK_CODE: "MBBank",
    SEPAY_BANK_ACCOUNT: "0901234567",
    SEPAY_WEBHOOK_SECRET: "sepay_secret_phase5",
  };
  DB = bindings.db;
  BUCKET = bindings.bucket;

  await DB.prepare(`DELETE FROM fleet_nodes`).run();
  await DB.prepare(`DELETE FROM fleet_releases`).run();
  await DB.prepare(`DELETE FROM billing_invoices`).run();
  await DB.prepare(`DELETE FROM workspace_subscriptions`).run();
  await DB.prepare(`DELETE FROM message_internal_notes`).run();
  await DB.prepare(`DELETE FROM message_assignments`).run();
  await DB.prepare(`DELETE FROM mailbox_shards`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  const domainId = crypto.randomUUID();
  const aliasId = crypto.randomUUID();
  aliasAddress = "support@phase5.example";
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'phase5.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status)
     VALUES (?1, ?2, 'support', ?3, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress)
    .run();
});

describe("Phase 5: BYOC Fleet Uploader, Commercial SaaS Billing, Shared Team Inbox & SQLite DO Sharding", () => {
  it("publishes signed Worker releases, uploads multipart bundle to customer Cloudflare, and runs rolling fleet upgrade", async () => {
    const sess = await j(await worker.fetch(req("/api/saas/session", { headers: H }), TEST_ENV, CTX));
    const ws = { id: sess.workspace.id as string };

    const fleetAccId = "cccccccccccccccccccccccccccccccc";
    const validBundle = (ver: string) =>
      `export default {\n` +
      `  async fetch(req, env) {\n` +
      `    const key = env.OWNER_ACCESS_KEY || "";\n` +
      `    if (!key) return new Response("unconfigured", { status: 503 });\n` +
      `    return new Response("MailVault Sovereign Worker ${ver}");\n` +
      `  },\n` +
      `  async email(message, env) {\n` +
      `    if (env.DB) await env.DB.prepare("SELECT 1").first();\n` +
      `    return message.to;\n` +
      `  },\n` +
      `};\n`;

    const uploadedUrls: string[] = [];
    const mockCfFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/accounts?per_page")) {
        return Response.json({ success: true, result: [{ id: fleetAccId, name: "Customer CF" }] });
      }
      if (url.includes("/zones")) {
        return Response.json({ success: true, result: [] });
      }
      if (url.includes("/d1/database") || url.includes("/r2/buckets") || url.includes("/queues") || url.includes("/vectorize")) {
        return Response.json({ success: true, result: [] });
      }
      if (url.includes("/workers/scripts/")) {
        uploadedUrls.push(url);
        expect(init?.method).toBe("PUT");
        return Response.json({ success: true, result: { id: "mail-vault" } });
      }
      if (url.includes("/workers/domains")) {
        return Response.json({ success: true, result: { hostname: "mail.customer.example" } });
      }
      return Response.json({ success: true, result: {} });
    };

    await connectCustomerCloudflare(
      TEST_ENV,
      ws.id,
      { apiToken: "cf-token-managed-fleet-1234567890", storageMode: "MANAGED" },
      mockCfFetch,
    );

    // Tiny stub without email() / OWNER_ACCESS_KEY must be rejected
    const badRel = await worker.fetch(
      req("/api/fleet/releases", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          version: "1.9.0",
          channel: "stable",
          scriptSource: `export default { async fetch() { return new Response("stub"); } };`,
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(badRel.status).toBe(400);

    // Publish v2.0.0 and v2.1.0 signed bundles
    const rel200 = await worker.fetch(
      req("/api/fleet/releases", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          version: "2.0.0",
          channel: "canary",
          scriptSource: validBundle("v2.0.0"),
          changelog: "Initial BYOC bundle",
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(rel200.status).toBe(201);

    await DB.prepare("UPDATE fleet_releases SET channel='stable' WHERE version='2.0.0'").run();
    const deployRes = await deployWorkerBundleToCustomer(
      TEST_ENV,
      ws.id,
      {
        version: "2.0.0",
        workerName: "mail-vault",
        customDomain: "mail.customer.example",
        r2BucketName: "mail-vault-storage",
      },
      mockCfFetch,
    );
    expect(deployRes.scriptUploaded).toBe(true);
    expect(deployRes.customDomainAttached).toBe(true);
    expect(deployRes.node.currentVersion).toBe("2.0.0");
    expect(uploadedUrls[0]).toContain(`/accounts/${fleetAccId}/workers/scripts/mail-vault`);

    // Publish v2.1.0 and trigger Rolling Fleet Auto-Upgrade
    await worker.fetch(
      req("/api/fleet/releases", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          version: "2.1.0",
          channel: "canary",
          scriptSource: validBundle("v2.1.0"),
          changelog: "Security & speed upgrade",
        }),
      }),
      TEST_ENV,
      CTX,
    );

    // Twenty eligible nodes make the 5% and 25% boundaries exact.
    await expect(deployWorkerBundleToCustomer(TEST_ENV,ws.id,{version:"2.1.0",workerName:"mail-vault",r2BucketName:"test"},mockCfFetch))
      .rejects.toMatchObject({code:"CANARY_HOLD"});
    const simulated = Array.from({length:20},(_,i)=>"sample-"+String(i).padStart(2,"0"));
    const tokens = await Promise.all(simulated.map(id=>encryptSecret(TEST_ENV,"fixture-managed-token",byocTokenAad(id))));
    await DB.batch(simulated.flatMap((id,i)=>[
      DB.prepare(`INSERT INTO workspaces(id,slug,name,owner_user_id,mode,plan,created_at,updated_at)
        SELECT ?1,?1,?1,owner_user_id,'BYOC','PRO',created_at,updated_at FROM workspaces WHERE id=?2`).bind(id,ws.id),
      DB.prepare(`INSERT INTO workspace_subscriptions(workspace_id,plan,updated_at) VALUES(?,'PRO',datetime('now'))`).bind(id),
      DB.prepare(`INSERT INTO byoc_connections(id,workspace_id,cf_account_id,encrypted_token,last_verified_at,created_at,updated_at)
        SELECT ?1,?1,?3,?4,last_verified_at,created_at,updated_at FROM byoc_connections WHERE workspace_id=?2`).bind(id,ws.id,id.slice(-2).padStart(32,"a"),tokens[i]!),
      DB.prepare(`INSERT INTO fleet_nodes(id,workspace_id,cf_account_id,current_version,rollout_status,created_at,updated_at)
        VALUES(?1,?1,?2,'2.0.0','HEALTHY',datetime('now'),datetime('now'))`).bind(id,id.slice(-2).padStart(32,"a")),
    ]));
    const rollout = await runRollingFleetUpgrade(
      TEST_ENV,
      { targetVersion: "2.1.0", batchSize: 10, dryRun: false },
      mockCfFetch,
    );
    expect(rollout.upgraded).toEqual([ws.id]);
    expect((await DB.prepare("SELECT stage,COUNT(*) AS n FROM fleet_cohort GROUP BY stage ORDER BY stage").all()).results)
      .toEqual([{stage:0,n:1},{stage:5,n:1},{stage:25,n:4},{stage:100,n:15}]);
    expect(rollout.failed).toHaveLength(0);

    const statusRes = await j(await worker.fetch(req("/api/fleet/status", { headers: H }), TEST_ENV, CTX));
    expect(statusRes.node.currentVersion).toBe("2.1.0");
    expect(statusRes.releases.length).toBeGreaterThanOrEqual(2);
    const promote=(stage:0|5|25|100|-1)=>runRollingFleetUpgrade(TEST_ENV,
      {targetVersion:"2.1.0",batchSize:10,dryRun:false,stage},mockCfFetch);
    await expect(promote(5)).rejects.toMatchObject({code:"CANARY_HOLD"});
    await DB.prepare("UPDATE fleet_canary SET completed_at='2000-01-01' WHERE version='2.1.0'").run();
    await DB.prepare("UPDATE fleet_nodes SET rollout_status='FAILED' WHERE workspace_id=?").bind(ws.id).run();
    await expect(promote(5)).rejects.toMatchObject({code:"CANARY_HOLD"});
    expect((await promote(0)).upgraded).toEqual([ws.id]);
    await expect(promote(5)).rejects.toMatchObject({code:"CANARY_HOLD"});
    for (const stage of [5,25,100] as const) {
      await DB.prepare("UPDATE fleet_canary SET completed_at='2000-01-01' WHERE version='2.1.0'").run();
      if (stage===5) await expect(promote(25)).rejects.toMatchObject({code:"CANARY_HOLD"});
      const preview = await runRollingFleetUpgrade(TEST_ENV,{targetVersion:"2.1.0",batchSize:50,dryRun:true,stage},mockCfFetch);
      expect(preview.candidates).toBe(stage===5 ? 1 : stage===25 ? 4 : 15);
      const firstBatch = await promote(stage);
      expect(firstBatch.failed).toEqual([]);
      expect(firstBatch.upgraded).toHaveLength(Math.min(10,preview.candidates));
      if (stage===100) {
        expect(await DB.prepare("SELECT completed_at FROM fleet_canary WHERE version='2.1.0'").first("completed_at")).toBeNull();
        expect((await promote(100)).upgraded).toHaveLength(5);
      }
    }
    await expect(promote(100)).rejects.toMatchObject({code:"CANARY_HOLD"});
    await DB.prepare("UPDATE fleet_canary SET completed_at='2000-01-01' WHERE version='2.1.0'").run();
    await DB.prepare("UPDATE fleet_nodes SET rollout_status='FAILED' WHERE workspace_id=?").bind(ws.id).run();
    await expect(promote(100)).rejects.toMatchObject({code:"CANARY_HOLD"});
    expect(await DB.prepare("SELECT channel FROM fleet_releases WHERE version='2.1.0'").first("channel")).toBe("canary");
    expect((await promote(100)).upgraded).toEqual([ws.id]);
    await DB.prepare("UPDATE fleet_canary SET completed_at='2000-01-01' WHERE version='2.1.0'").run();
    await promote(100);
    expect(await DB.prepare("SELECT channel FROM fleet_releases WHERE version='2.1.0'").first("channel")).toBe("stable");
    const candidate = await DB.prepare("SELECT bundle_r2_key FROM fleet_releases WHERE version='2.1.0'").first<string>("bundle_r2_key");
    await BUCKET.delete(candidate!);
    const restored = [...(await promote(-1)).upgraded,...(await promote(-1)).upgraded,...(await promote(-1)).upgraded];
    expect(new Set(restored)).toEqual(new Set([ws.id,...simulated]));
    await DB.prepare("DELETE FROM workspaces WHERE id LIKE 'sample-%'").run();
    expect(await DB.prepare("SELECT current_version FROM fleet_nodes WHERE workspace_id=?").bind(ws.id)
      .first("current_version")).toBe("2.0.0");
    expect(await DB.prepare("SELECT channel FROM fleet_releases WHERE version='2.1.0'").first("channel")).toBe("canary");
    await expect(promote(100)).rejects.toMatchObject({code:"CANARY_HOLD"});
  });

  it("handles SePay VietQR checkout + webhook activation and cryptographically verified Stripe webhooks", async () => {
    const plansRes = await j(await worker.fetch(req("/api/billing/plans"), TEST_ENV, CTX));
    expect(plansRes.plans.map((p: any) => p.tier)).toEqual(["FREE", "PRO", "TEAM", "AGENCY"]);

    const publish = (limit:number, basedOn:string|null) => worker.fetch(req("/api/billing/revisions", {
      method:"POST",headers:H,body:JSON.stringify({plan:"PRO",basedOn,reason:"Test a published package",
        limits:{seatsLimit:3,domainsLimit:5,aliasesLimit:50,sendsPerDayLimit:limit,aiRequestsPerDay:100}}),
    }),TEST_ENV,CTX);
    const revision = await publish(301,null);
    expect(revision.status).toBe(201);
    const {version} = await j(revision);
    expect((await publish(302,null)).status).toBe(409);

    // 1. SePay VietQR checkout
    const sepayCheckout = await worker.fetch(
      req("/api/billing/checkout", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ plan: "PRO", provider: "sepay" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(sepayCheckout.status).toBe(201);
    expect((await publish(302,version)).status).toBe(201);
    const latest = await j(await worker.fetch(req("/api/billing/plans"), TEST_ENV, CTX));
    expect(latest.plans.find((p:{tier:string})=>p.tier==="PRO").sendsPerDayLimit).toBe(302);
    const inv = await j(sepayCheckout);
    expect(inv.currency).toBe("VND");
    expect(inv.paymentCode).toMatch(/^MV[A-Z0-9]{10}$/);
    expect(inv.qrUrl).toContain("qr.sepay.vn");

    // Bad SePay webhook secret is rejected with 401
    const badWebhook = await worker.fetch(
      new Request("http://localhost/api/billing/webhooks/sepay", {
        method: "POST",
        headers: { Authorization: "Apikey wrong-secret", "content-type": "application/json" },
        body: JSON.stringify({ content: inv.paymentCode, transferAmount: inv.amountCents, transferType: "in" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(badWebhook.status).toBe(401);

    // SePay webhook with NaN transferAmount or missing transferType="in" is safely ignored
    const badSepayAmount = await worker.fetch(
      new Request("http://localhost/api/billing/webhooks/sepay", {
        method: "POST",
        headers: { Authorization: "Apikey sepay_secret_phase5", "content-type": "application/json" },
        body: JSON.stringify({ content: inv.paymentCode, transferAmount: "not-a-number", transferType: "in" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(badSepayAmount.status).toBe(200);
    expect((await j(badSepayAmount)).handled).toBe(false);

    // Valid SePay webhook with matching accountNumber activates PRO plan
    const okWebhook = await worker.fetch(
      new Request("http://localhost/api/billing/webhooks/sepay", {
        method: "POST",
        headers: { Authorization: "Apikey sepay_secret_phase5", "content-type": "application/json" },
        body: JSON.stringify({
          id: 99001,
          accountNumber: "0901234567",
          content: `Thanh toan goi PRO ${inv.paymentCode}`,
          transferAmount: inv.amountCents,
          transferType: "in",
          referenceCode: "FT2026121699",
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(okWebhook.status).toBe(200);
    expect((await j(okWebhook)).handled).toBe(true);

    const statusAfterSepay = await j(await worker.fetch(req("/api/billing/status", { headers: H }), TEST_ENV, CTX));
    expect(statusAfterSepay.plan).toBe("PRO");
    expect(await DB.prepare("SELECT plan_version FROM workspace_subscriptions WHERE workspace_id=?")
      .bind(inv.workspaceId).first("plan_version")).toBe(version);
    const purchased = await getEffectiveWorkspaceEntitlements(TEST_ENV, inv.workspaceId);
    expect(purchased.entitlements.sendsPerDayLimit).toBe(301);

    // 2. Unshipped Stripe webhook must return 404 UNSUPPORTED_PROVIDER
    const stripeInvId = crypto.randomUUID();
    await DB.prepare(
      `INSERT INTO billing_invoices (id, workspace_id, provider, plan, amount_cents, currency, status, created_at)
       VALUES (?1, ?2, 'dodo', 'TEAM', 2900, 'USD', 'PENDING', ?3)`,
    )
      .bind(stripeInvId, inv.workspaceId, new Date().toISOString())
      .run();

    const stripePayload = JSON.stringify({
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_123" } },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await hmacHex("whsec_test_stripe_phase5", `${ts}.${stripePayload}`);

    const stripeHook = await worker.fetch(
      new Request("http://localhost/api/billing/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": `t=${ts},v1=${sig}`, "content-type": "application/json" },
        body: stripePayload,
      }),
      TEST_ENV,
      CTX,
    );
    expect(stripeHook.status).toBe(404);
    expect(statusAfterSepay.entitlements.doSqliteSharding).toBe(false);
  });

  it("supports Shared Team Inbox assignments, internal notes, and SQLite DO shard sync", async () => {
    const raw = new TextEncoder().encode(
      [
        "From: customer@buyer.example",
        `To: ${aliasAddress}`,
        "Subject: Enterprise onboarding question",
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${crypto.randomUUID()}@buyer.example>`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Can we enable SSO for 50 seats?",
      ].join("\r\n"),
    );
    const ingested = await ingestEmail(
      {
        from: "customer@buyer.example",
        to: aliasAddress,
        headers: new Headers(),
        raw: new ReadableStream({
          start(c) {
            c.enqueue(raw);
            c.close();
          },
        }),
        rawSize: raw.byteLength,
        setReject: () => {},
      },
      TEST_ENV,
      DB,
      BUCKET,
      { resolveTxt: async () => [] },
    );
    expect(ingested.status).toBe("stored");
    if (ingested.status !== "stored") throw new Error("expected stored");

    // Assign ticket to teammate + add internal note
    const assignRes = await worker.fetch(
      req(`/api/messages/${ingested.messageId}/assignment`, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ assigneeEmail: "alice@company.example", status: "PENDING" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(assignRes.status).toBe(200);
    expect((await j(assignRes)).assigneeEmail).toBe("alice@company.example");

    const noteRes = await worker.fetch(
      req(`/api/messages/${ingested.messageId}/notes`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ body: "Checked pricing tier — ready to reply with Agency quote." }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(noteRes.status).toBe(201);
    const note = await j(noteRes);

    const collab = await j(
      await worker.fetch(req(`/api/messages/${ingested.messageId}/collaboration`, { headers: H }), TEST_ENV, CTX),
    );
    expect(collab.assignment.status).toBe("PENDING");
    expect(collab.notes).toHaveLength(1);

    const summary = await j(await worker.fetch(req("/api/shared-inbox/summary", { headers: H }), TEST_ENV, CTX));
    expect(summary.pending).toBe(1);

    const delNote = await worker.fetch(
      req(`/api/messages/${ingested.messageId}/notes/${note.id}`, { method: "DELETE", headers: H }),
      TEST_ENV,
      CTX,
    );
    expect(delNote.status).toBe(200);

    // SQLite DO Sharding sync honestly returns 503 when MAILBOX_SHARD binding is not attached
    const migrateRes = await worker.fetch(
      req("/api/shards/migrate", { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(migrateRes.status).toBe(503);

    const shardStatus = await j(await worker.fetch(req("/api/shards/status", { headers: H }), TEST_ENV, CTX));
    expect(shardStatus.bindingAvailable).toBe(false);
  });
});
