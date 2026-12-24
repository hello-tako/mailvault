import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraft, draftIsBlank, listDrafts, readDraft, saveDraft } from "./drafts";

// The runner's global localStorage is not always a full Storage (Node's experimental
// implementation has been seen here without removeItem); the draft module only needs the
// three methods a browser always has, so the test supplies exactly those.
vi.stubGlobal(
  "localStorage",
  (() => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
      key: (i: number) => [...m.keys()][i] ?? null,
      get length() {
        return m.size;
      },
    };
  })(),
);

beforeEach(() => {
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i);
    if (key?.startsWith("mailvault-draft")) localStorage.removeItem(key);
  }
});

describe("compose drafts", () => {
  it("round-trips what was written", () => {
    saveDraft({ from: "ops@omnipos.tech", to: "a@b.com", cc: "", subject: "Hi", text: "Body" });
    const d = readDraft();
    expect(d?.from).toBe("ops@omnipos.tech");
    expect(d?.to).toBe("a@b.com");
    expect(d?.subject).toBe("Hi");
    expect(d?.savedAt).toBeTruthy();
  });

  it("treats a corrupted store as no draft rather than a broken composer", () => {
    localStorage.setItem("mailvault-draft", "{not json");
    expect(readDraft()).toBeNull();
  });

  it("clears", () => {
    saveDraft({ from: "x@y.z", to: "", cc: "", subject: "", text: "" });
    clearDraft();
    expect(readDraft()).toBeNull();
  });

  it("knows when there is nothing worth saving", () => {
    expect(draftIsBlank({ from: "", to: "  ", cc: "", subject: "", text: "" })).toBe(true);
    expect(draftIsBlank({ from: "", to: "", cc: "", subject: "", text: "one line" })).toBe(false);
  });

  it("lists non-empty standalone and dock drafts with their resume slots", () => {
    saveDraft({ from: "a@example.com", to: "b@example.com", cc: "", subject: "Standalone", text: "Body" });
    saveDraft(
      { from: "a@example.com", to: "c@example.com", cc: "", subject: "Dock", text: "Later" },
      "mailvault-draft:win-123",
    );
    saveDraft({ from: "a@example.com", to: "", cc: "", subject: "", text: "" }, "mailvault-draft:empty");

    const drafts = listDrafts();
    expect(drafts).toHaveLength(2);
    expect(drafts.map((entry) => entry.slot)).toContain(null);
    expect(drafts.map((entry) => entry.slot)).toContain("win-123");
    expect(drafts.map((entry) => entry.storageKey)).toContain("mailvault-draft:win-123");
  });
});
