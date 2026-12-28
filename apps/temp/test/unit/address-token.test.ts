import { describe, expect, test } from "vitest";
import { B32, canonicalize, generateAddress, verifyAddress } from "../../src/ingest/address";
import { ADJECTIVES, NOUNS } from "../../src/ingest/words";
import { bearerFrom, mintToken, parseToken, tokenHash, verifySecret } from "../../src/token";

const KEY = "unit-test-key-0123456789abcdef";
const H = 3_600_000;
const MAX = 2 * H + 10 * 60_000;

describe("address (HMAC + hour slot)", () => {
  test("generated addresses verify, are lowercase and well-formed", async () => {
    const now = Date.UTC(2026, 11, 28, 3, 15);
    for (let i = 0; i < 50; i++) {
      const g = await generateAddress(KEY, "sunbox.example", now);
      expect(g.address).toMatch(/^[a-z]+\.[a-z]+\.[0-9a-z]{6}@sunbox\.example$/);
      const v = await verifyAddress(KEY, g.address, MAX, now + 30 * 60_000);
      expect(v.ok).toBe(true);
    }
  });

  test("wrong key, wrong domain, tampered tail → bad_mac", async () => {
    const now = Date.now();
    const g = await generateAddress(KEY, "sunbox.example", now);
    expect((await verifyAddress("other-key-0123456789abcdef", g.address, MAX, now)).ok).toBe(false);
    expect(await verifyAddress(KEY, g.local + "@mailpop.test", MAX, now)).toEqual({ ok: false, reason: "bad_mac" });
    const last = g.local.slice(-1);
    const swapped = g.local.slice(0, -1) + (last === "a" ? "b" : "a");
    expect((await verifyAddress(KEY, swapped + "@sunbox.example", MAX, now)).ok).toBe(false);
  });

  test("slot age: valid until hard cap + grace + 1 h slot, expired after; 32 h ring wraps", async () => {
    const created = Date.UTC(2026, 11, 28, 10, 59);
    const g = await generateAddress(KEY, "sunbox.example", created);
    const slotStart = Math.floor(created / H) * H;
    expect((await verifyAddress(KEY, g.address, MAX, slotStart + H + MAX - 1)).ok).toBe(true);
    expect(await verifyAddress(KEY, g.address, MAX, slotStart + H + MAX + 1)).toEqual({ ok: false, reason: "expired" });
    // 32 hours later the same slot char maps to a new hour → HMAC no longer matches
    expect((await verifyAddress(KEY, g.address, MAX, created + 32 * H)).ok).toBe(false);
  });

  test("+tag and case are canonicalised; junk is malformed", async () => {
    const now = Date.now();
    const g = await generateAddress(KEY, "sunbox.example", now);
    const tagged = g.local.toUpperCase() + "+netflix@SUNBOX.EXAMPLE";
    const v = await verifyAddress(KEY, tagged, MAX, now);
    expect(v.ok && v.address).toBe(g.address);
    expect(canonicalize("noat")).toBeNull();
    expect((await verifyAddress(KEY, "admin@sunbox.example", MAX, now)).ok).toBe(false);
    expect(B32).toHaveLength(32);
    expect(new Set(B32).size).toBe(32);
  });

  test("word lists are ASCII and long enough", () => {
    expect(ADJECTIVES.length).toBeGreaterThanOrEqual(150);
    expect(NOUNS.length).toBeGreaterThanOrEqual(150);
    for (const w of [...ADJECTIVES, ...NOUNS]) expect(w).toMatch(/^[a-z]{2,10}$/);
  });
});

describe("token", () => {
  test("mint → parse → verify; tampered secret fails (constant-time compare)", async () => {
    const { token, secret } = mintToken("mint.otter.7k2q@sunbox.example");
    const p = parseToken(token)!;
    expect(p.address).toBe("mint.otter.7k2q@sunbox.example");
    const h = await tokenHash(secret);
    expect(await verifySecret(p.secret, h)).toBe(true);
    const bad = new Uint8Array(p.secret);
    bad[0] = bad[0]! ^ 1;
    expect(await verifySecret(bad, h)).toBe(false);
  });

  test("rejects malformed tokens", () => {
    for (const t of [null, "", "mvt2.a.b", "mvt1.a", "mvt1.%%%.%%%", "mvt1.bm9wZQ.AAAA", "x".repeat(600)]) expect(parseToken(t)).toBeNull();
  });

  test("bearer from Authorization or WS subprotocol", () => {
    expect(bearerFrom(new Request("https://x/", { headers: { authorization: "Bearer mvt1.a.b" } }))).toBe("mvt1.a.b");
    expect(bearerFrom(new Request("https://x/", { headers: { "sec-websocket-protocol": "mvtemp.v1, bearer.mvt1.a.b" } }))).toBe("mvt1.a.b");
    expect(bearerFrom(new Request("https://x/"))).toBeNull();
  });
});
