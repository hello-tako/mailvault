import { describe, expect, it } from "vitest";
import { cancelSoon, mainCurrency } from "./Ledger";

describe("ledger main currency", () => {
  it("picks the currency paid in most often, not the one with the biggest digits", () => {
    const entries = [
      { currency: "VND", amountMinor: 245000 },
      { currency: "JPY", amountMinor: 1490 },
      { currency: "JPY", amountMinor: 450 },
      { currency: "JPY", amountMinor: 3280 },
      { currency: "USD", amountMinor: 500 },
    ];
    expect(mainCurrency(entries, [], [], [{ currency: "VND", amountMinor: 245000 }])).toBe("JPY");
  });

  it("ignores entries without an amount and falls back to subscriptions, then history", () => {
    expect(mainCurrency([{ currency: "VND", amountMinor: null }], [{ currency: "USD", status: "active" }], [], [])).toBe("USD");
    expect(
      mainCurrency([], [{ currency: "USD", status: "cancelled" }], [{ month: "2026-11", totals: [{ currency: "JPY", amountMinor: 900 }] }], []),
    ).toBe("JPY");
    expect(mainCurrency([], [], [], [])).toBeNull();
  });
});

describe("cancel button visibility", () => {
  it("shows on trials and on charges due within a week only", () => {
    expect(cancelSoon({ status: "trial", dueInDays: 20 })).toBe(true);
    expect(cancelSoon({ status: "active", dueInDays: 2 })).toBe(true);
    expect(cancelSoon({ status: "active", dueInDays: 7 })).toBe(true);
    expect(cancelSoon({ status: "active", dueInDays: 18 })).toBe(false);
    expect(cancelSoon({ status: "active", dueInDays: null })).toBe(false);
    expect(cancelSoon({ status: "active", dueInDays: -1 })).toBe(false);
    expect(cancelSoon({ status: "cancelled", dueInDays: 1 })).toBe(false);
  });
});
