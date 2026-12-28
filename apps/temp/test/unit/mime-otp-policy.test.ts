import { describe, expect, test } from "vitest";
import { MIME_BUDGET, decodeWords, mimeLite } from "../../src/ingest/mime-lite";
import { extractOtp } from "../../src/ingest/otp";
import { classifySender } from "../../src/ingest/sender-policy";

const enc = (s: string) => new TextEncoder().encode(s.replace(/\n/g, "\r\n"));
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("mime-lite", () => {
  test("Cloudflare Email Routing: SPF verdict comes from smtp.mailfrom, not the HELO identity", () => {
    const s = mimeLite(
      enc(`From: Ne <someone@gmail.com>
Subject: hi
Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com header.s=20230601 header.b=abc; dmarc=pass header.from=gmail.com policy.dmarc=none; spf=none (mx.cloudflare.net: no SPF records found for postmaster@mail-pl1-f170.google.com) smtp.helo=mail-pl1-f170.google.com; spf=pass (mx.cloudflare.net: domain of someone@gmail.com designates 209.85.214.170 as permitted sender) smtp.mailfrom=someone@gmail.com
Content-Type: text/plain; charset=utf-8

code 123456
`),
    );
    expect(s.auth.spf).toBe("pass");
    expect(s.auth.dkim).toBe("pass");
    expect(s.auth.dmarc).toBe("pass");
  });

  test("plain text with OTP in body, auth verdict, links", () => {
    const s = mimeLite(
      enc(`From: "Discord" <noreply@discord.com>
Subject: Verify your email
Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=discord.com; dmarc=pass
Content-Type: text/plain; charset=utf-8

Your verification code is 739102. Or click https://discord.com/verify?t=abc.
`),
    );
    expect(s.fromName).toBe("Discord");
    expect(s.fromAddr).toBe("noreply@discord.com");
    expect(s.otp?.code).toBe("739102");
    expect(s.links).toEqual([{ host: "discord.com", url: "https://discord.com/verify?t=abc" }]);
    expect(s.auth).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass", dkimDomain: "discord.com" });
    expect(s.spoof).toBe(false);
  });

  test("OTP in RFC 2047 subject wins (B and Q encodings)", () => {
    expect(decodeWords("=?utf-8?B?" + b64("Mã xác nhận của bạn") + "?=")).toBe("Mã xác nhận của bạn");
    expect(decodeWords("=?iso-8859-1?Q?caf=E9_ok?=")).toBe("café ok");
    const s = mimeLite(enc(`From: a@b.com\nSubject: =?utf-8?B?${b64("Mã OTP của bạn: 551234")}?=\nContent-Type: text/plain\n\nhello\n`));
    expect(s.subject).toBe("Mã OTP của bạn: 551234");
    expect(s.otp?.code).toBe("551234");
  });

  test("multipart/alternative nested in mixed, quoted-printable HTML-only fallback", () => {
    const raw = `From: x@y.com
Subject: hi
Content-Type: multipart/mixed; boundary="OUT"

--OUT
Content-Type: multipart/alternative; boundary=IN

--IN
Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: quoted-printable

<p>Your security code is <b>620=
913</b></p><a href=3D"https://acme.test/x">go</a>
--IN--
--OUT
Content-Type: application/pdf; name=a.pdf
Content-Disposition: attachment; filename=a.pdf
Content-Transfer-Encoding: base64

JVBERi0xLjQK
--OUT--
`;
    const s = mimeLite(enc(raw));
    expect(s.otp?.code).toBe("620913");
    expect(s.links[0]?.host).toBe("acme.test");
    expect(s.preview).toContain("Your security code is");
  });

  test("base64 body + ISO-2022-JP and Shift_JIS charsets", () => {
    const jis = Buffer.from([0x1b, 0x24, 0x42, 0x47, 0x27, 0x3e, 0x5a, 0x25, 0x33, 0x21, 0x3c, 0x25, 0x49, 0x1b, 0x28, 0x42]); // 認証コード
    const raw1 = Buffer.concat([
      Buffer.from("From: no-reply@rakuten.co.jp\r\nSubject: =?ISO-2022-JP?B?" + jis.toString("base64") + "?=\r\nContent-Type: text/plain; charset=ISO-2022-JP\r\n\r\n"),
      jis,
      Buffer.from(": 204816\r\n"),
    ]);
    const s1 = mimeLite(new Uint8Array(raw1));
    expect(s1.subject).toBe("認証コード");
    expect(s1.otp?.code).toBe("204816");

    const sjis = Buffer.from([0x8a, 0x6d, 0x94, 0x46, 0x83, 0x52, 0x81, 0x5b, 0x83, 0x68]); // 確認コード
    const raw2 = Buffer.concat([
      Buffer.from("From: a@b.jp\r\nSubject: x\r\nContent-Type: text/plain; charset=Shift_JIS\r\nContent-Transfer-Encoding: base64\r\n\r\n"),
      Buffer.from(Buffer.concat([sjis, Buffer.from(" 880417")]).toString("base64")),
    ]);
    const s2 = mimeLite(new Uint8Array(raw2));
    expect(s2.preview).toContain("確認コード");
    expect(s2.otp?.code).toBe("880417");
  });

  test("unknown charset falls back and flags client parse; byte caps hold", () => {
    const s = mimeLite(enc("From: a@b.c\nSubject: x\nContent-Type: text/plain; charset=x-nope\n\nabc\n"));
    expect(s.needsClientParse).toBe(true);
    const huge = enc("From: a@b.c\nSubject: x\nContent-Type: text/plain\n\n" + "lorem ipsum ".repeat(200_000));
    const t0 = performance.now();
    const s2 = mimeLite(huge);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(s2.preview.length).toBeLessThanOrEqual(160);
    expect(MIME_BUDGET.decodeBytes).toBe(32 * 1024);
  });

  test("spoof (dmarc=fail) hides the OTP", () => {
    const s = mimeLite(enc("From: a@bank.test\nSubject: code 123456\nAuthentication-Results: x; spf=fail; dkim=fail; dmarc=fail\nContent-Type: text/plain\n\nYour code is 123456\n"));
    expect(s.spoof).toBe(true);
    expect(s.otp).toBeNull();
  });
});

describe("otp copy", () => {
  test("picks codes, ignores phones/dates/prices", () => {
    expect(extractOtp("Your verification code is 482913")[0]?.value).toBe("482913");
    expect(extractOtp("認証コード：519274")[0]?.value).toBe("519274");
    expect(extractOtp("Call 0901234567 or pay $1999 on 2026-12-28").filter((c) => c.confidence >= 0.6)).toEqual([]);
  });
});

describe("sender policy", () => {
  test("banks, wallets, crypto and government senders are hidden", () => {
    expect(classifySender("otp@info.vietcombank.com.vn", null)).toBe("bank");
    expect(classifySender("x@promo.example", "paypal.com")).toBe("bank");
    expect(classifySender("noreply@e-gov.go.jp", null)).toBe("gov");
    expect(classifySender("a@irs.gov", null)).toBe("gov");
    expect(classifySender("noreply@dichvucong.gov.vn", null)).toBe("gov");
    expect(classifySender("notify@mail.notion.so", "notion.so")).toBeNull();
    expect(classifySender("hi@governance.io", null)).toBeNull();
  });
});
