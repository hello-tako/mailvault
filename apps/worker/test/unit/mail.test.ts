import { describe, expect, it } from "vitest";
import { CreateAliasSchema, LocalPartMode, localPartProblem, normalizeLocalPartInput } from "@mailvault/shared";
import { extractOtp } from "../../src/mail/otp";
import { extractLinks } from "../../src/mail/links";
import { normalizeDomain, normalizeLookupAddress, splitAddress } from "../../src/mail/normalize";
import { buildPreview, stripHtmlToText } from "../../src/mail/preview";
import { sanitizeFilename } from "../../src/lib/filename";
import { assessMx, detectProvider, isCloudflareRoutingMx } from "../../src/provisioning/mx";
import { sanitizeEmailHtml } from "../../src/security/sanitize-html";

describe("recipient normalization", () => {
  it("lowercases domain and local part deterministically", () => {
    expect(normalizeLookupAddress("GitHub-AbC@Example.com")).toBe("github-abc@example.com");
    expect(normalizeDomain("ExAmPlE.COM")).toBe("example.com");
  });
  it("splits at the last @ and flags malformed addresses", () => {
    expect(splitAddress("a@b@example.com").local).toBe("a@b");
    expect(splitAddress("a@b@example.com").domain).toBe("example.com");
    expect(splitAddress("no-at-sign").valid).toBe(false);
    expect(splitAddress("@example.com").valid).toBe(false);
  });
});

