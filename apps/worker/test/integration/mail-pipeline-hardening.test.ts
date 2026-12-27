import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext, ForwardableEmailMessage, MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { consumeDeliveryEvents } from "../../src/mail/delivery";
import { ingestEmail } from "../../src/mail/ingest";
import { cancelScheduledSend, processScheduledSend, scheduleSend } from "../../src/mail/scheduled";
import { sendOutbound } from "../../src/mail/send";
import { sendVerificationEmail } from "../../src/saas/auth-mail";
import { newId } from "../../src/lib/util";
import { getTestBindings, type TestBindings } from "./_mf";

let bindings: TestBindings;
let env: Env;
let db: D1Database;
let bucket: R2Bucket;
let sentWire: any[] = [];
let metrics: Array<{ blobs: string[]; doubles: number[] }> = [];
let aliasAddress = "";

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const H = { "x-mailvault": "1", "content-type": "application/json" };

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { origin: "http://localhost", ...(init.headers ?? {}) },
  });
}

function makeEmail(from: string, to: string, rawText: string) {
  const bytes = new TextEncoder().encode(rawText);
  const rejections: string[] = [];
  return {
    rejections,
    message: {
      from,
      to,
      headers: new Headers(),
      raw: new Response(bytes).body as ReadableStream<Uint8Array>,
      rawSize: bytes.byteLength,
      setReject: (reason: string) => void rejections.push(reason),
      forward: async () => undefined,
      reply: async () => undefined,
    } as unknown as ForwardableEmailMessage,
  };
}

async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return "sha256=" + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

beforeAll(async () => {
  bindings = await getTestBindings();
  env = bindings.env;
  db = bindings.db;
  bucket = bindings.bucket;
});

