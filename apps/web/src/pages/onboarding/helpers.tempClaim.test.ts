import { describe, expect, it } from "vitest";
import { TEMP_CLAIM_KEY, readTempClaimLocal } from "./helpers";

const store = (v: string | null) => ({ getItem: (k: string) => (k === TEMP_CLAIM_KEY ? v : null) });

describe("readTempClaimLocal (onboarding prefill from a MailVault Temp claim)", () => {
  it("returns the verified local part while the ticket is valid", () => {
    expect(readTempClaimLocal(store(JSON.stringify({ local: "mint.otter", expiresAt: 2000 })), 1000)).toBe("mint.otter");
  });
  it("ignores day-old, missing, malformed or unsafe values", () => {
    expect(readTempClaimLocal(store(JSON.stringify({ local: "mint.otter", expiresAt: 500 })), 1000)).toBe("mint.otter");
    expect(readTempClaimLocal(store(JSON.stringify({ local: "mint.otter", expiresAt: 500 })), 500 + 86_400_001)).toBeNull();
    expect(readTempClaimLocal(store(null))).toBeNull();
    expect(readTempClaimLocal(store("{not json"))).toBeNull();
    expect(readTempClaimLocal(store(JSON.stringify({ local: 42 })))).toBeNull();
    expect(readTempClaimLocal(store(JSON.stringify({ local: "<b>" })))).toBe("b");
    expect(readTempClaimLocal(null)).toBeNull();
  });
});
