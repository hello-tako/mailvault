import { SendStatus } from "@mailvault/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log, redactEmailForLog, safeErrorMessage } from "../../src/lib/logging";
import { newTraceId, retryDelaySeconds } from "../../src/lib/queue-retry";
import { assessEmailAuthAlignment, countSpfDnsLookups } from "../../src/mail/deliverability";
import { parseDeliveryEvent } from "../../src/mail/delivery";
import { renderTransactionalEmail, renderTransactionalText } from "../../src/mail/templates";
import { verifyEmailWebhookAuth } from "../../src/routes/webhooks";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("queue-retry helpers", () => {
  it("computes bounded exponential backoff delays", () => {
    expect(retryDelaySeconds(1)).toBe(15);
    expect(retryDelaySeconds(2)).toBe(30);
    expect(retryDelaySeconds(3)).toBe(60);
    expect(retryDelaySeconds(4)).toBe(120);
    expect(retryDelaySeconds(20)).toBe(900);
    expect(retryDelaySeconds(0, 10, 100)).toBe(10);
    expect(retryDelaySeconds(undefined, 10, 100)).toBe(10);
  });

  it("generates prefixed compact trace IDs", () => {
    const id = newTraceId("mail");
    expect(id).toMatch(/^mail_[0-9a-f]{16}$/);
    expect(id).not.toBe(newTraceId("mail"));
  });
});

describe("logging redaction and error scrubbing", () => {
  it("preserves errorCode and code while redacting sensitive secrets and OTP fields", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    log.warn("test_event", {
      code: "E_RECIPIENT_SUPPRESSED",
      errorCode: "DAILY_LIMIT",
      password: "s3cr3t-password",
      resetUrl: "https://mail.tung.codes/#/reset?token=abc",
      api_key: "sk-live-123",
      otp_code: "123456",
      html: "<p>private</p>",
      nested: { client_secret: "cs-999", ok: true },
    });
    const payload = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, any>;
    expect(payload.code).toBe("E_RECIPIENT_SUPPRESSED");
    expect(payload.errorCode).toBe("DAILY_LIMIT");
    expect(payload.password).toBe("[redacted]");
    expect(payload.resetUrl).toBe("[redacted]");
    expect(payload.api_key).toBe("[redacted]");
    expect(payload.otp_code).toBe("[redacted]");
    expect(payload.html).toBe("[redacted]");
    expect(payload.nested).toEqual({ client_secret: "[redacted]", ok: true });
  });

  it("scrubs bearer tokens, query params, and session tokens from safeErrorMessage", () => {
    const msg = safeErrorMessage(
      new Error("Upstream 401 Authorization: Bearer superSecretToken1234 at https://x.test/cb?token=tok999&a=1 mv_sess_abcdef123456"),
    );
    expect(msg).not.toContain("superSecretToken1234");
    expect(msg).not.toContain("tok999");
    expect(msg).not.toContain("abcdef123456");
    expect(msg).toContain("Bearer [redacted]");
    expect(msg).toContain("token=[redacted]");
    expect(msg).toContain("mv_sess_[redacted]");
  });

  it("masks email local-parts in redactEmailForLog", () => {
    expect(redactEmailForLog("Alice.Smith@Example.COM")).toBe("*@example.com");
    expect(redactEmailForLog("")).toBe("unknown");
    expect(redactEmailForLog("not-an-email")).toBe("redacted");
  });
});

