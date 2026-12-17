import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { sealMessage } from "mailauth/lib/arc";
import { AuthVerdict, SendStatus } from "@mailvault/shared";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { ingestEmail } from "../../src/mail/ingest";
import { analyzeHomographSpoofing } from "../../src/mail/homograph";
import { evaluateHeuristicEmailDecision } from "../../src/ai/typesafe-jev";
import { sanitizeEmailHtmlAsync, sanitizeStyle } from "../../src/security/sanitize-html";
import { sweepExpiredStagedAttachments } from "../../src/db/staged-attachments";
import { insertMessage } from "../../src/db/messages";
import { putParsed } from "../../src/storage/r2";
import { newId, nowIso } from "../../src/lib/util";
import {
  controlledTxtResolver,
  createDkimKey,
  signMessage,
} from "../compat/dkim-fixtures";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let TEST_ENV: Env;
let DB: D1Database;
let BUCKET: R2Bucket;
let domainId = "";
let aliasId = "";
let aliasAddress = "";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });
}

function envelope(from: string, to: string, raw: Uint8Array) {
  return {
    from,
    to,
    headers: new Headers(),
    raw: new Response(raw).body as ReadableStream<Uint8Array>,
    rawSize: raw.byteLength,
    setReject() {},
  };
}

beforeAll(async () => {
  bindings = await getTestBindings();
  TEST_ENV = bindings.env;
  DB = bindings.db;
  BUCKET = bindings.bucket;
  (TEST_ENV as unknown as { EMAIL: { send: (msg: unknown) => Promise<{ messageId: string }> } }).EMAIL = {
    send: async () => ({ messageId: `<cf-wire-${newId()}@acme.example>` }),
  };
});

afterAll(async () => {
  vi.restoreAllMocks();
  await bindings.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await DB.prepare(`DELETE FROM email_suppressions`).run();
  await DB.prepare(`DELETE FROM rate_limit_buckets`).run();
  await DB.prepare(`DELETE FROM bimi_cache`).run();
  await DB.prepare(`DELETE FROM staged_attachments`).run();
  await DB.prepare(`DELETE FROM outbound_jobs`).run();
  await DB.prepare(`DELETE FROM message_recipients`).run();
  await DB.prepare(`DELETE FROM attachments`).run();
  await DB.prepare(`DELETE FROM messages`).run();
  await DB.prepare(`DELETE FROM aliases`).run();
  await DB.prepare(`DELETE FROM domains`).run();

  domainId = newId();
  aliasId = newId();
  aliasAddress = `founder@acme.example`;
  await DB.prepare(
    `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
     VALUES (?1, ?2, 'acme.example', 'active', 'full', 'READY', 'ENABLED')`,
  )
    .bind(domainId, `zone-${domainId.slice(0, 8)}`)
    .run();
  await DB.prepare(
    `INSERT INTO aliases (id, domain_id, local_part, address, status)
     VALUES (?1, ?2, 'founder', ?3, 'ACTIVE')`,
  )
    .bind(aliasId, domainId, aliasAddress)
    .run();
});

