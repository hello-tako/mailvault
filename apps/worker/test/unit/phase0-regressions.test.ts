import { describe, expect, it, vi } from "vitest";
import { AuthVerdict } from "@mailvault/shared";
import { AuthOutcome, assessAuth, bareDomain } from "../../src/mail/auth";
import { verifyDkim, verifyDmarcOnAlignedDkimFail } from "../../src/mail/dkim";
import { buildOutboundMime } from "../../src/mail/mime";
import { extractOtp } from "../../src/mail/otp";
import { assessMx, isApexDnsRecord } from "../../src/provisioning/mx";
import { MailboxHub, hubNameForActor } from "../../src/live/hub";
import { sanitizeEmailHtml } from "../../src/security/sanitize-html";
import type { Env } from "../../src/env";
import {
  controlledTxtResolver,
  createDkimKey,
  flipSignatureBit,
  signMessage,
} from "../compat/dkim-fixtures";

function decodeRfc2047(encoded: string): string {
  const unfolded = encoded.replace(/\r?\n[ \t]+/g, " ");
  const chunks: Uint8Array[] = [];
  const re = /=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(unfolded)) !== null) {
    const bin = atob(match[1] ?? "");
    chunks.push(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

describe("Phase 0 unit regressions", () => {
  it("prevents quoted display-name angle-bracket spoofing in bareDomain and assessAuth", () => {
    const forgedFrom = '"Security <attacker@evil.test>" <support@bank.test>';
    expect(bareDomain(forgedFrom)).toBe("bank.test");

    const assessment = assessAuth({
      authResults: [],
      headerFrom: forgedFrom,
      authorAddress: "support@bank.test",
      envelopeFrom: "bounce@evil.test",
      verifiedEvidence: [
        {
          mechanism: "dkim",
          outcome: AuthOutcome.Pass,
          domain: "evil.test",
          source: "cryptographic-verifier",
        },
      ],
    });
    expect(assessment.alignedPass.dkim).toBe(false);
    expect(assessment.verdict).toBe(AuthVerdict.Unverified);

    // Multi-address From (`authorAddress: null`) must never become TRUSTED.
    const multiFrom = assessAuth({
      authResults: [],
      headerFrom: "alice@bank.test, eve@evil.test",
      authorAddress: null,
      envelopeFrom: "alice@bank.test",
      verifiedEvidence: [
        {
          mechanism: "dkim",
          outcome: AuthOutcome.Pass,
          domain: "bank.test",
          source: "cryptographic-verifier",
        },
      ],
    });
    expect(multiFrom.verdict).not.toBe(AuthVerdict.Trusted);
  });

  it("marks aligned DKIM failure as SPOOFED when _dmarc publishes p=reject", async () => {
    const bankKey = createDkimKey("rsa-sha256", "s1", "bank.test");
    const rawSigned = signMessage(bankKey, {
      headers: [
        "From: Bank <alerts@bank.test>",
        "To: owner@vault.test",
        "Subject: Alert",
        "Date: Thu, 08 Oct 2026 00:00:00 +0000",
      ],
      body: "Original body.\r\n",
    });
    const tampered = flipSignatureBit(rawSigned);
    const dns = controlledTxtResolver([bankKey], {
      "_dmarc.bank.test": [["v=DMARC1; p=reject; rua=mailto:dmarc@bank.test"]],
    });

    const dkimEvidence = await verifyDkim(new TextEncoder().encode(tampered), {
      resolveTxt: dns.resolveTxt,
    });
    const dmarcEvidence = await verifyDmarcOnAlignedDkimFail(
      "alerts@bank.test",
      dkimEvidence,
      { resolveTxt: dns.resolveTxt },
    );
    const assessment = assessAuth({
      authResults: [],
      headerFrom: "Bank <alerts@bank.test>",
      authorAddress: "alerts@bank.test",
      envelopeFrom: "alerts@bank.test",
      verifiedEvidence: [...dkimEvidence, ...dmarcEvidence],
    });

    expect(assessment.verdict).toBe(AuthVerdict.Spoofed);
  });

  it("encodes long Vietnamese UTF-8 subjects without splitting multi-byte codepoints", () => {
    const subject =
      "Xác nhận đơn hàng đặc biệt của Nguyễn Văn Đồng — mã số #998877 với đầy đủ dấu tiếng Việt";
    const raw = buildOutboundMime({
      from: "hello@omnipos.tech",
      fromName: "Nguyễn Văn Đồng",
      to: ["customer@example.com"],
      subject,
      text: "Xin chào!",
      messageId: "msg-1@omnipos.tech",
      date: new Date("2026-10-08T00:00:00Z"),
    });
    const unfoldedHead = (raw.split("\r\n\r\n")[0] ?? "").replace(/\r\n[ \t]+/g, " ");
    const subjectHeader = unfoldedHead.match(/^Subject:\s*(.+)$/m)?.[1] ?? "";
    const decoded = decodeRfc2047(subjectHeader);
    expect(decoded).toBe(subject);
    expect(decoded).not.toContain("\uFFFD");
  });

  it("extracts alphanumeric and Vietnamese-labeled OTP codes accurately", () => {
    const vnCodes = extractOtp(
      "Mã xác thực tài khoản\nMã OTP của bạn là: 839201. Tuyệt đối không chia sẻ mã này.",
    );
    expect(vnCodes[0]?.value).toBe("839201");

    const alnumCodes = extractOtp(
      "Security verification code\nEnter your verification code AB12-CD34 to continue signing in.",
    );
    expect(alnumCodes.some((c) => c.value === "AB12-CD34")).toBe(true);
  });

  it("ignores subdomain MX and TXT records when assessing apex domain DNS", () => {
    expect(isApexDnsRecord("example.com", "example.com")).toBe(true);
    expect(isApexDnsRecord("@", "example.com")).toBe(true);
    expect(isApexDnsRecord("cf-bounce.send.example.com", "example.com")).toBe(false);

    const mx = assessMx(
      [
        { name: "example.com", content: "route1.mx.cloudflare.net", priority: 10 },
        { name: "sub.example.com", content: "aspmx.l.google.com", priority: 1 },
      ],
      "example.com",
    );
    expect(mx.cloudflareRouting).toBe(1);
    expect(mx.foreign).toHaveLength(0);
  });

  it("answers WebSocket keepalive pings via webSocketMessage and unifies hub routing", async () => {
    const state = {
      acceptWebSocket: vi.fn(),
      getWebSockets: () => [],
      setWebSocketAutoResponse: vi.fn(),
    } as unknown as DurableObjectState;
    const envEmpty = { ALLOWED_EMAILS: "" } as unknown as Env;
    const envAllow = { ALLOWED_EMAILS: "Owner@Example.com" } as unknown as Env;

    expect(hubNameForActor(envEmpty, "alice@team.test")).toBe("team");
    expect(hubNameForActor(envAllow, "Owner@Example.com")).toBe("owner@example.com");

    const hub = new MailboxHub(state, envEmpty);
    const sentFrames: string[] = [];
    const ws = { send: (msg: string) => sentFrames.push(msg), close: vi.fn() } as unknown as WebSocket;

    await hub.webSocketMessage(ws, '{"type":"ping"}');
    await hub.webSocketMessage(ws, "ping");
    expect(sentFrames).toEqual(['{"type":"pong"}', "pong"]);
  });

  it("strips dangerous CSS, MSO XML/title noise, and entity-encoded javascript URIs", () => {
    const dirty = [
      "<title>Leaked Title</title>",
      "<xml><o:OfficeDocumentSettings><o:AllowPNG/></o:OfficeDocumentSettings></xml>",
      '<a href="jav&#x09;ascript:alert(1)">Bad</a>',
      '<a href="#details">Jump</a>',
      '<div style="color: #222; background: url(https://evil.test/p.gif); margin-top: -999px">Safe text</div>',
    ].join("");
    const clean = sanitizeEmailHtml(dirty, { allowRemoteImages: false });
    expect(clean).not.toContain("Leaked Title");
    expect(clean).not.toContain("OfficeDocumentSettings");
    expect(clean).not.toContain("javascript");
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toContain("-999px");
    expect(clean).toContain('href="#details"');
    expect(clean).toContain("Safe text");
  });
});
