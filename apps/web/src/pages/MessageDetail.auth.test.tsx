import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  AuthVerdict,
  MessageDirection,
  type MessageDetail as MessageDetailData,
} from "@mailvault/shared";
import { MessageDetail } from "./MessageDetail";

const mockState = vi.hoisted(() => ({ message: null as MessageDetailData | null }));

vi.mock("../lib/useAsync", () => ({
  useAsync: () => ({
    data: mockState.message ? { ...mockState.message, items: [] } : null,
    error: null,
    loading: false,
    reload: () => undefined,
  }),
}));

vi.mock("../lib/useOutbox", () => ({
  useOutbox: () => ({ capabilities: null, aliases: [], reload: () => undefined }),
}));

function message(id: string, authVerdict: AuthVerdict): MessageDetailData {
  return {
    id,
    aliasId: "alias-1",
    aliasAddress: "codes@example.com",
    aliasLabel: null,
    domainName: "example.com",
    envelopeFrom: "sender@example.net",
    headerFrom: "Sender <sender@example.net>",
    headerTo: "codes@example.com",
    subject: "Sign in",
    preview: null,
    receivedAt: "2026-01-01T00:00:00.000Z",
    headerDate: null,
    isRead: true,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: false,
    attachmentCount: 0,
    primaryCode: "123456",
    codeCount: 1,
    linkCount: 1,
    direction: MessageDirection.In,
    threadRootId: id,
    sendStatus: null,
    cc: null,
    providerMessageId: "provider-1",
    rawSize: 100,
    extractedCodes: [{ value: "123456", kind: "numeric", length: 6, confidence: 1 }],
    verificationLinks: [
      { url: "https://example.net/verify", hostname: "example.net", label: "Verify", score: 1 },
    ],
    attachments: [],
    htmlBody: null,
    textBody: "The body contains verification code 123456.",
    parseDegraded: false,
    auth: null,
    authVerdict,
    oneClickUnsubscribe: false,
    listUnsubscribe: null,
    appliedRuleNote: null,
    recipients: [],
    inReplyTo: null,
    references: [],
    replyTo: null,
    sendError: null,
  } as MessageDetailData;
}

describe("MessageDetail sender-auth content gating", () => {
  beforeEach(() => {
    mockState.message = message("message-1", AuthVerdict.Spoofed);
    // The reader asks Settings whether its panels start open; a deterministic store keeps
    // that answer out of whatever the host environment happens to provide.
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hides a spoofed sender's body, secrets and links until explicit reveal", () => {
    render(<MessageDetail id="message-1" />);

    expect(
      screen.queryByText("The body contains verification code 123456."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("123456")).not.toBeInTheDocument();
    expect(screen.queryByText("Verify")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Show anyway/i }));

    expect(screen.getByText("The body contains verification code 123456.")).toBeInTheDocument();
    expect(screen.getByText("Verify")).toBeInTheDocument();
  });

  it("does not carry an explicit reveal over to another message", () => {
    const { rerender } = render(<MessageDetail id="message-1" />);
    fireEvent.click(screen.getByRole("button", { name: /Show anyway/i }));
    expect(screen.getByText("The body contains verification code 123456.")).toBeInTheDocument();

    mockState.message = message("message-2", AuthVerdict.Spoofed);
    rerender(<MessageDetail id="message-2" />);

    expect(
      screen.queryByText("The body contains verification code 123456."),
    ).not.toBeInTheDocument();
  });

  it("shows an unverified sender's code and body without asking", () => {
    // This is the whole mailbox in production: `UNVERIFIED` means MailVault could not prove the
    // sender itself, and gating on it made every message cost a click to read its own code.
    mockState.message = message("message-3", AuthVerdict.Unverified);

    render(<MessageDetail id="message-3" />);

    expect(screen.getByText("The body contains verification code 123456.")).toBeInTheDocument();
    expect(screen.getByText("Verify")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show anyway/i })).not.toBeInTheDocument();
  });

  it("places a high-risk Jev warning before the message body", () => {
    mockState.message = {
      ...message("message-4", AuthVerdict.Trusted),
      aiDecision: {
        engine: "heuristic-fallback",
        model: "mailvault-calibrated-v1",
        category: "spam",
        categoryProbabilities: { spam: 0.8 },
        categoryConfidence: 0.8,
        phishingProb: 0.8,
        urgencyScore: 2.5,
        urgencyLabel: "critical",
        needsReplyProb: 0.1,
        needsReply: false,
        safeForAutomationProb: 0.1,
        safeForAutomation: false,
        evaluatedAt: "2026-01-01T00:00:00.000Z",
      },
    };

    render(<MessageDetail id="message-4" />);

    const warning = document.querySelector(".reader-ai-strip");
    const body = document.querySelector(".mail-body");
    expect(warning).toBeTruthy();
    expect(body).toBeTruthy();
    expect(warning!.compareDocumentPosition(body!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
