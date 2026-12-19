import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { MessageHtml } from "./MessageHtml";

describe("MessageHtml (iOS WebKit & Mobile Safe Sandbox)", () => {
  it("renders sanitized HTML via srcDoc (not blob: src) without WebKit-breaking invert filter", () => {
    const { container } = render(
      <MessageHtml html="<table width='600'><tr><td>Hello mobile</td></tr></table>" fontSize={15} />,
    );
    const iframe = container.querySelector("iframe.email-frame");
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");
    expect(iframe?.getAttribute("src")).toBeNull();

    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Hello mobile");
    expect(srcDoc).toContain("img-src data: blob:;");
    expect(srcDoc).not.toContain("filter:invert");
    expect(srcDoc).not.toContain("<base");
    expect(srcDoc).toContain("max-width:100%!important");
    expect(srcDoc).toContain("img:not([src]),img[src=\"\"]{display:none!important;}");
  });

  it("allows https: images in iframe CSP only when allowRemoteImages is enabled", () => {
    const { container } = render(
      <MessageHtml html="<p>Remote</p>" allowRemoteImages />,
    );
    const srcDoc = container.querySelector("iframe.email-frame")?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("img-src data: blob: https:;");
  });

  it("does not reserve image space for blocked images", () => {
    const short = render(<MessageHtml html="<p>Short alert</p>" />);
    const blocked = render(<MessageHtml html={'<p>Short alert</p><img width="120" height="110">'} />);
    const remoteBlocked = render(<MessageHtml html={'<p>Short alert</p><img src="https://example.com/logo.png">'} />);
    const real = render(<MessageHtml html={'<p>Short alert</p><img src="https://example.com/logo.png">'} allowRemoteImages />);

    const height = (container: HTMLElement) => Number(container.querySelector("iframe")?.style.height.replace("px", ""));
    expect(height(blocked.container)).toBe(height(short.container));
    expect(height(remoteBlocked.container)).toBe(height(short.container));
    expect(height(real.container)).toBeGreaterThan(height(short.container));
  });
});
