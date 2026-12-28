import { describe, expect, it } from "vitest";
import { EXIT_COPY, EXIT_LANGS, fill, pickExitLang } from "./copy";
import { cleanGooglePassword, comparePrice, failureKey, formatBytes, importErrorKey, importProgress } from "./helpers";
import { en } from "../../lib/i18n-en";

describe("Gmail-exit copy", () => {
  it("has the same shape in VI, EN and JA", () => {
    const shape = (o: unknown): unknown =>
      Array.isArray(o) ? o.map(shape) : o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shape(v)])) : typeof o;
    const base = JSON.stringify(shape(EXIT_COPY.vi));
    for (const l of EXIT_LANGS) expect(JSON.stringify(shape(EXIT_COPY[l])), l).toBe(base);
  });

  it("has no empty strings and keeps placeholders aligned", () => {
    const strings = (o: unknown): string[] =>
      typeof o === "string" ? [o] : Array.isArray(o) ? o.flatMap(strings) : o && typeof o === "object" ? Object.values(o).flatMap(strings) : [];
    const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    const vi = strings(EXIT_COPY.vi);
    for (const l of EXIT_LANGS) {
      const list = strings(EXIT_COPY[l]);
      list.forEach((s, i) => {
        expect(s.trim(), `${l}#${i}`).not.toBe("");
        expect(ph(s), `${l}#${i}`).toBe(ph(vi[i]!));
      });
    }
  });

  it("picks ?lang= first, then the app language", () => {
    expect(pickExitLang("ja", "vi")).toBe("ja");
    expect(pickExitLang(null, "en")).toBe("en");
    expect(pickExitLang("xx", "vi")).toBe("vi");
    expect(fill("Save {amount}/mo", { amount: "$12" })).toBe("Save $12/mo");
  });
});

describe("per-account price hook", () => {
  it("one person with few addresses fits Free; a household saves against per-seat Workspace", () => {
    const one = comparePrice(1);
    expect(one.bestPlan).toBe("FREE");
    expect(one.savingUsd).toBe(7);
    const four = comparePrice(4);
    expect(four.bestPlan).toBe("PRO");
    expect(four.workspaceUsd).toBe(28);
    expect(four.savingUsd).toBe(28 - four.proUsd);
    expect(comparePrice(0).people).toBe(1);
  });
});

describe("importer view helpers", () => {
  it("computes progress, never 100% before done", () => {
    expect(importProgress({ total: 0, imported: 0, skippedDuplicate: 0, skippedLarge: 0, failed: 0, status: "running" }).indeterminate).toBe(true);
    expect(importProgress({ total: 10, imported: 10, skippedDuplicate: 0, skippedLarge: 0, failed: 0, status: "running" }).pct).toBe(99);
    expect(importProgress({ total: 10, imported: 3, skippedDuplicate: 2, skippedLarge: 0, failed: 0, status: "running" }).pct).toBe(50);
    expect(importProgress({ total: 10, imported: 3, skippedDuplicate: 0, skippedLarge: 0, failed: 0, status: "done" }).pct).toBe(100);
  });

  it("maps every failure and error code to a real string", () => {
    for (const o of ["bad_password", "unknown_user", "locked", "revoked", "scope", "inactive", "weird"]) {
      expect(en[failureKey(o)], o).toBeTruthy();
    }
    for (const c of ["auth_failed", "connect_failed", "tls_failed", "host_not_found", "host_blocked", "expired", "limit_reached", "source_error", "alias_gone", "zzz"]) {
      expect(en[importErrorKey(c)!], c).toBeTruthy();
    }
    expect(importErrorKey(null)).toBeNull();
  });

  it("formats sizes and cleans pasted Google app passwords", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(cleanGooglePassword("abcd efgh\tijkl mnop")).toBe("abcdefghijklmnop");
  });
});
