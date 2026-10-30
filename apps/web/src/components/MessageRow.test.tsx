import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { AuthVerdict, MessageSummarySchema } from "@mailvault/shared";
import { MsgItem } from "./MessageRow";

function message(authVerdict: AuthVerdict) {
  return MessageSummarySchema.parse({
    authVerdict,
    id: "message-1",
    aliasId: "alias-1",
    aliasAddress: "codes@example.com",
    aliasLabel: null,
    domainName: "example.com",
    envelopeFrom: "sender@example.net",
    headerFrom: "Sender <sender@example.net>",
    headerTo: "codes@example.com",
    subject: "Sign in",
    preview: "Your code is 123456",
    receivedAt: "2026-01-01T00:00:00.000Z",
    isRead: true,
    hasAttachments: false,
    attachmentCount: 0,
    primaryCode: "123456",
  });
}

function renderRow(authVerdict: AuthVerdict) {
  return render(
    <ul>
      <MsgItem
        m={message(authVerdict)}
        scoped={false}
        fresh={false}
        active={false}
        wide={false}
        onOpen={vi.fn()}
      />
    </ul>,
  );
}

describe("MessageRow sender-auth content gating", () => {
  it("shows previews and inline codes for an unverified sender", () => {
    // `UNVERIFIED` is what every real message in this mailbox carries: it says MailVault could
    // not prove the sender, not that the sender is fake. Hiding the code behind it cost a click
    // per OTP while warning about nothing.
    renderRow(AuthVerdict.Unverified);

    expect(screen.getByText("Your code is 123456")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
    expect(screen.queryByText(/spoofed sender/i)).not.toBeInTheDocument();
  });

  it("keeps a spoofed sender's preview and code out of the list", () => {
    renderRow(AuthVerdict.Spoofed);

    expect(screen.queryByText("Your code is 123456")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy code" })).not.toBeInTheDocument();
    expect(screen.getByText(/spoofed sender/i)).toBeInTheDocument();
  });

  it("shows previews and inline codes for trusted inbound mail", () => {
    renderRow(AuthVerdict.Trusted);

    expect(screen.getByText("Your code is 123456")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });
});