afterAll(async () => {
  await bindings?.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  sentWire = [];
  metrics = [];
  bindings.queue.reset();
  delete env.EMAIL_WEBHOOK_SECRET;
  delete env.INBOUND_BLOCKED_DOMAINS;
  delete env.INBOUND_RATE_LIMIT_PER_MIN;
  delete env.MAX_INBOUND_ATTACHMENTS;
  env.EMAIL = {
    send: async (msg: unknown) => {
      sentWire.push(msg);
      return { messageId: `<wire-${sentWire.length}@hard.example>` };
    },
  } as unknown as SendEmail;
  env.ANALYTICS = {
    writeDataPoint: (pt: { blobs: string[]; doubles: number[] }) => void metrics.push(pt),
  } as unknown as AnalyticsEngineDataset;

  for (const table of [
    "email_suppressions",
    "rate_limit_buckets",
    "scheduled_sends",
    "outbound_jobs",
    "deletion_jobs",
    "message_recipients",
    "messages",
    "aliases",
    "domains",
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  const domainId = newId();
  aliasAddress = `ops@hard.example`;
  await db
    .prepare(
      `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
       VALUES (?1, ?2, 'hard.example', 'active', 'full', 'READY', 'ENABLED')`,
    )
    .bind(domainId, `z-${domainId.slice(0, 8)}`)
    .run();
  await db
    .prepare(`INSERT INTO aliases (id, domain_id, local_part, address, status) VALUES (?1, ?2, 'ops', ?3, 'ACTIVE')`)
    .bind(newId(), domainId, aliasAddress)
    .run();
});

describe("suppression list & outbound pipeline hardening", () => {
  it("auto-suppresses on hard bounce (not transient), blocks sends & auth emails, and supports admin CRUD", async () => {
    const first = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["dead@remote.example", "soft@remote.example"],
        subject: "hello",
        text: "world",
      },
      env,
      db,
      bucket,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const providerId = first.outcome.providerMessageId!.replace(/^<|>$/g, "");

    await consumeDeliveryEvents(
      [
        {
          type: "cf.email.sending.message.bounced",
          payload: {
            messageId: providerId,
            recipient: "dead@remote.example",
            terminal: true,
            bounce: { type: "permanent", reason: "550 5.1.1 user unknown" },
            delivery: { status: "bounced", smtpStatusCode: 550 },
          },
        },
        {
          type: "cf.email.sending.message.bounced",
          payload: {
            messageId: providerId,
            recipient: "soft@remote.example",
            terminal: false,
            bounce: { type: "transient", reason: "452 mailbox full" },
            delivery: { status: "bounced", smtpStatusCode: 452 },
          },
        },
      ],
      env,
      db,
    );

    const blocked = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["dead@remote.example"],
        subject: "retry",
        text: "should fail",
      },
      env,
      db,
      bucket,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("RECIPIENT_SUPPRESSED");

    const softAllowed = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["soft@remote.example"],
        subject: "retry soft",
        text: "allowed",
      },
      env,
      db,
      bucket,
    );
    expect(softAllowed.ok).toBe(true);

    // Transactional email also skips suppressed address and avoids logging raw email.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sentAuth = await sendVerificationEmail(env, {
      to: "dead@remote.example",
      displayName: "Dead",
      verifyUrl: "https://mail.tung.codes/#/verify?token=secret123",
    });
    expect(sentAuth).toBe(false);
    const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("dead@remote.example");
    expect(logged).toContain("*@remote.example");

    // Admin API list + delete unlocks future send.
    const listRes = await worker.fetch(req("/api/suppressions", { headers: H }), env, CTX);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { items: Array<{ address: string; reason: string }>; total: number };
    expect(listJson.total).toBe(1);
    expect(listJson.items[0]?.address).toBe("dead@remote.example");
    expect(listJson.items[0]?.reason).toBe("BOUNCE_HARD");

    const delRes = await worker.fetch(
      req(`/api/suppressions/${encodeURIComponent("dead@remote.example")}`, { method: "DELETE", headers: H }),
      env,
      CTX,
    );
    expect(delRes.status).toBe(200);

    const postDel = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["dead@remote.example"],
        subject: "back",
        text: "ok now",
      },
      env,
      db,
      bucket,
    );
    expect(postDel.ok).toBe(true);
  });

  it("rejects forged DSN recipients and auto-suppresses real 550 bounce recipients", async () => {
    const out = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["real@target.example"],
        subject: "invoice",
        text: "see attached",
      },
      env,
      db,
      bucket,
    );
    if (!out.ok) throw new Error("send failed");
    const wireId = out.outcome.providerMessageId!.replace(/^<|>$/g, "");

    const forged = makeEmail(
      "",
      aliasAddress,
      [
        "From: MAILER-DAEMON@evil.example",
        `To: ${aliasAddress}`,
        "Subject: Undelivered",
        'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
        "",
        "--b",
        "Content-Type: message/delivery-status",
        "",
        `Original-Message-ID: <${wireId}>`,
        "Final-Recipient: rfc822; innocent@other.example",
        "Action: failed",
        "Status: 5.1.1",
        "Diagnostic-Code: smtp; 550 forged",
        "--b--",
      ].join("\r\n"),
    );
    const forgedRes = await ingestEmail(forged.message, env, db, bucket);
    expect(forgedRes.status).toBe("stored");
    if (forgedRes.status === "stored") expect(forgedRes.dsnFailedOutboundId).toBeUndefined();
    const stillQueued = await db
      .prepare(`SELECT send_status FROM messages WHERE id = ?1`)
      .bind(out.outcome.id)
      .first<{ send_status: string }>();
    expect(stillQueued?.send_status).toBe("QUEUED");

    const realDsn = makeEmail(
      "",
      aliasAddress,
      [
        "From: MAILER-DAEMON@target.example",
        `To: ${aliasAddress}`,
        "Subject: Undelivered",
        'Content-Type: multipart/report; report-type=delivery-status; boundary="b2"',
        "",
        "--b2",
        "Content-Type: message/delivery-status",
        "",
        `Original-Message-ID: <${wireId}>`,
        "Final-Recipient: rfc822; real@target.example",
        "Action: failed",
        "Status: 5.1.1",
        "Diagnostic-Code: smtp; 550 5.1.1 no such user",
        "--b2--",
      ].join("\r\n"),
    );
    const realRes = await ingestEmail(realDsn.message, env, db, bucket);
    expect(realRes.status).toBe("stored");
    if (realRes.status === "stored") expect(realRes.dsnFailedOutboundId).toBe(out.outcome.id);
    const sup = await db
      .prepare(`SELECT source, smtp_code FROM email_suppressions WHERE address = 'real@target.example'`)
      .first<{ source: string; smtp_code: string }>();
    expect(sup).toEqual({ source: "INBOUND_DSN", smtp_code: "550" });
  });

  it("populates plain-text fallback on HTML-only send and records dispatch latency metric", async () => {
    const reqPayload = {
      idempotencyKey: crypto.randomUUID(),
      fromAddress: aliasAddress,
      to: ["reader@example.net"],
      subject: "html only",
      text: "",
      html: "<p>Hello <b>world</b></p>",
    };
    const origHtml = reqPayload.html;
    const res = await sendOutbound(reqPayload, env, db, bucket);
    expect(res.ok).toBe(true);
    expect(reqPayload.html).toBe(origHtml); // caller input is never mutated
    expect(sentWire[0].text).toContain("Hello");
    const sendMetric = metrics.find((m) => m.blobs[0] === "sending" && m.blobs[1] === "accepted");
    expect(sendMetric).toBeDefined();
    expect(sendMetric!.doubles[1]).toBeGreaterThanOrEqual(0);
  });

  it("validates delivery webhook secret (503/401/200)", async () => {
    const out = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["ok@example.net"],
        subject: "wh",
        text: "ping",
      },
      env,
      db,
      bucket,
    );
    if (!out.ok) throw new Error("send failed");
    const payload = JSON.stringify({
      type: "cf.email.sending.message.delivered",
      payload: {
        messageId: out.outcome.providerMessageId,
        recipient: "ok@example.net",
        delivery: { status: "delivered", smtpStatusCode: 250, smtpResponse: "250 OK" },
      },
    });

    const unconfigured = await worker.fetch(
      req("/api/webhooks/email-events", { method: "POST", body: payload }),
      env,
      CTX,
    );
    expect(unconfigured.status).toBe(503);

    env.EMAIL_WEBHOOK_SECRET = "whsec_live_1234567890";
    const badSig = await worker.fetch(
      req("/api/webhooks/email-events", {
        method: "POST",
        headers: { "x-mailvault-signature": "sha256=" + "a".repeat(64) },
        body: payload,
      }),
      env,
      CTX,
    );
    expect(badSig.status).toBe(401);

    const goodSig = await signWebhook(env.EMAIL_WEBHOOK_SECRET, payload);
    const okRes = await worker.fetch(
      req("/api/webhooks/email-events", {
        method: "POST",
        headers: { "x-mailvault-signature": goodSig, "content-type": "application/json" },
        body: payload,
      }),
      env,
      CTX,
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { applied: number };
    expect(body.applied).toBe(1);
    const row = await db
      .prepare(`SELECT send_status FROM messages WHERE id = ?1`)
      .bind(out.outcome.id)
      .first<{ send_status: string }>();
    expect(row?.send_status).toBe("DELIVERED");
  });
});

