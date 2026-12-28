import { describe, expect, it } from "vitest";
import {
  firewallScore,
  firewallState,
  normalizeSiteInput,
  replacementPrefix,
  sameSite,
  siteOf,
} from "../../src/mail/alias-firewall";

describe("alias firewall: sites", () => {
  it("compares senders by registrable domain", () => {
    expect(siteOf("news.mail.shopee.vn")).toBe("shopee.vn");
    expect(siteOf("Mail.Example.co.jp.")).toBe("example.co.jp");
    expect(sameSite("mail.shop.example", "shop.example")).toBe(true);
    expect(sameSite("shop.example", "shopping.example")).toBe(false);
    expect(sameSite("", "shop.example")).toBe(false);
  });

  it("an IDN sender is the same site in either spelling", () => {
    expect(sameSite("bücher.example", "xn--bcher-kva.example")).toBe(true);
  });

  it("accepts a domain, a URL or an address for 'made for', and refuses junk", () => {
    expect(normalizeSiteInput("https://www.shopee.vn/buyer/login?x=1")).toBe("shopee.vn");
    expect(normalizeSiteInput("shopee.vn")).toBe("shopee.vn");
    expect(normalizeSiteInput("help@account.rakuten.co.jp")).toBe("rakuten.co.jp");
    expect(normalizeSiteInput("www.mercari.com/jp/")).toBe("mercari.com");
    expect(normalizeSiteInput("not a domain")).toBeNull();
    expect(normalizeSiteInput("localhost")).toBeNull();
    expect(normalizeSiteInput("")).toBeNull();
  });
});

describe("alias firewall: state", () => {
  const now = Date.parse("2026-12-28T00:00:00Z");
  it("no row or no window yet = learning; window passed = armed; off; burned wins", () => {
    expect(firewallState(null, now)).toBe("learning");
    expect(firewallState({ enabled: true, learnUntil: null, burnedAt: null }, now)).toBe("learning");
    expect(firewallState({ enabled: true, learnUntil: "2026-12-29T00:00:00Z", burnedAt: null }, now)).toBe("learning");
    expect(firewallState({ enabled: true, learnUntil: "2026-12-27T00:00:00Z", burnedAt: null }, now)).toBe("armed");
    expect(firewallState({ enabled: false, learnUntil: "2026-12-27T00:00:00Z", burnedAt: null }, now)).toBe("off");
    expect(firewallState({ enabled: false, learnUntil: null, burnedAt: "2026-12-27T00:00:00Z" }, now)).toBe("burned");
  });
});

describe("alias firewall: score", () => {
  it("is 100 and clean with no strangers, loses 25 per unreviewed stranger and 35 per blocked one", () => {
    expect(firewallScore({ state: "armed", foreign: 0, blocked: 0, held: 0, owners: 1 })).toEqual({ score: 100, level: "clean", leaks: 0, held: 0 });
    expect(firewallScore({ state: "armed", foreign: 1, blocked: 0, held: 2, owners: 1 })).toEqual({ score: 75, level: "watch", leaks: 1, held: 2 });
    expect(firewallScore({ state: "armed", foreign: 1, blocked: 1, held: 0, owners: 1 })).toEqual({ score: 40, level: "leaked", leaks: 2, held: 0 });
    expect(firewallScore({ state: "armed", foreign: 9, blocked: 0, held: 0, owners: 1 }).score).toBe(0);
  });
  it("has no score while it knows nothing yet, or when switched off", () => {
    expect(firewallScore({ state: "learning", foreign: 0, blocked: 0, held: 0, owners: 0 }).level).toBe("unknown");
    expect(firewallScore({ state: "off", foreign: 3, blocked: 0, held: 0, owners: 2 }).score).toBeNull();
  });
});

describe("alias firewall: replacement prefix", () => {
  it("uses the site's first label, else the old prefix, else nothing", () => {
    expect(replacementPrefix("shopee.vn", "x-abc123")).toBe("shopee");
    expect(replacementPrefix(null, "mercari-k2j9q1")).toBe("mercari");
    expect(replacementPrefix(null, "k2j9q1")).toBe("");
  });
});
