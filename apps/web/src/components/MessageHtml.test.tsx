import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { MessageHtml } from "./MessageHtml";

describe("MessageHtml sandbox", () => {
  it("renders through srcDoc in a script-less sandbox with a strict CSP", () => {
    const { container } = render(
      <MessageHtml html="<table width='600'><tr><td>Hello mobile</td></tr></table>" fontSize={15} />,
    );
    const iframe = container.querySelector("iframe.email-frame");
    expect(iframe).toBeTruthy();
    const sandbox = (iframe?.getAttribute("sandbox") ?? "").split(/\s+/);
    // Same-origin only so the reader can measure the letter; never scripts, forms or top navigation.
    expect(sandbox.sort()).toEqual(["allow-popups", "allow-popups-to-escape-sandbox", "allow-same-origin"]);
    expect(sandbox).not.toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-forms");
    expect(sandbox.some((t) => t.startsWith("allow-top-navigation"))).toBe(false);
    expect(iframe?.getAttribute("src")).toBeNull();
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");

    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Hello mobile");
    expect(srcDoc).toContain("img-src data: blob:;");
    expect(srcDoc).toContain("script-src 'none'");
    expect(srcDoc).toContain("form-action 'none'");
    expect(srcDoc).toContain("base-uri 'none'");
    expect(srcDoc).not.toContain("filter:invert");
    expect(srcDoc).not.toContain("<base");
    expect(srcDoc).not.toContain("<script");
  });

  it("allows https: images in the frame CSP only when remote images are allowed", () => {
    const { container } = render(<MessageHtml html="<p>Remote</p>" allowRemoteImages />);
    const srcDoc = container.querySelector("iframe.email-frame")?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("img-src data: blob: https:;");
  });
});
