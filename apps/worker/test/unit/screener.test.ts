import { describe, expect, it } from "vitest";
import {
  canonicalDomain,
  domainCandidates,
  isPublicMailDomain,
  normalizeDecisionDomain,
  screenerExempt,
  senderAddressOf,
  senderDomainOfAddress,
  senderNameOf,
} from "../../src/mail/screener";

describe("screener sender parsing", () => {
  it("takes the angle-addr, lower-cased", () => {
    expect(senderAddressOf('"Linh Pham" <Linh@Atelier.Example>')).toBe("linh@atelier.example");
    expect(senderAddressOf("Plain@Bare.example")).toBe("plain@bare.example");
  });

  it("ignores an address hidden in a quoted display name", () => {
    expect(senderAddressOf('"boss@bank.example" <evil@phish.example>')).toBe("evil@phish.example");
  });

  it("refuses empty, ambiguous and malformed headers", () => {
    expect(senderAddressOf(null)).toBeNull();
    expect(senderAddressOf("")).toBeNull();
    expect(senderAddressOf("<a@x.example> <b@y.example>")).toBeNull();
    expect(senderAddressOf("not an address")).toBeNull();
    expect(senderAddressOf("a@localhost")).toBeNull();
  });

  it("spells IDN domains one way and drops a trailing root dot", () => {
    expect(senderAddressOf("info@Bücher.Example")).toBe("info@xn--bcher-kva.example");
    expect(senderAddressOf("<info@xn--bcher-kva.example>")).toBe("info@xn--bcher-kva.example");
    expect(senderAddressOf("a@corp.example.")).toBe("a@corp.example");
    expect(senderAddressOf("mailto:A@B.example")).toBe("a@b.example");
    expect(canonicalDomain("Bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("reads the display name", () => {
    expect(senderNameOf('"Chị Hoa · Kế toán" <hoa@corp.example>')).toBe("Chị Hoa · Kế toán");
    expect(senderNameOf("Mẹ <me@family.example>")).toBe("Mẹ");
    expect(senderNameOf("bare@x.example")).toBeNull();
  });

  it("splits the domain", () => {
    expect(senderDomainOfAddress("a@Mail.Corp.example")).toBe("mail.corp.example");
  });
});

describe("screener domain rules", () => {
  it("knows public mailbox providers", () => {
    expect(isPublicMailDomain("Gmail.com")).toBe(true);
    expect(isPublicMailDomain("docomo.ne.jp")).toBe(true);
    expect(isPublicMailDomain("atelier-k.jp")).toBe(false);
  });

  it("normalises domain decisions", () => {
    expect(normalizeDecisionDomain("@Corp.Example.")).toBe("corp.example");
    expect(normalizeDecisionDomain("nodot")).toBeNull();
    expect(normalizeDecisionDomain("a..b.example")).toBeNull();
    expect(normalizeDecisionDomain("@Bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("lists every parent domain a decision could sit on, most specific first", () => {
    expect(domainCandidates("a.mail.corp.example")).toEqual(["a.mail.corp.example", "mail.corp.example", "corp.example"]);
    expect(domainCandidates("corp.example")).toEqual(["corp.example"]);
    expect(domainCandidates("localhost")).toEqual([]);
  });
});

describe("screener exemptions", () => {
  const base = { senderKey: "a@b.example", hasCode: false, spoofed: false, filedByRule: false };
  it("screens a plain first-time message", () => {
    expect(screenerExempt(base)).toBe(false);
  });
  it.each([
    ["no sender", { senderKey: null }],
    ["a one-time code", { hasCode: true }],
    ["a spoofed sender (keeps the Khác treatment)", { spoofed: true }],
    ["filed by the owner's rule", { filedByRule: true }],
  ])("never screens %s", (_label, patch) => {
    expect(screenerExempt({ ...base, ...patch })).toBe(true);
  });
});
