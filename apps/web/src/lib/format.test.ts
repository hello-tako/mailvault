import { describe, expect, it } from "vitest";
import { formatBytes, formatVnd, listTime, relativeTime, senderName } from "./format";

describe("formatBytes", () => {
  it("formats common magnitudes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
  it("treats null/undefined/negative as 0 B", () => {
    expect(formatBytes(null)).toBe("0 B");
    expect(formatBytes(undefined)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
  });
});

describe("relativeTime", () => {
  it("returns empty for missing input", () => {
    expect(relativeTime("")).toBe("");
    expect(relativeTime(null)).toBe("");
    expect(relativeTime(undefined)).toBe("");
  });
  it("buckets recent timestamps", () => {
    const now = Date.now();
    expect(relativeTime(new Date(now - 5_000).toISOString())).toBe("just now");
    expect(relativeTime(new Date(now - 5 * 60_000).toISOString())).toBe("5m ago");
    expect(relativeTime(new Date(now - 3 * 3_600_000).toISOString())).toBe("3h ago");
    expect(relativeTime(new Date(now - 2 * 86_400_000).toISOString())).toBe("2d ago");
  });
  it("buckets future timestamps without printing just now", () => {
    const now = Date.now();
    expect(relativeTime(new Date(now + 10_000).toISOString())).toBe("in 1m");
    expect(relativeTime(new Date(now + 5 * 60_000).toISOString())).toBe("in 5m");
    expect(relativeTime(new Date(now + 2 * 3_600_000).toISOString())).toBe("in 2h");
    expect(relativeTime(new Date(now + 3 * 86_400_000).toISOString())).toBe("in 3d");
    const far = new Date(now + 14 * 86_400_000).toISOString();
    expect(relativeTime(far)).not.toBe("just now");
    expect(relativeTime(far)).toMatch(/\d{4}/);
  });
});

describe("formatVnd", () => {
  it("formats VND amounts with Vietnamese locale separators", () => {
    expect(formatVnd(0)).toBe("0₫");
    expect(formatVnd(229_000)).toBe("229.000₫");
    expect(formatVnd(1_990_000)).toBe("1.990.000₫");
  });
});

describe("senderName", () => {
  it("prefers the display name", () => {
    expect(senderName("GitHub <noreply@github.com>", "x@y.z")).toBe("GitHub");
  });
  it("falls back to the address when no display name", () => {
    expect(senderName("noreply@github.com", "z")).toBe("noreply@github.com");
  });
  it("handles quoted display names", () => {
    expect(senderName('"Acme, Inc." <no-reply@acme.com>', "z")).toBe("Acme, Inc.");
  });
  it("falls back to the provided fallback", () => {
    expect(senderName(null, "envelope@host")).toBe("envelope@host");
  });
});

describe("listTime", () => {
  const now = new Date(2026, 11, 28, 10, 0);
  it("shows the clock for today", () => {
    expect(listTime(new Date(2026, 11, 28, 8, 5).toISOString(), now)).toBe("08:05");
  });
  it("shows a short date for older mail and nothing for bad input", () => {
    expect(listTime(new Date(2026, 8, 19, 8, 5).toISOString(), now)).toMatch(/19/);
    expect(listTime("", now)).toBe("");
    expect(listTime("nope", now)).toBe("");
  });
});
