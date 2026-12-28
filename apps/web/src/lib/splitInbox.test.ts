import { describe, expect, it } from "vitest";
import type { MessageSummary } from "@mailvault/shared";
import { INBOX_TABS, countInboxTabs, matchesInboxTab, parseInboxTab } from "./splitInbox";

function msg(patch: Partial<MessageSummary>): MessageSummary {
  return {
    authVerdict: "UNVERIFIED",
    id: patch.id ?? "m",
    aliasId: "a",
    aliasAddress: "work@x.example",
    aliasLabel: null,
    domainName: "x.example",
    envelopeFrom: "a@b.example",
    headerFrom: "a@b.example",
    headerTo: null,
    subject: "Hello",
    preview: "hi",
    receivedAt: "2026-12-28T00:00:00Z",
    isRead: false,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: false,
    attachmentCount: 0,
    codeCount: 0,
    linkCount: 0,
    direction: "IN",
    threadRootId: null,
    sendStatus: null,
    cc: null,
    ...patch,
  } as MessageSummary;
}

describe("inbox tabs with the Screener", () => {
  it("orders the tabs Important · Other · Screener · OTP", () => {
    expect(INBOX_TABS).toEqual(["important", "other", "screener", "otp"]);
  });

  it("parses ?tab=screener", () => {
    expect(parseInboxTab("screener")).toBe("screener");
    expect(parseInboxTab("bogus")).toBe("important");
  });

  it("keeps held mail out of every other tab, even with a code", () => {
    const held = msg({ screenerState: "pending", primaryCode: "123456", codeCount: 1 });
    expect(matchesInboxTab(held, "screener")).toBe(true);
    for (const tab of ["important", "other", "otp"] as const) expect(matchesInboxTab(held, tab)).toBe(false);
  });

  it("treats released mail like any other message", () => {
    const allowed = msg({ screenerState: "allowed" });
    expect(matchesInboxTab(allowed, "important")).toBe(true);
    expect(matchesInboxTab(allowed, "screener")).toBe(false);
  });

  it("counts held mail only under the Screener", () => {
    const counts = countInboxTabs([msg({ id: "1" }), msg({ id: "2", screenerState: "pending" })]);
    expect(counts.important.unread).toBe(1);
    expect(counts.screener.unread).toBe(1);
  });
});
