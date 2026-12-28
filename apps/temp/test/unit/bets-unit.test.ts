import { describe, expect, test } from "vitest";
import { parseSiteQuery, registrable, siteLabel } from "../../src/ingest/site";
import { DATACENTER_ASNS, ipPrefix, networkOf } from "../../src/guard/network";
import { acceptedSite } from "../../src/acceptance";
import { DEFAULT_ALLOWED_ORIGINS, isForbiddenPoolDomain, originAllowed } from "../../src/config";
import { Opener, importInboxPrivate, importSealPublic, newInboxKey, packPrivate, sealer, unpackPrivate } from "../../src/seal";
import type { Env } from "../../src/env";

describe("site normalisation (Acceptance Map)", () => {
  test.each([
    ["mail.notion.so", "notion.so"],
    ["noreply.shopee.co.th", "shopee.co.th"],
    ["info.vietcombank.com.vn", "vietcombank.com.vn"],
    ["mercari.jp", "mercari.jp"],
    ["accounts.google.com", "google.com"],
    ["a.b.example.co.uk", "example.co.uk"],
  ])("%s → %s", (h, r) => expect(registrable(h)).toBe(r));

  test("labels and typed queries", () => {
    expect(siteLabel("shopee.co.th")).toBe("shopee");
    expect(parseSiteQuery("Shopee VN")).toEqual({ label: "shopee", site: null });
    expect(parseSiteQuery("https://www.discord.com/register")).toEqual({ label: "discord", site: "discord.com" });
    expect(parseSiteQuery("me@mail.notion.so")).toEqual({ label: "notion", site: "notion.so" });
    expect(parseSiteQuery("")).toBeNull();
    expect(parseSiteQuery("<script>.x")).toBeNull();
  });

  test("only authenticated senders count; forged From does not", () => {
    const a = (dkim: string | null, d: string | null, dmarc: string | null) => ({ spf: null, dkim, dmarc, dkimDomain: d });
    expect(acceptedSite("noreply@discord.com", a(null, null, "pass"), false)).toBe("discord.com");
    expect(acceptedSite("a@mail.notion.so", a("pass", "notion.so", null), false)).toBe("notion.so");
    expect(acceptedSite("hi@shopee.vn", a("pass", "sendgrid.net", "none"), false)).toBeNull();
    expect(acceptedSite("noreply@discord.com", a("none", null, "none"), false)).toBeNull();
    expect(acceptedSite("noreply@discord.com", a(null, null, "pass"), true)).toBeNull();
  });
});

describe("people-only network layer", () => {
  test("prefixes", () => {
    expect(ipPrefix("203.0.113.77")).toBe("203.0.113.0/24");
    expect(ipPrefix("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::/48");
    expect(ipPrefix("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(ipPrefix(null)).toBeNull();
    expect(ipPrefix("junk")).toBeNull();
  });
  test("hosting ASNs are flagged; consumer ISPs and WARP are not", () => {
    for (const asn of [16509, 15169, 8075, 14061, 24940, 16276]) expect(DATACENTER_ASNS.has(asn)).toBe(true);
    for (const asn of [7552, 45899, 18403, 2516, 4713, 13335]) expect(DATACENTER_ASNS.has(asn)).toBe(false);
    const req = Object.assign(new Request("https://x/", { headers: { "cf-connecting-ip": "1.2.3.4" } }), { cf: { asn: 16509 } });
    expect(networkOf(req)).toEqual({ asn: 16509, datacenter: true, prefix: "1.2.3.0/24" });
  });
});

describe("CORS allowlist", () => {
  test("landing origins only; never pool domains; localhost only in dev", () => {
    const prod = { ENVIRONMENT: "production" } as Env;
    for (const o of DEFAULT_ALLOWED_ORIGINS) {
      expect(originAllowed(prod, o)).toBe(true);
      expect(isForbiddenPoolDomain(new URL(o).hostname)).toBe(true);
    }
    expect(originAllowed(prod, "https://cskh.dev")).toBe(false);
    expect(originAllowed(prod, "http://localhost:5173")).toBe(false);
    expect(originAllowed({ ENVIRONMENT: "dev" } as Env, "http://127.0.0.1:8813")).toBe(true);
    expect(originAllowed({ ENVIRONMENT: "production", ALLOWED_ORIGINS: "https://preview.example, javascript:x" } as Env, "https://preview.example")).toBe(true);
    expect(originAllowed(prod, null)).toBe(false);
  });
});

describe("Sealed Inbox envelope", () => {
  test("round trip, AAD binds part + address, packed key survives the QR fragment", async () => {
    const k = await newInboxKey();
    const sl = await sealer(await importSealPublic(k.publicRaw), "a.b.c@x.example");
    const env = await sl.seal("head", new TextEncoder().encode('{"otp":"1"}'));
    expect(env[0]).toBe(1);
    expect(env.length).toBe(94 + 11 + 16);
    const jwk = unpackPrivate(packPrivate(k.privateJwk))!;
    const op = new Opener(await importInboxPrivate(jwk), "a.b.c@x.example");
    expect(await op.openJson("head", env)).toEqual({ otp: "1" });
    await expect(op.open("raw", env)).rejects.toThrow();
    const tampered = env.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    await expect(op.open("head", tampered)).rejects.toThrow();
  });
});