describe("Phase 2 — Core Mail Engine v2 & Anti-Spoofing Hardening", () => {
  it("verifies cryptographic RFC 8617 ARC forwarding chains from trusted sealers while refusing attacker self-seals, and proxies sanitized BIMI SVG logos", async () => {
    const bankKey = createDkimKey("rsa-sha256", "s1", "bank.example");
    const googleArcKey = createDkimKey("rsa-sha256", "arc2026", "google.com");
    const evilArcKey = createDkimKey("rsa-sha256", "arc1", "evil-relay.example");

    const originalSigned = signMessage(bankKey, {
      headers: [
        "From: Bank Alerts <alerts@bank.example>",
        `To: ${aliasAddress}`,
        "Subject: Monthly Statement",
        `Message-ID: <stmt-${newId()}@bank.example>`,
        "Date: Wed, 16 Dec 2026 10:00:00 +0000",
        "BIMI-Selector: v=BIMI1; s=brand2026;",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
      ],
      body: "Original statement body.\r\n",
    });

    // Mailing list / forwarder appends a footer, breaking the original DKIM body hash!
    const forwardedModified = originalSigned + "\r\n-- Forwarded via mailing list --\r\n";

    // 1. Trusted sealer (`google.com`) adds cryptographic ARC seal attesting pre-forward dmarc=pass
    const googlePrivatePem = googleArcKey.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    const googleArcHeaders = (await sealMessage(Buffer.from(forwardedModified), {
      signingDomain: "google.com",
      selector: "arc2026",
      privateKey: googlePrivatePem,
      authResults: "mx.google.com; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example",
      cv: "none",
    })) as Buffer;
    const trustedArcRaw = new Uint8Array(
      Buffer.concat([googleArcHeaders, Buffer.from(forwardedModified)]),
    );

    const dns = controlledTxtResolver([bankKey, googleArcKey, evilArcKey], {
      "_dmarc.bank.example": [["v=DMARC1; p=reject;"]],
      "brand2026._bimi.bank.example": [
        ["v=BIMI1; l=https://cdn.bank.example/brand.svg; a=https://cdn.bank.example/vmc.pem;"],
      ],
    });

    const trustedRes = await ingestEmail(
      envelope("srs0=fwd@google.com", aliasAddress, trustedArcRaw),
      TEST_ENV,
      DB,
      BUCKET,
      { resolveTxt: dns.resolveTxt },
    );
    expect(trustedRes).toMatchObject({ status: "stored", verdict: AuthVerdict.Trusted });
    if (trustedRes.status !== "stored") throw new Error("expected stored");

    const detailRes = await worker.fetch(
      req(`/api/messages/${trustedRes.messageId}`),
      TEST_ENV,
      CTX,
    );
    const detail = (await detailRes.json()) as {
      authVerdict: string;
      bimiLogoUrl?: string;
      arcStatus?: string;
      auth?: { arc?: { status: string; sealerDomain: string; trustedSealer: boolean } };
    };
    expect(detail.authVerdict).toBe(AuthVerdict.Trusted);
    expect(detail.arcStatus).toBe("pass");
    expect(detail.auth?.arc).toMatchObject({
      status: "pass",
      sealerDomain: "google.com",
      trustedSealer: true,
    });
    expect(detail.bimiLogoUrl).toBe("https://cdn.bank.example/brand.svg");

    // Same-origin BIMI proxy strips malicious <script> / onload from upstream SVG and enforces sandbox CSP
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://cdn.bank.example/brand.svg") {
        return new Response(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="alert(1)"><script>evil()</script><circle cx="32" cy="32" r="28" fill="#0a66c2"/></svg>`,
          { status: 200, headers: { "content-type": "image/svg+xml" } },
        );
      }
      return realFetch(input, init);
    });

    const logoRes = await worker.fetch(
      req(`/api/messages/${trustedRes.messageId}/bimi-logo`),
      TEST_ENV,
      CTX,
    );
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get("content-security-policy")).toContain("sandbox");
    const svgText = await logoRes.text();
    expect(svgText).toContain("<circle");
    expect(svgText).not.toContain("<script");
    expect(svgText).not.toContain("onload");

    // 2. Untrusted attacker domain (`evil-relay.example`) self-sealing ARC MUST NOT bypass p=reject DMARC failure!
    const evilPrivatePem = evilArcKey.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    const evilArcHeaders = (await sealMessage(Buffer.from(forwardedModified), {
      signingDomain: "evil-relay.example",
      selector: "arc1",
      privateKey: evilPrivatePem,
      authResults: "mx.evil-relay.example; dmarc=pass header.from=bank.example",
      cv: "none",
    })) as Buffer;
    const untrustedArcRaw = new Uint8Array(
      Buffer.concat([evilArcHeaders, Buffer.from(forwardedModified)]),
    );

    const evilRes = await ingestEmail(
      envelope("bounce@evil-relay.example", aliasAddress, untrustedArcRaw),
      TEST_ENV,
      DB,
      BUCKET,
      { resolveTxt: dns.resolveTxt },
    );
    expect(evilRes).toMatchObject({ status: "stored", verdict: AuthVerdict.Spoofed });
  });

  it("detects IDN mixed-script homographs, workspace cousin-domains, and display-name impersonation, escalating Jev phishing risk", () => {
    // 1. Mixed-script Punycode Cyrillic 'а' (U+0430) in `pаypal.com` -> `xn--pypal-4ve.com`
    const mixedHomograph = analyzeHomographSpoofing({
      headerFrom: "PayPal Security <security@xn--pypal-4ve.com>",
      protectedDomains: ["acme.example"],
    });
    expect(mixedHomograph.suspicious).toBe(true);
    expect(mixedHomograph.isPunycode).toBe(true);
    expect(mixedHomograph.mixedScripts).toBe(true);
    expect(mixedHomograph.lookalikeOf).toBe("paypal");

    // 2. Workspace BEC cousin-domain (`acrne.example` visually mimicking `acme.example`)
    const cousinBec = analyzeHomographSpoofing({
      headerFrom: "HR Department <hr@acrne.example>",
      protectedDomains: ["acme.example"],
    });
    expect(cousinBec.suspicious).toBe(true);
    expect(cousinBec.lookalikeOf).toBe("acme.example");

    // 3. Display-name email spoofing (`"ceo@acme.example" <attacker@gmail.com>`)
    const displaySpoof = analyzeHomographSpoofing({
      headerFrom: '"ceo@acme.example" <attacker@gmail.com>',
      protectedDomains: ["acme.example"],
    });
    expect(displaySpoof.suspicious).toBe(true);
    expect(displaySpoof.displayNameEmailSpoof).toBe(true);

    // 4. Legitimate single-script German IDN (`bücher.de`) is NOT marked suspicious
    const legitGerman = analyzeHomographSpoofing({
      headerFrom: "Shop <info@xn--bcher-kva.de>",
      protectedDomains: ["acme.example"],
    });
    expect(legitGerman.isPunycode).toBe(true);
    expect(legitGerman.suspicious).toBe(false);

    // 5. System-1 calibrated fallback escalates phishing probability when homograph risk is active
    const cleanDecision = evaluateHeuristicEmailDecision({
      subject: "Account update",
      envelopeFrom: "info@vendor.example",
      headerFrom: "Vendor <info@vendor.example>",
      replyTo: null,
      aliasAddress,
      authVerdict: AuthVerdict.Trusted,
      auth: null,
      hasAttachments: false,
      codeCount: 0,
      textExcerpt: "Monthly account summary.",
    });
    const spoofDecision = evaluateHeuristicEmailDecision({
      subject: "Account update",
      envelopeFrom: "security@xn--pypal-4ve.com",
      headerFrom: "PayPal <security@xn--pypal-4ve.com>",
      replyTo: null,
      aliasAddress,
      authVerdict: AuthVerdict.Trusted,
      auth: null,
      homograph: mixedHomograph,
      hasAttachments: false,
      codeCount: 0,
      textExcerpt: "Monthly account summary.",
    });
    expect(spoofDecision.phishingProb).toBeGreaterThanOrEqual(cleanDecision.phishingProb + 0.35);
  });

  it("enforces CSS property/value allowlists and strips comment/backslash-smuggled url() and negative-margin overlays", async () => {
    expect(
      sanitizeStyle(
        "display: flex; gap: 12px; color: #1f2937; background-color: rgb(243, 244, 246); padding: 16px; border-radius: 8px",
      ),
    ).toBe(
      "display:flex;gap:12px;color:#1f2937;background-color:rgb(243, 244, 246);padding:16px;border-radius:8px",
    );

    // Obfuscated CSS attacks must all be dropped
    expect(sanitizeStyle("background: u/*comment*/rl(https://evil.test/pixel.gif)")).toBeNull();
    expect(sanitizeStyle("background: \\75\\72\\6c(https://evil.test/pixel.gif)")).toBeNull();
    expect(sanitizeStyle("margin-top: -150px; position: fixed; z-index: 99999")).toBeNull();

    const html = await sanitizeEmailHtmlAsync(
      `<div style="display:flex;gap:8px;margin-top:-80px;background-image:url(https://evil.test/bg.png)"><img src="https://cdn.example/banner.png" srcset="https://cdn.example/banner-2x.png 2x, http://insecure.example/1x.png 1x"><script>alert(1)</script><p>Safe newsletter</p></div>`,
      { allowRemoteImages: false },
    );
    expect(html).toContain('style="display:flex;gap:8px"');
    expect(html).not.toContain("evil.test");
    expect(html).not.toContain("cdn.example");
    expect(html).not.toContain("srcset");
    expect(html).not.toContain("<script");
    expect(html).toContain("Safe newsletter");
  });

  it("streams binary attachments to R2 via PUT /api/attachments/stage, sends without Base64 JSON upload, and correlates Inbound DSN bounces", async () => {
    // 1. Binary stream upload directly to R2
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x99, 0xaa, 0xbb]);
    const stageRes = await worker.fetch(
      req("/api/attachments/stage", {
        method: "PUT",
        headers: {
          "x-mailvault": "1",
          "content-type": "application/pdf",
          "x-attachment-filename": encodeURIComponent("Hợp đồng BYOC 2026.pdf"),
        },
        body: pdfBytes,
      }),
      TEST_ENV,
      CTX,
    );
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as { id: string; size: number; filename: string };
    expect(staged.size).toBe(pdfBytes.byteLength);
    expect(staged.filename).toBe("Hợp đồng BYOC 2026.pdf");

    // 2. Compose outbound email referencing `stagedAttachmentIds` (no base64 content in JSON!)
    const sendRes = await worker.fetch(
      req("/api/outbox", {
        method: "POST",
        headers: { ...H, "Idempotency-Key": `idem-phase2-${newId()}` },
        body: JSON.stringify({
          fromAddress: aliasAddress,
          to: ["deadbox@remote.example"],
          subject: "Contract attachment",
          text: "Please find the contract attached.",
          stagedAttachmentIds: [staged.id],
        }),
      }),
      TEST_ENV,
      CTX,
    );
    expect(sendRes.status).toBe(201);
    const sent = (await sendRes.json()) as { id: string; providerMessageId: string };

    // Verify attachment is attached and downloadable byte-for-byte
    const sentDetailRes = await worker.fetch(req(`/api/messages/${sent.id}`), TEST_ENV, CTX);
    const sentDetail = (await sentDetailRes.json()) as {
      attachments: Array<{ id: string; filename: string; size: number }>;
    };
    expect(sentDetail.attachments).toHaveLength(1);
    expect(sentDetail.attachments[0]?.filename).toBe("Hợp đồng BYOC 2026.pdf");
    const dlRes = await worker.fetch(
      req(`/api/messages/${sent.id}/attachments/${sentDetail.attachments[0]!.id}`),
      TEST_ENV,
      CTX,
    );
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(pdfBytes);

    // 3. Expired staged attachment garbage collection
    await DB.prepare(`UPDATE staged_attachments SET expires_at = '2020-01-01T00:00:00.000Z'`).run();
    const swept = await sweepExpiredStagedAttachments(DB, BUCKET);
    expect(swept).toBe(1);

    // 4. Inbound RFC 3464 DSN (`multipart/report; report-type=delivery-status`) automatically updates outbound recipient to BOUNCED!
    const dsnMime = [
      "From: Mail Delivery Subsystem <MAILER-DAEMON@remote.example>",
      `To: ${aliasAddress}`,
      "Subject: Undelivered Mail Returned to Sender",
      `Message-ID: <dsn-${newId()}@remote.example>`,
      `In-Reply-To: <${sent.id}@acme.example>`,
      "Date: Wed, 16 Dec 2026 11:00:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn-bound"',
      "",
      "--dsn-bound",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Your message to deadbox@remote.example could not be delivered.",
      "",
      "--dsn-bound",
      "Content-Type: message/delivery-status",
      "",
      "Reporting-MTA: dns; mx.remote.example",
      "",
      "Final-Recipient: rfc822; deadbox@remote.example",
      "Action: failed",
      "Status: 5.1.1",
      "Diagnostic-Code: smtp; 550 5.1.1 The email account that you tried to reach does not exist",
      "",
      "--dsn-bound--",
      "",
    ].join("\r\n");

    const dsnIngest = await ingestEmail(
      envelope("", aliasAddress, new TextEncoder().encode(dsnMime)),
      TEST_ENV,
      DB,
      BUCKET,
    );
    expect(dsnIngest.status).toBe("stored");
    if (dsnIngest.status !== "stored") throw new Error("expected stored DSN");
    expect(dsnIngest.dsnFailedOutboundId).toBe(sent.id);

    const updatedOutRes = await worker.fetch(req(`/api/messages/${sent.id}`), TEST_ENV, CTX);
    const updatedOut = (await updatedOutRes.json()) as {
      sendStatus: string;
      recipients: Array<{ address: string; status: string; smtpCode: string | null; detail: string | null }>;
    };
    expect(updatedOut.sendStatus).toBe(SendStatus.Bounced);
    expect(updatedOut.recipients[0]).toMatchObject({
      address: "deadbox@remote.example",
      status: SendStatus.Bounced,
      smtpCode: "550",
    });

    const dsnDetailRes = await worker.fetch(
      req(`/api/messages/${dsnIngest.messageId}`),
      TEST_ENV,
      CTX,
    );
    const dsnDetail = (await dsnDetailRes.json()) as { dsnForMessageId?: string };
    expect(dsnDetail.dsnForMessageId).toBe(sent.id);
  });

  it("executes server-side RFC 8058 One-Click Unsubscribe only for TRUSTED senders and blocks SSRF", async () => {
    const parsedKey = `parsed/${newId()}.json`;
    await putParsed(BUCKET, parsedKey, { text: "Newsletter edition #42", html: null });

    // 1. UNVERIFIED sender MUST be blocked with 403
    const unverifiedId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `<news-unv-${newId()}@news.example>`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "bounce@news.example",
      envelopeTo: aliasAddress,
      headerFrom: "News <digest@news.example>",
      headerTo: aliasAddress,
      subject: "Weekly Digest",
      preview: "Newsletter",
      receivedAt: nowIso(),
      rawSize: 200,
      rawR2Key: `raw/${newId()}.eml`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Unverified,
      auth: null,
      listUnsubscribe: "<https://news.example/unsub?tok=1>",
      oneClickUnsubscribe: true,
    });
    const unvRes = await worker.fetch(
      req(`/api/messages/${unverifiedId}/unsubscribe`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(unvRes.status).toBe(403);

    // 2. Private-network SSRF target MUST be blocked with 400 even on TRUSTED sender
    const ssrfId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `<news-ssrf-${newId()}@news.example>`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "bounce@news.example",
      envelopeTo: aliasAddress,
      headerFrom: "News <digest@news.example>",
      headerTo: aliasAddress,
      subject: "SSRF Attempt",
      preview: "Newsletter",
      receivedAt: nowIso(),
      rawSize: 200,
      rawR2Key: `raw/${newId()}.eml`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
      listUnsubscribe: "<https://127.0.0.1:8080/internal-admin>",
      oneClickUnsubscribe: true,
    });
    const ssrfRes = await worker.fetch(
      req(`/api/messages/${ssrfId}/unsubscribe`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(ssrfRes.status).toBe(400);

    // 3. Legitimate TRUSTED sender with RFC 8058 One-Click Unsubscribe succeeds and persists unsubscribedAt
    const trustedId = await insertMessage(DB, {
      domainId,
      aliasId,
      providerMessageId: `<news-ok-${newId()}@news.example>`,
      dedupeKey: `dk-${newId()}`,
      envelopeFrom: "bounce@news.example",
      envelopeTo: aliasAddress,
      headerFrom: "News <digest@news.example>",
      headerTo: aliasAddress,
      subject: "Verified Newsletter",
      preview: "Newsletter",
      receivedAt: nowIso(),
      rawSize: 200,
      rawR2Key: `raw/${newId()}.eml`,
      parsedR2Key: parsedKey,
      hasAttachments: false,
      attachmentCount: 0,
      codes: [],
      links: [],
      authVerdict: AuthVerdict.Trusted,
      auth: null,
      listUnsubscribe: "<mailto:unsub@news.example>, <https://news.example/rfc8058/unsub?sub=abc>",
      oneClickUnsubscribe: true,
    });

    let capturedMethod = "";
    let capturedContentType = "";
    let capturedBody = "";
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://news.example/rfc8058/unsub?sub=abc") {
        capturedMethod = init?.method ?? "";
        capturedContentType = new Headers(init?.headers).get("content-type") ?? "";
        capturedBody = String(init?.body ?? "");
        return new Response("Unsubscribed", { status: 200 });
      }
      return realFetch(input, init);
    });

    const okRes = await worker.fetch(
      req(`/api/messages/${trustedId}/unsubscribe`, { method: "POST", headers: H, body: "{}" }),
      TEST_ENV,
      CTX,
    );
    expect(okRes.status).toBe(200);
    expect(capturedMethod).toBe("POST");
    expect(capturedContentType).toBe("application/x-www-form-urlencoded");
    expect(capturedBody).toBe("List-Unsubscribe=One-Click");

    const okPayload = (await okRes.json()) as { ok: boolean; unsubscribedAt: string };
    expect(okPayload.ok).toBe(true);
    expect(okPayload.unsubscribedAt.length).toBeGreaterThan(10);

    const afterDetail = (await (
      await worker.fetch(req(`/api/messages/${trustedId}`), TEST_ENV, CTX)
    ).json()) as { unsubscribedAt?: string };
    expect(afterDetail.unsubscribedAt).toBe(okPayload.unsubscribedAt);
  });
});
