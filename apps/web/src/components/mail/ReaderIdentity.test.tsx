import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ReaderIdentity } from "./ReaderIdentity";

describe("ReaderIdentity", () => {
  it("keeps sender and time prominent while putting routing metadata in details", () => {
    render(
      <ReaderIdentity
        sender="GitHub Actions"
        address="notifications@github.com"
        timeLabel="19 Dec 2026, 14:27"
        timeIso="2026-12-19T14:27:00.000Z"
        detailsLabel="Message details"
        details={<span>To hello@example.test</span>}
      />,
    );

    expect(screen.getByText("GitHub Actions")).toBeVisible();
    expect(screen.getByText("<notifications@github.com>")).toBeVisible();
    expect(screen.getByText("19 Dec 2026, 14:27")).toHaveAttribute(
      "datetime",
      "2026-12-19T14:27:00.000Z",
    );
    expect(screen.getByText("To hello@example.test")).toBeInTheDocument();
    expect(screen.getByText("Message details")).toBeVisible();
    expect(screen.getByText("Message details").closest("summary")).toContainElement(screen.getByText("19 Dec 2026, 14:27"));
  });

  it("honors an explicitly open details state for full routing review", () => {
    render(
      <ReaderIdentity
        sender="A very long sender name"
        address="notifications-with-a-long-routing-address@example.test"
        timeLabel="19 Dec 2026, 14:27"
        detailsLabel="Message details"
        details={<span>To inbox@example.test</span>}
        open
      />,
    );

    expect(screen.getByText("Message details").closest("details")).toHaveAttribute("open");
    expect(screen.getByText("19 Dec 2026, 14:27").closest("summary")).toBeNull();
  });

  it("keeps expanded metadata visible through a parent rerender", () => {
    const props = {
      sender: "GitHub Actions",
      address: "notifications@github.com",
      timeLabel: "19 Dec 2026, 14:27",
      detailsLabel: "Message details",
      details: <span>To hello@example.test</span>,
    };
    const { rerender } = render(<ReaderIdentity {...props} />);
    const summary = screen.getByText("Message details");
    const details = summary.closest("details")!;
    fireEvent.click(summary);
    expect(details).toHaveAttribute("open");
    rerender(<ReaderIdentity {...props} timeLabel="updated" />);
    expect(details).toHaveAttribute("open");
  });
});
