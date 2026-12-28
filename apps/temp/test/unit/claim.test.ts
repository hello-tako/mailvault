import { describe, expect, test } from "vitest";
import { signClaimTicket } from "../../src/claim";

/**
 * Shared vector with MailVault main (apps/worker/test/unit/temp-claim.test.ts). If either
 * side changes the ticket format, one of the two tests fails.
 */
export const VECTOR = {
  secret: "claim-test-vector-secret-0123456789",
  words: "mint.otter",
  lang: "vi",
  now: Date.UTC(2026, 11, 28, 1, 0, 0),
  ticket: "eyJsIjoibWludC5vdHRlciIsImxjIjoidmkiLCJleHAiOjE3OTg0MjA1MDB9.hpk9Ovk3UCl-pcgN2j7QJeumJKsJtkW3cIoVV5crM1Y",
};

describe("claim ticket", () => {
  test("matches the vector MailVault main verifies", async () => {
    expect(await signClaimTicket(VECTOR.secret, VECTOR.words, VECTOR.lang, VECTOR.now)).toBe(VECTOR.ticket);
  });
  test("payload carries only the suggested words, locale and expiry", async () => {
    const t = await signClaimTicket("x".repeat(32), "calm.heron", "ja", 0);
    const payload = JSON.parse(Buffer.from(t.split(".")[0]!, "base64url").toString("utf8"));
    expect(payload).toEqual({ l: "calm.heron", lc: "ja", exp: 900 });
  });
});