describe("OTP extraction", () => {
  it("surfaces a contextual 6-digit code with high confidence", () => {
    const codes = extractOtp("Your verification code is 593821. It expires in 10 minutes.");
    const match = codes.find((c) => c.value === "593821");
    expect(match).toBeTruthy();
    expect(match!.kind).toBe("numeric");
    expect(match!.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it("does not treat dates, prices or phone numbers as codes", () => {
    const noise = extractOtp("Invoice #2026 dated 2026-09-19 for $1,299.00. Call 555-123-4567 for support.");
    for (const bad of ["2026", "0919", "1299", "1234", "4567"]) {
      expect(noise.some((c) => c.value === bad && c.confidence >= 0.5)).toBe(false);
    }
  });
});

describe("verification link extraction", () => {
  it("ranks verification links above tracking links and exposes hostname", () => {
    const links = extractLinks(
      "Confirm your account at https://accounts.example.com/verify?token=abc",
      '<a href="https://news.example.com/newsletter">Newsletter</a><a href="https://app.example.com/reset-password">Reset</a>',
    );
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]!.hostname).toBeTruthy();
    expect(links.some((l) => /verify|reset/.test(l.url))).toBe(true);
    // Scored descending.
    for (let i = 1; i < links.length; i++) {
      expect(links[i - 1]!.score).toBeGreaterThanOrEqual(links[i]!.score);
    }
  });

  it("returns no links for body without URLs", () => {
    expect(extractLinks("no urls here").length).toBe(0);
  });
});

describe("preview + html->text", () => {
  it("strips tags and collapses whitespace", () => {
    expect(stripHtmlToText("<p>Hello   <b>world</b></p>")).toContain("Hello");
    expect(buildPreview(null, "<div>Some long text here</div>")).toContain("Some long text");
  });
});

describe("attachment filename safety", () => {
  it("removes traversal and control characters, keeps a basename", () => {
    expect(sanitizeFilename("../../etc/passwd")).not.toContain("/");
    expect(sanitizeFilename("../../etc/passwd")).not.toContain("..");
    expect(sanitizeFilename('invoice".exe')).not.toContain('"');
    expect(sanitizeFilename("report.pdf")).toBe("report.pdf");
  });
});

describe("MX assessment (section 7)", () => {
  it("flags foreign provider MX and marks not clear for us", () => {
    const a = assessMx([{ content: "aspmx.l.google.com", priority: 1 }]);
    expect(a.foreign.length).toBe(1);
    expect(a.foreign[0]!.provider).toBe("Google Workspace");
    expect(a.clearForUs).toBe(false);
    expect(detectProvider("aspmx.l.google.com")).toBeTruthy();
  });
  it("recognizes Cloudflare routing MX as ours", () => {
    expect(isCloudflareRoutingMx("route1.mx.cloudflare.net")).toBe(true);
    const a = assessMx([{ content: "route2.mx.cloudflare.net", priority: 20 }]);
    expect(a.cloudflareRouting).toBe(1);
    expect(a.clearForUs).toBe(true);
  });
  it("does not mistake an SPF record that mentions our include target for routing MX", () => {
    // A takeover reads every record type in the zone; a substring match here would make
    // the provisioner believe Cloudflare's MX is already published and skip enabling it.
    expect(isCloudflareRoutingMx("v=spf1 include:_spf.mx.cloudflare.net ~all")).toBe(false);
    expect(assessMx([{ content: "v=spf1 include:_spf.mx.cloudflare.net ~all", priority: 0 }]).cloudflareRouting).toBe(0);
  });
  it("treats an empty MX set as clear to provision", () => {
    const a = assessMx([]);
    expect(a.clearForUs).toBe(true);
    expect(a.total).toBe(0);
  });
  it("names the providers seen in a real account rather than calling them unknown", () => {
    // Hostnames captured from live zones during V1 onboarding.
    const byHost: Array<[string, string]> = [
      ["mx00.ionos.com", "IONOS"],
      ["mx01.ionos.com", "IONOS"],
      ["feedback-smtp.ap-northeast-1.amazonses.com", "Amazon SES"],
      ["inbound-smtp.ap-northeast-1.amazonaws.com", "Amazon SES"],
      ["mx.zoho.com", "Zoho"],
    ];
    for (const [host, provider] of byHost) {
      expect(detectProvider(host), host).toBe(provider);
    }
  });
  it("refuses a zone whose MX mixes Cloudflare routing with a foreign provider", () => {
    const a = assessMx([
      { content: "route1.mx.cloudflare.net", priority: 36 },
      { content: "mx.zoho.com", priority: 10 },
    ]);
    expect(a.cloudflareRouting).toBe(1);
    expect(a.foreign.length).toBe(1);
    expect(a.clearForUs).toBe(false);
    expect(a.providers).toContain("Zoho");
  });
});

describe("email HTML sanitization (section 19)", () => {
  it("drops scripts, event handlers and javascript: URLs", () => {
    const out = sanitizeEmailHtml(
      `<p>Hello</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src="x" onerror="evil()">`,
    );
    expect(out).not.toContain("<script");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("onerror");
    expect(out).toContain("Hello");
  });
  it("removes a dropped element's text, not just its tag", () => {
    const out = sanitizeEmailHtml(
      '<p>Hi</p><script>alert("debris")</script><style>a{color:red}</style><iframe>fallback</iframe><p>Bye</p>',
    );
    expect(out).not.toContain("debris");
    expect(out).not.toContain("fallback");
    expect(out).not.toContain("color:red");
    expect(out).toContain("Hi");
    expect(out).toContain("Bye");
    // An unclosed raw-text element swallows the rest, exactly as a browser would.
    expect(sanitizeEmailHtml("<p>Hi</p><script>alert(1)")).not.toContain("alert");
  });
  it("blocks remote images by default, allows when opted in", () => {
    const blocked = sanitizeEmailHtml('<img src="https://track.example/o.gif">');
    expect(blocked).not.toContain("track.example");
    const allowed = sanitizeEmailHtml('<img src="https://track.example/o.gif">', { allowRemoteImages: true });
    expect(allowed).toContain("track.example");
  });
  it("forces safe external links", () => {
    const out = sanitizeEmailHtml('<a href="https://example.com/verify">go</a>');
    expect(out).toContain('rel="');
    expect(out).toContain("noopener");
  });
  it("keeps character references and escapes only bare ampersands", () => {
    // Real GitHub footers are full of these; double-escaping printed them as literal text.
    const out = sanitizeEmailHtml("GitHub, Inc. &#183; 88 Street&#160;CA & more &amp; done &#x30FB; &#107;");
    expect(out).toContain("&#183;");
    expect(out).toContain("&#160;");
    expect(out).toContain("&#x30FB;");
    expect(out).toContain("&#107;");
    expect(out).toContain("&amp; more");
    expect(out).toContain("&amp; done");
    expect(out).not.toContain("&amp;#");
  });
  it("drops a doctype instead of printing it as text", () => {
    const out = sanitizeEmailHtml("<!DOCTYPE html><html><body><p>Hi</p></body></html>");
    expect(out).not.toMatch(/doctype/i);
    expect(out).toContain("<p>Hi</p>");
  });
  it("marks blocked remote images and quoted history for the reader", () => {
    const out = sanitizeEmailHtml(
      '<img src="https://cdn.example/logo.png" width="120" alt="Logo"><img src="data:image/png;base64,iVBORw0KGgo=">' +
        '<div class="gmail_quote"><blockquote type="cite">old</blockquote></div><div id="divRplyFwdMsg">From: x</div>',
    );
    expect(out).toContain('alt="Logo" data-mv-blocked="1"');
    expect(out.match(/data-mv-blocked/g)?.length).toBe(1);
    expect(out).toContain('<div data-mv-quote="1"><blockquote data-mv-quote="1">old</blockquote></div>');
    expect(out).toContain('<div data-mv-quote="after">');
    // Once the owner allows images nothing is blocked, and a sender cannot forge the hints.
    expect(sanitizeEmailHtml('<img src="https://cdn.example/a.png">', { allowRemoteImages: true })).not.toContain(
      "data-mv-blocked",
    );
    expect(sanitizeEmailHtml('<p data-mv-quote="1" data-mv-blocked="1">x</p>')).toBe("<p>x</p>");
  });
  it("still neutralises markup smuggled as text", () => {
    const out = sanitizeEmailHtml("a &lt;b&gt; c <b>bold</b> & d");
    expect(out).toContain("&lt;b&gt;");
    expect(out).toContain("<b>bold</b>");
    expect(out).toContain("&amp; d");
  });
});

/*
 * A custom alias name is the one place the owner types an address by hand, so the rules
 * have to be both forgiving (case is not a mistake) and specific (one message per rule).
 * The previous behaviour was a single "Invalid local part" for six different causes, which
 * read as "the feature is broken".
 */
describe("custom alias names", () => {
  it("normalizes instead of rejecting", () => {
    expect(localPartProblem("Tung")).toBeNull();
    expect(normalizeLocalPartInput("  Tung JP  ")).toBe("tung jp");
    const parsed = CreateAliasSchema.safeParse({ domainId: "d1", mode: LocalPartMode.Custom, localPart: "Tung" });
    expect(parsed.success).toBe(true);
    expect((parsed.data as { localPart: string }).localPart).toBe("tung");
  });

  it("accepts the punctuation an address may legitimately contain", () => {
    for (const ok of ["github03", "a.b-c_1", "notify-85c7i9", "x"]) expect(localPartProblem(ok)).toBeNull();
  });

  it("names the one rule each rejection breaks", () => {
    expect(localPartProblem("")).toMatch(/enter the name/i);
    expect(localPartProblem("tùng")).toMatch(/“ù” is not allowed/);
    expect(localPartProblem("two words")).toMatch(/“\s” is not allowed|is not allowed/);
    expect(localPartProblem("a..b")).toMatch(/two dots/i);
    expect(localPartProblem("-lead")).toMatch(/cannot start/i);
    expect(localPartProblem("trail.")).toMatch(/cannot end/i);
    expect(localPartProblem("postmaster")).toMatch(/reserved/i);
    expect(localPartProblem("z".repeat(65))).toMatch(/at most 64/i);
  });

  it("returns the specific reason through the API schema, not a generic one", () => {
    const parsed = CreateAliasSchema.safeParse({ domainId: "d1", mode: LocalPartMode.Custom, localPart: "postmaster" });
    if (parsed.success) throw new Error("expected the reserved name to be rejected");
    const message = parsed.error.issues.map((i) => i.message).join(" ");
    expect(message).toMatch(/reserved for system addresses/i);
    expect(message).not.toContain("Invalid local part");
  });
});
