import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { verifyTempClaim } from "../../src/lib/temp-claim";

/** Same vector as apps/temp/test/unit/claim.test.ts (the signer). */
const VECTOR = {
  secret: "claim-test-vector-secret-0123456789",
  ticket: "eyJsIjoibWludC5vdHRlciIsImxjIjoidmkiLCJleHAiOjE3OTg0MjA1MDB9.hpk9Ovk3UCl-pcgN2j7QJeumJKsJtkW3cIoVV5crM1Y",
  issuedAt: Date.UTC(2026, 11, 28, 1, 0, 0) / 1000,
};

async function sign(secret: string, body: unknown): Promise<string> {
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`claim.v1.${payload}`))).toString("base64url");
  return `${payload}.${sig}`;
}

describe("MailVault Temp claim tickets", () => {
  it("verifies the shared vector inside its 15-minute window", async () => {
    const r = await verifyTempClaim(VECTOR.secret, VECTOR.ticket, VECTOR.issuedAt + 60);
    expect(r).toEqual({ ok: true, claim: { local: "mint.otter", locale: "vi", exp: VECTOR.issuedAt + 900 } });
  });

  it("is off without a secret, and refuses tampering, expiry and junk", async () => {
    expect(await verifyTempClaim(undefined, VECTOR.ticket)).toEqual({ ok: false, reason: "disabled" });
    expect(await verifyTempClaim("short", VECTOR.ticket)).toEqual({ ok: false, reason: "disabled" });
    expect((await verifyTempClaim("another-secret-0123456789abcdef", VECTOR.ticket, VECTOR.issuedAt)).ok).toBe(false);
    expect(await verifyTempClaim(VECTOR.secret, VECTOR.ticket, VECTOR.issuedAt + 901)).toEqual({ ok: false, reason: "expired" });
    const [p, s] = VECTOR.ticket.split(".");
    const tampered = `${Buffer.from(JSON.stringify({ l: "evil.name", lc: "vi", exp: VECTOR.issuedAt + 900 })).toString("base64url")}.${s}`;
    expect(await verifyTempClaim(VECTOR.secret, tampered, VECTOR.issuedAt)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifyTempClaim(VECTOR.secret, `${p}`, VECTOR.issuedAt)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyTempClaim(VECTOR.secret, "a.b.c", VECTOR.issuedAt)).toEqual({ ok: false, reason: "malformed" });
    // validly signed but with a far-future exp or a hostile local part
    const now = VECTOR.issuedAt;
    expect((await verifyTempClaim(VECTOR.secret, await sign(VECTOR.secret, { l: "mint.otter", lc: "vi", exp: now + 86_400 }), now)).ok).toBe(false);
    expect(await verifyTempClaim(VECTOR.secret, await sign(VECTOR.secret, { l: "<script>", lc: "vi", exp: now + 60 }), now)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyTempClaim(VECTOR.secret, await sign(VECTOR.secret, { l: "mint.otter", lc: "fr", exp: now + 60 }), now)).toEqual({ ok: false, reason: "malformed" });
  });

  it("POST /api/saas/temp-claim is public, CSRF-guarded, and a no-op when unconfigured", async () => {
    const app = createApp();
    const req = (env: Record<string, unknown>, ticket: string, headers: Record<string, string> = { "x-mailvault": "1", origin: "https://mail.example" }) =>
      app.request("https://mail.example/api/saas/temp-claim", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ ticket }) }, env);

    const off = await req({}, VECTOR.ticket);
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ enabled: false });

    const now = Math.floor(Date.now() / 1000);
    const fresh = await sign(VECTOR.secret, { l: "calm.heron", lc: "ja", exp: now + 600 });
    const ok = await req({ TEMP_CLAIM_SECRET: VECTOR.secret }, fresh);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ enabled: true, valid: true, local: "calm.heron", locale: "ja" });

    const expired = await sign(VECTOR.secret, { l: "calm.heron", lc: "ja", exp: now - 60 });
    const bad = await req({ TEMP_CLAIM_SECRET: VECTOR.secret }, expired);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ enabled: true, valid: false, reason: "expired" });

    const csrf = await req({ TEMP_CLAIM_SECRET: VECTOR.secret }, fresh, { origin: "https://evil.example" });
    expect(csrf.status).toBeGreaterThanOrEqual(400);
  });
});
