import { describe, expect, it } from "vitest";
import { SAAS_PLAN_CATALOG } from "@mailvault/shared";
import { parsePlanLimits } from "../../src/saas/plan-limits";

describe("plan revision limits", () => {
  it("accepts only supported integer quota overrides", () => {
    expect(parsePlanLimits(JSON.stringify({
      seatsLimit: 4,
      domainsLimit: 12,
      aliasesLimit: 90,
      sendsPerDayLimit: 0,
      aiRequestsPerDay: 250,
      sharedInbox: true,
      tier: "AGENCY",
      name: "Forged plan",
    }))).toEqual({
      seatsLimit: 4,
      domainsLimit: 12,
      aliasesLimit: 90,
      sendsPerDayLimit: 0,
      aiRequestsPerDay: 250,
    });
  });

  it("falls back safely for corrupted, out-of-range or incompatible revisions", () => {
    expect(parsePlanLimits("{bad json")).toEqual({});
    expect(parsePlanLimits("null")).toEqual({});
    expect(parsePlanLimits("[]")).toEqual({});
    expect(parsePlanLimits(JSON.stringify({
      seatsLimit: 0,
      domainsLimit: -1,
      aliasesLimit: 10001,
      sendsPerDayLimit: 2.5,
      aiRequestsPerDay: "200",
    }))).toEqual({});
  });

  it("returns a complete quota object for revision history consumers", () => {
    expect(parsePlanLimits(JSON.stringify({ sendsPerDayLimit: 400 }), SAAS_PLAN_CATALOG.PRO)).toEqual({
      seatsLimit: 3,
      domainsLimit: 5,
      aliasesLimit: 50,
      sendsPerDayLimit: 400,
      aiRequestsPerDay: 100,
    });
  });
});