describe("inbound guardrails, traceId & queue backoff", () => {
  it("propagates traceId and enforces blocked domain, rate limit, and attachment count limits", async () => {
    env.INBOUND_BLOCKED_DOMAINS = "spammer.bad";
    const blocked = makeEmail("x@spammer.bad", aliasAddress, "From: x@spammer.bad\r\nTo: ops@hard.example\r\n\r\nhi");
    await worker.email(blocked.message, env);
    expect(blocked.rejections).toContain("sender domain blocked");
    expect(bindings.queue.sent).toHaveLength(0);

    env.INBOUND_RATE_LIMIT_PER_MIN = "2";
    // The limiter counts in fixed 60s windows; hold the clock still so the three sends below
    // cannot straddle a minute boundary (which resets the count and made this test flaky).
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    for (let i = 1; i <= 2; i += 1) {
      const ok = makeEmail("user@flood.test", aliasAddress, `From: user@flood.test\r\nMessage-ID: <f${i}@flood.test>\r\n\r\nbody ${i}`);
      await worker.email(ok.message, env);
    }
    expect(bindings.queue.sent).toHaveLength(2);
    expect(bindings.queue.sent[0]?.traceId).toMatch(/^mail_[0-9a-f]{16}$/);

    const third = makeEmail("user@flood.test", aliasAddress, "From: user@flood.test\r\nMessage-ID: <f3@flood.test>\r\n\r\nbody 3");
    await worker.email(third.message, env);
    expect(third.rejections[0]).toContain("rate limited");
    clock.mockRestore();

    env.MAX_INBOUND_ATTACHMENTS = "1";
    const twoAtt = makeEmail(
      "files@ok.test",
      aliasAddress,
      [
        "From: files@ok.test",
        `To: ${aliasAddress}`,
        'Content-Type: multipart/mixed; boundary="att"',
        "",
        "--att",
        'Content-Disposition: attachment; filename="a.txt"',
        "",
        "aaa",
        "--att",
        'Content-Disposition: attachment; filename="b.txt"',
        "",
        "bbb",
        "--att--",
      ].join("\r\n"),
    );
    await worker.email(twoAtt.message, env);
    expect(twoAtt.rejections[0]).toContain("too many attachments");
  });

  it("isolates failing messages in consumeDeliveryBatch and retries with exponential backoff", async () => {
    const out = await sendOutbound(
      {
        idempotencyKey: crypto.randomUUID(),
        fromAddress: aliasAddress,
        to: ["good@example.net"],
        subject: "iso",
        text: "hi",
      },
      env,
      db,
      bucket,
    );
    if (!out.ok) throw new Error("send failed");
    const goodId = out.outcome.providerMessageId!.replace(/^<|>$/g, "");

    let callIdx = 0;
    const proxiedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("provider_message_id IN")) return stmt;
            return new Proxy(stmt, {
              get(s, sProp) {
                if (sProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = s.bind(...args);
                    return new Proxy(bound, {
                      get(bObj, bProp) {
                        if (bProp === "all") {
                          return async () => {
                            callIdx += 1;
                            if (args.includes("poison-id")) throw new Error("transient D1 error");
                            return bObj.all();
                          };
                        }
                        const v = Reflect.get(bObj, bProp);
                        return typeof v === "function" ? v.bind(bObj) : v;
                      },
                    });
                  };
                }
                const v = Reflect.get(s, sProp);
                return typeof v === "function" ? v.bind(s) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const proxiedEnv = { ...env, DB: proxiedDb };

    const outcomes: Array<{ idx: number; action: string; delay?: number }> = [];
    const batch = {
      queue: "mail-delivery-events",
      messages: [
        {
          id: "m0",
          attempts: 2,
          body: { type: "cf.email.sending.message.delivered", payload: { messageId: goodId, recipient: "good@example.net" } },
          ack: () => outcomes.push({ idx: 0, action: "ack" }),
          retry: (opts?: { delaySeconds?: number }) => outcomes.push({ idx: 0, action: "retry", delay: opts?.delaySeconds }),
        },
        {
          id: "m1",
          attempts: 3,
          body: { type: "cf.email.sending.message.delivered", payload: { messageId: "poison-id", recipient: "bad@example.net" } },
          ack: () => outcomes.push({ idx: 1, action: "ack" }),
          retry: (opts?: { delaySeconds?: number }) => outcomes.push({ idx: 1, action: "retry", delay: opts?.delaySeconds }),
        },
      ],
    } as unknown as MessageBatch<unknown>;

    await worker.queue(batch, proxiedEnv, CTX);
    expect(callIdx).toBeGreaterThanOrEqual(2);
    expect(outcomes).toEqual([
      { idx: 0, action: "ack" },
      { idx: 1, action: "retry", delay: 60 },
    ]);
  });

  it("refuses cancelling an in-flight claimed scheduled send and releases claim on throw", async () => {
    const bigText = "x".repeat(52 * 1024);
    const { id } = await scheduleSend(
      db,
      {
        kind: "compose",
        delaySeconds: 10,
        payload: { fromAddress: aliasAddress, to: ["sched@example.net"], subject: "big", text: bigText },
      },
      bucket,
    );
    const beforeRow = await db.prepare(`SELECT payload_json FROM scheduled_sends WHERE id = ?1`).bind(id).first<{ payload_json: string }>();
    const r2Key = JSON.parse(beforeRow!.payload_json).r2PayloadKey as string;
    expect(await bucket.head(r2Key)).not.toBeNull();

    // Simulate active claim: cancel must return false and preserve R2 object.
    await db.prepare(`UPDATE scheduled_sends SET error = '__CLAIM__:active-lock' WHERE id = ?1`).bind(id).run();
    expect(await cancelScheduledSend(db, id, bucket)).toBe(false);
    expect(await bucket.head(r2Key)).not.toBeNull();

    // Clear claim and force a throw during send: claim is released and R2 payload remains intact for retry.
    await db.prepare(`UPDATE scheduled_sends SET error = NULL WHERE id = ?1`).bind(id).run();
    const throwingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM aliases")) throw new Error("temporary DB hiccup");
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    await expect(processScheduledSend({ ...env, DB: throwingDb }, id)).rejects.toThrow("temporary DB hiccup");
    vi.restoreAllMocks();
    const afterThrow = await db.prepare(`SELECT state, error FROM scheduled_sends WHERE id = ?1`).bind(id).first<{ state: string; error: string | null }>();
    expect(afterThrow).toEqual({ state: "WAITING", error: null });
    expect(await bucket.head(r2Key)).not.toBeNull();
  });
});
