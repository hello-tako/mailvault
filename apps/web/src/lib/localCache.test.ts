import { describe, expect, it } from "vitest";
import { AuthVerdict, MessageDirection, type MessageSummary } from "@mailvault/shared";
import { createInMemoryMailCache } from "./localCache";

function sampleMessage(id: string, receivedAt: string, subject: string): MessageSummary {
  return {
    id,
    domainName: "example.com",
    aliasId: "a1",
    aliasAddress: "me@example.com",
    aliasLabel: "Personal",
    envelopeFrom: "sender@partner.com",
    headerFrom: "Partner <sender@partner.com>",
    headerTo: "me@example.com",
    subject,
    preview: "Preview text",
    receivedAt,
    hasAttachments: false,
    attachmentCount: 0,
    codeCount: 0,
    linkCount: 0,
    isRead: false,
    starred: false,
    archived: false,
    ruleTag: null,
    primaryCode: null,
    authVerdict: AuthVerdict.Trusted,
    direction: MessageDirection.In,
    threadRootId: null,
    sendStatus: null,
    cc: null,
  };
}

describe("LocalMailCache (Local-First IndexedDB / Delta Sync)", () => {
  it("stores messages sorted newest-first and applies incremental Delta Sync upserts & deletes", async () => {
    const cache = createInMemoryMailCache();
    expect(await cache.getLastSeq()).toBe(0);

    const m1 = sampleMessage("m1", "2026-12-10T10:00:00.000Z", "Older message");
    const m2 = sampleMessage("m2", "2026-12-12T10:00:00.000Z", "Newer message");
    await cache.cacheMessages([m1, m2]);

    const initial = await cache.getCachedMessages();
    expect(initial.map((m) => m.id)).toEqual(["m2", "m1"]);

    const nextSeq = await cache.applyDelta({
      currentSeq: 42,
      nextSeq: 42,
      hasMore: false,
      messages: [{ ...m1, isRead: true, subject: "Updated older" }],
      deletedMessageIds: ["m2"],
      threads: [
        {
          id: "t1",
          subject: "Updated older",
          snippet: "Preview text",
          participants: ["sender@partner.com"],
          messageCount: 1,
          unreadCount: 0,
          hasAttachments: false,
          starred: false,
          aiCategory: "primary",
          lastMessageAt: m1.receivedAt,
          modSeq: 42,
          updatedAt: "2026-12-16T10:00:00.000Z",
        },
      ],
      deletedThreadIds: [],
      labels: [
        {
          id: "l1",
          name: "VIP",
          slug: "vip",
          color: "#10b981",
          description: null,
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      deletedLabelIds: [],
    });

    expect(nextSeq).toBe(42);
    const snap = await cache.snapshot();
    expect(snap.lastSeq).toBe(42);
    expect(snap.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(snap.messages[0]?.isRead).toBe(true);
    expect(snap.threads).toHaveLength(1);
    expect(snap.labels).toHaveLength(1);
  });
});
