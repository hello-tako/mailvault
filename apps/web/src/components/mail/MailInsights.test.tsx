import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AuthVerdict } from "@mailvault/shared";
import { AuthBanner, AuthDetail } from "./MailInsights";

describe("what the verdict ribbon says", () => {
  it("says nothing for an unverified sender — the ribbon is for verdicts with evidence", () => {
    const { container } = render(<AuthBanner verdict={AuthVerdict.Unverified} auth={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the warning for a sender that failed authentication", () => {
    render(
      <AuthBanner
        verdict={AuthVerdict.Spoofed}
        auth={{
          verdict: "SPOOFED",
          spf: "fail",
          dkim: null,
          dmarc: "fail",
          alignedPass: { spf: false, dkim: false, dmarc: false },
          envelopeMismatch: true,
          observed: true,
          reasons: ["dmarc=fail"],
          evidence: [],
        }}
      />,
    );
    expect(screen.getByText(/Unauthenticated sender/i)).toBeInTheDocument();
    expect(screen.getByText(/dmarc=fail/)).toBeInTheDocument();
  });
});

describe("what the folded detail says", () => {
  it("states what an unverified verdict does and does not mean", () => {
    render(<AuthDetail verdict={AuthVerdict.Unverified} auth={null} />);
    expect(screen.getByText(/had to pass SPF or DKIM at Cloudflare/i)).toBeInTheDocument();
  });
});