describe("deliverability alignment diagnostics", () => {
  it("counts RFC 7208 SPF DNS-querying mechanisms accurately", () => {
    expect(
      countSpfDnsLookups("v=spf1 include:_spf.mx.cloudflare.net include:_spf.google.com ip4:1.2.3.4 a mx -all"),
    ).toBe(4);
    expect(countSpfDnsLookups("v=spf1 ip4:1.2.3.4 ip6:2001:db8::/32 ~all")).toBe(0);
  });

  it("grades a fully aligned Cloudflare domain as A (100)", () => {
    const report = assessEmailAuthAlignment({
      domain: "tung.codes",
      sendingVia: "send.tung.codes",
      records: [
        { type: "MX", name: "tung.codes", content: "route1.mx.cloudflare.net", priority: 10 },
        { type: "MX", name: "tung.codes", content: "route2.mx.cloudflare.net", priority: 20 },
        { type: "MX", name: "tung.codes", content: "route3.mx.cloudflare.net", priority: 30 },
        { type: "TXT", name: "tung.codes", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' },
        { type: "CNAME", name: "cf2026._domainkey.send.tung.codes", content: "dkim.cloudflare.net" },
        {
          type: "TXT",
          name: "_dmarc.tung.codes",
          content: "v=DMARC1; p=quarantine; rua=mailto:dmarc@tung.codes; adkim=r; aspf=r; pct=100",
        },
        { type: "TXT", name: "_mta-sts.tung.codes", content: "v=STSv1; id=20261217000000" },
        { type: "TXT", name: "_smtp._tls.tung.codes", content: "v=TLSRPTv1; rua=mailto:tls-rpt@tung.codes" },
      ],
    });
    expect(report.score).toBe(100);
    expect(report.grade).toBe("A");
    expect(report.dmarcPolicy).toBe("quarantine");
    expect(report.spfLookups).toBe(1);
    expect(report.recommendations).toEqual([]);
  });

  it("flags multiple SPF records, mixed MX, missing DKIM, and p=none DMARC", () => {
    const report = assessEmailAuthAlignment({
      domain: "example.org",
      records: [
        { type: "MX", name: "example.org", content: "route1.mx.cloudflare.net", priority: 10 },
        { type: "MX", name: "example.org", content: "aspmx.l.google.com", priority: 5 },
        { type: "TXT", name: "example.org", content: "v=spf1 include:_spf.google.com ~all" },
        { type: "TXT", name: "example.org", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
        { type: "TXT", name: "_dmarc.example.org", content: "v=DMARC1; p=none" },
      ],
    });
    expect(report.grade).toBe("F");
    expect(report.checks.find((c) => c.id === "mx")?.status).toBe("warn");
    expect(report.checks.find((c) => c.id === "spf")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "dkim")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "dmarc")?.status).toBe("warn");
    expect(report.recommendations.length).toBeGreaterThanOrEqual(4);
  });
});

describe("transactional email templates", () => {
  it("escapes HTML, rejects javascript: links, and emits plain-text parity", () => {
    const input = {
      tone: "warning" as const,
      heading: "Alert <script>xss</script>",
      bodyLines: ["Line one & two"],
      metaRows: [{ label: "Pipeline", value: "ingest-commit" }],
      cta: { label: "Open", url: "javascript:alert(1)" },
      footnote: "Footer note",
    };
    const html = renderTransactionalEmail(input);
    const text = renderTransactionalText(input);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="#"');
    expect(html).toContain("ingest-commit");
    expect(text).toContain("Pipeline: ingest-commit");
    expect(text).toContain("Footer note");
  });
});

describe("delivery event parser & webhook auth", () => {
  it("accepts numeric smtpStatusCode without breaking string shape", () => {
    const parsed = parseDeliveryEvent({
      type: "cf.email.sending.message.bounced",
      payload: {
        messageId: "msg-num-1",
        recipient: "bob@example.net",
        delivery: { status: "bounced", smtpStatusCode: 550, smtpResponse: "550 5.1.1 user unknown" },
      },
    });
    expect(parsed).toEqual({
      providerMessageId: "msg-num-1",
      recipient: "bob@example.net",
      status: SendStatus.Bounced,
      smtpCode: "550",
      detail: "550 5.1.1 user unknown",
    });
  });

  it("verifies HMAC-SHA256 signatures and Bearer tokens in constant time", async () => {
    const secret = "whsec_test_secret_123456";
    const body = JSON.stringify({ type: "cf.email.sending.message.delivered", payload: {} });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
    const sigHex = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

    expect(
      await verifyEmailWebhookAuth(secret, new Headers({ "x-mailvault-signature": `sha256=${sigHex}` }), body),
    ).toBe(true);
    expect(
      await verifyEmailWebhookAuth(secret, new Headers({ "x-mailvault-signature": `sha256=${"0".repeat(64)}` }), body),
    ).toBe(false);
    expect(
      await verifyEmailWebhookAuth(secret, new Headers({ authorization: `Bearer ${secret}` }), body),
    ).toBe(false);
    expect(
      await verifyEmailWebhookAuth(secret, new Headers({ authorization: "Bearer wrong" }), body),
    ).toBe(false);
    expect(await verifyEmailWebhookAuth(secret, new Headers(), body)).toBe(false);

    // Optional timestamped HMAC signature (within ±300s accepted, stale rejected)
    const nowTs = String(Math.floor(Date.now() / 1000));
    const tsSigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${nowTs}.${body}`));
    const tsSigHex = [...new Uint8Array(tsSigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(
      await verifyEmailWebhookAuth(
        secret,
        new Headers({ "x-mailvault-timestamp": nowTs, "x-mailvault-signature": `sha256=${tsSigHex}` }),
        body,
      ),
    ).toBe(true);
    const oldTs = String(Math.floor(Date.now() / 1000) - 900);
    const oldSigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${oldTs}.${body}`));
    const oldSigHex = [...new Uint8Array(oldSigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(
      await verifyEmailWebhookAuth(
        secret,
        new Headers({ "x-mailvault-timestamp": oldTs, "x-mailvault-signature": `sha256=${oldSigHex}` }),
        body,
      ),
    ).toBe(false);
  });
});
