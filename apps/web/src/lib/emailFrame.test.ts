import { describe, expect, it } from "vitest";
import { guessDir, isDesigned, prepareEmail } from "./emailFrame";

const doc = (srcDoc: string) => new DOMParser().parseFromString(srcDoc, "text/html");
const base = { theme: "light" as const, fontSize: 15, allowRemoteImages: false };

describe("prepareEmail", () => {
  it("turns blocked remote images into sized placeholders and drops trackers", () => {
    const out = prepareEmail(
      '<p>Hi</p><img data-mv-blocked="1" width="600" height="300" alt="Hero"><img data-mv-blocked="1" width="1" height="1"><img data-mv-blocked="1" width="24" height="24">',
      base,
    );
    expect(out.blockedImages).toBe(2);
    const d = doc(out.srcDoc);
    const ph = d.querySelectorAll(".mv-ph");
    expect(ph).toHaveLength(2);
    expect(ph[0]?.getAttribute("style")).toContain("max-width:600px");
    expect(ph[0]?.getAttribute("style")).toContain("aspect-ratio:600 / 300");
    expect(ph[0]?.textContent).toBe("Hero");
    expect(ph[1]?.getAttribute("style")).toContain("width:24px");
    expect(d.querySelectorAll("img")).toHaveLength(0);
  });

  it("folds marked quoted history behind a native details toggle", () => {
    const out = prepareEmail(
      '<div>New answer</div><div data-mv-quote="1"><div>On Sun, A wrote:</div><blockquote data-mv-quote="1">old</blockquote></div>',
      base,
    );
    expect(out.foldedQuote).toBe(true);
    const d = doc(out.srcDoc);
    const details = d.querySelectorAll("details.mv-quote");
    expect(details).toHaveLength(1);
    expect(details[0]?.querySelector("summary")?.textContent).toBe("•••");
    expect(details[0]?.textContent).toContain("old");
    expect(details[0]?.hasAttribute("open")).toBe(false);
  });

  it("folds an unmarked 'On … wrote:' + blockquote, and an Outlook reply header with what follows", () => {
    const a = prepareEmail(
      "<p>Thanks!</p><div>On Mon, Ken wrote:</div><blockquote>Hi</blockquote>",
      base,
    );
    expect(a.foldedQuote).toBe(true);
    const b = prepareEmail(
      '<p>Ok</p><div data-mv-quote="after">From: Ken</div><p>Original</p>',
      base,
    );
    expect(b.foldedQuote).toBe(true);
    expect(doc(b.srcDoc).querySelector("details.mv-quote")?.textContent).toContain("Original");
  });

  it("never folds a forward, or a message that is only a quote", () => {
    const fwd = prepareEmail(
      '<p>FYI</p><div data-mv-quote="1">---------- Forwarded message ---------<br>From: VNA</div>',
      base,
    );
    expect(fwd.foldedQuote).toBe(false);
    const only = prepareEmail(
      '<div data-mv-quote="1"><blockquote>everything</blockquote></div>',
      base,
    );
    expect(only.foldedQuote).toBe(false);
  });

  it("keeps designed mail on paper in dark mode and adapts simple mail", () => {
    const designed = prepareEmail(
      '<table><tr><td style="background:#1f883d;color:#fff">Go</td></tr></table>',
      { ...base, theme: "dark" },
    );
    expect(designed.designed).toBe(true);
    expect(doc(designed.srcDoc).documentElement.classList.contains("mv-adapt")).toBe(false);
    const simple = prepareEmail('<div style="color:#333">Hi Tung</div>', {
      ...base,
      theme: "dark",
    });
    expect(simple.designed).toBe(false);
    expect(doc(simple.srcDoc).documentElement.classList.contains("mv-adapt")).toBe(true);
  });

  it("puts the CSP first and never a base or script", () => {
    const out = prepareEmail("<p>x</p>", base);
    const d = doc(out.srcDoc);
    expect(
      d.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content"),
    ).toContain("script-src 'none'");
    expect(d.querySelector("base, script")).toBeNull();
  });
});

describe("helpers", () => {
  it("detects designed mail by its own surfaces", () => {
    const d = new DOMParser().parseFromString(
      '<table bgcolor="#f6f9fc"><tr><td>x</td></tr></table>',
      "text/html",
    );
    expect(isDesigned(d.body)).toBe(true);
    const p = new DOMParser().parseFromString('<p style="color:#555">plain</p>', "text/html");
    expect(isDesigned(p.body)).toBe(false);
  });

  it("guesses RTL only for mostly-RTL text", () => {
    expect(guessDir("<p>مرحباً تونغ، نشكرك على طلبك</p>")).toBe("rtl");
    expect(guessDir("<p>Xin chào Tùng</p>")).toBeNull();
  });
});
