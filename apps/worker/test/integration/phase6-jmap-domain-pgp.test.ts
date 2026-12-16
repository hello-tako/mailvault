import { beforeAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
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

let domainId = "";
let aliasAddress = "";
const sentWire: any[] = [];

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env as unknown as Env;
  DB = bindings.db;
  BUCKET = bindings.bucket;

  (TEST_ENV as unknown as { EMAIL: unknown }).EMAIL = {
    send: async (msg: unknown) => {
      sentWire.push(msg);
      return { messageId: `<p6-jmap-${sentWire.length}@phase6.example>` };
    },
  };

  await DB.prepare(`DELETE FROM jmap_tokens`).run();
  await DB.prepare(`DELETE FROM dmarc_reports`).run();
  await DB.prepare(`DELETE FROM domain_security_policies`).run();
  await DB.prepare(`DELETE FROM pgp_keys`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  domainId = crypto.randomUUID();
  const aliasId = crypto.randomUUID();
  aliasAddress = "jmap@phase6.example";
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'phase6.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status)
     VALUES (?1, ?2, 'jmap', ?3, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress)
    .run();
});

describe("Phase 6: JMAP (RFC 8620/8621), Domain Reputation Suite (MTA-STS, TLS-RPT, DMARC XML) & OpenPGP Keyring", () => {
  it("authenticates JMAP Bearer tokens and executes Mailbox/get, Email/query, Email/get, Email/set, Email/changes, and EmailSubmission/set", async () => {
    const raw = new TextEncoder().encode(
      [
        "From: Apple Mail User <apple@partner.example>",
        `To: ${aliasAddress}`,
        "Subject: JMAP Protocol Handshake",
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${crypto.randomUUID()}@partner.example>`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Hello over RFC 8621 JMAP!",
      ].join("\r\n"),
    );
    const ingested = await ingestEmail(
      {
        from: "apple@partner.example",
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

    // Mint JMAP app token
    const tokenRes = await worker.fetch(
      req("/api/jmap/tokens", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ label: "Thunderbird Desktop" }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(tokenRes.status).toBe(201);
    const { token, summary } = await j(tokenRes);
    expect(token).toMatch(/^mv_jmap_/);

    // Discovery via `/.well-known/jmap` using Bearer token (no browser cookies/CSRF)
    const sessionRes = await worker.fetch(
      new Request("http://localhost/.well-known/jmap", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      TEST_ENV,
      CTX,
    );
    expect(sessionRes.status).toBe(200);
    const session = await j(sessionRes);
    expect(session.capabilities["urn:ietf:params:jmap:mail"]).toBeTruthy();

    // Execute batched JMAP RPC call
    const rpcRes = await worker.fetch(
      new Request("http://localhost/api/jmap", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          using: [
            "urn:ietf:params:jmap:core",
            "urn:ietf:params:jmap:mail",
            "urn:ietf:params:jmap:submission",
          ],
          methodCalls: [
            ["Mailbox/get", {}, "c1"],
            ["Email/query", { filter: { inMailbox: "inbox" }, limit: 20 }, "c2"],
            ["Email/get", { ids: [ingested.messageId], fetchTextBodyValues: true }, "c3"],
            ["Email/set", { update: { [ingested.messageId]: { "keywords/$seen": true, "keywords/$flagged": true } } }, "c4"],
            ["Email/changes", { sinceState: "0", maxChanges: 50 }, "c5"],
            [
              "EmailSubmission/set",
              {
                create: {
                  sub1: {
                    from: aliasAddress,
                    to: ["reply@partner.example"],
                    subject: "Re: JMAP Protocol Handshake",
                    text: "Sent directly from JMAP desktop client!",
                  },
                },
              },
              "c6",
            ],
          ],
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(rpcRes.status).toBe(200);
    const rpc = await j(rpcRes);
    expect(rpc.methodResponses).toHaveLength(6);
    expect(rpc.methodResponses[0][1].list.some((b: any) => b.role === "inbox")).toBe(true);
    expect(rpc.methodResponses[1][1].ids).toContain(ingested.messageId);
    expect(rpc.methodResponses[2][1].list[0].bodyValues.text.value).toContain("RFC 8621 JMAP");
    expect(rpc.methodResponses[3][1].updated[ingested.messageId]).toBeNull();
    expect(rpc.methodResponses[4][1].updated).toContain(ingested.messageId);
    expect(rpc.methodResponses[5][1].created.sub1.id).toBeTruthy();
    expect(sentWire.length).toBeGreaterThanOrEqual(1);

    // Revoke token -> subsequent JMAP Bearer calls rejected when unauthenticated
    const revoke = await worker.fetch(
      req(`/api/jmap/tokens/${summary.id}`, { method: "DELETE", headers: H }),
      TEST_ENV,
      CTX,
    );
    expect(revoke.status).toBe(200);
    const prodEnv = { ...TEST_ENV, DEV_AUTH_BYPASS: "false", ENVIRONMENT: "production" };
    const afterRevoke = await worker.fetch(
      new Request("http://localhost/api/jmap", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ methodCalls: [] }),
      }),
      prodEnv,
      CTX,
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("serves live RFC 8461 MTA-STS policies and imports/analyzes RFC 7489 DMARC Aggregate XML reports", async () => {
    const updRes = await worker.fetch(
      req(`/api/domains/${domainId}/reputation`, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({
          mtaStsMode: "enforce",
          mtaStsMaxAge: 1_209_600,
          tlsRptRua: "tls@phase6.example",
          dmarcRua: "dmarc@phase6.example",
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(updRes.status).toBe(200);
    const policy = await j(updRes);
    expect(policy.mtaStsMode).toBe("enforce");
    expect(policy.recommendedDns).toHaveLength(3);

    // Live public `/.well-known/mta-sts.txt` policy endpoint (strict Host-header resolution)
    const stsRes = await worker.fetch(
      new Request("https://mta-sts.phase6.example/.well-known/mta-sts.txt"),
      TEST_ENV,
      CTX,
    );
    expect(stsRes.status).toBe(200);
    const stsText = await stsRes.text();
    expect(stsText).toContain("version: STSv1");
    expect(stsText).toContain("mode: enforce");
    expect(stsText).toContain("max_age: 1209600");

    // Host isolation: mta-sts.* must NEVER expose API/SPA paths, and ?domain= cannot enumerate policies
    const stsBlockedApi = await worker.fetch(
      new Request("https://mta-sts.phase6.example/api/health"),
      TEST_ENV,
      CTX,
    );
    expect(stsBlockedApi.status).toBe(404);
    const stsQueryIgnored = await worker.fetch(
      new Request("http://localhost/.well-known/mta-sts.txt?domain=phase6.example"),
      TEST_ENV,
      CTX,
    );
    expect(stsQueryIgnored.status).toBe(404);

    // Import RFC 7489 DMARC Aggregate XML report
    const dmarcXml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <report_id>1234567890-phase6</report_id>
    <date_range><begin>1797379200</begin><end>1797465600</end></date_range>
  </report_metadata>
  <policy_published><domain>phase6.example</domain><p>quarantine</p></policy_published>
  <record>
    <row><source_ip>198.51.100.10</source_ip><count>18</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>phase6.example</header_from></identifiers>
  </record>
  <record>
    <row><source_ip>203.0.113.77</source_ip><count>2</count>
      <policy_evaluated><disposition>quarantine</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>phase6.example</header_from></identifiers>
  </record>
</feedback>`;

    const impRes = await worker.fetch(
      req("/api/dmarc/reports/import", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ xml: dmarcXml }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(impRes.status).toBe(201);
    const report = await j(impRes);
    expect(report.totalCount).toBe(20);
    expect(report.passCount).toBe(18);
    expect(report.failCount).toBe(2);
    expect(report.passRatePct).toBe(90);

    const repPage = await j(
      await worker.fetch(req(`/api/domains/${domainId}/reputation`, { headers: H }), TEST_ENV, CTX),
    );
    expect(repPage.reports).toHaveLength(1);
    expect(repPage.reports[0].orgName).toBe("google.com");
  });

  it("stores zero-knowledge OpenPGP keys and never exposes encrypted private key backups on public lookup", async () => {
    const saveRes = await worker.fetch(
      req("/api/pgp/keys", {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          label: "Primary Desktop PGP",
          fingerprint: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
          armoredPublicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nVersion: MailVault\n\nTESTKEYDATA1234567890\n-----END PGP PUBLIC KEY BLOCK-----",
          encryptedPrivateKey: '{"v":1,"ct":"ciphertext-only"}',
          isPrimary: true,
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(saveRes.status).toBe(201);
    const saved = await j(saveRes);

    // Public lookup returns public key only (no encryptedPrivateKey)
    const lookupRes = await j(
      await worker.fetch(req(`/api/pgp/lookup?email=${encodeURIComponent(saved.ownerEmail)}`, { headers: H }), TEST_ENV, CTX),
    );
    expect(lookupRes.key.fingerprint).toBe("ABCDEF0123456789ABCDEF0123456789ABCDEF01");
    expect(lookupRes.key.encryptedPrivateKey).toBeUndefined();

    const delRes = await worker.fetch(
      req(`/api/pgp/keys/${saved.id}`, { method: "DELETE", headers: H }),
      TEST_ENV,
      CTX,
    );
    expect(delRes.status).toBe(200);
  });
});
