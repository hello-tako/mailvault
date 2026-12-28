import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizeEmailHtml, type SanitizeOptions } from "../../src/security/sanitize-html";

/**
 * Production reads go through `sanitizeEmailHtmlAsync`, which uses workerd's streaming
 * `HTMLRewriter`; Node tests only reach the string fallback. This runs the real module inside
 * workerd (Miniflare) so the reader markers the sanitizer writes — `data-mv-quote` and
 * `data-mv-blocked` — are certified on the path that serves mail, and so is the guarantee that
 * a sender cannot supply or upgrade them.
 */

const FIXTURES = new URL("../../../web/e2e/reader-fixtures/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

const HARNESS = `
import { sanitizeEmailHtmlAsync } from "./sanitize-html.js";
export default {
  async fetch(request) {
    const { html, opts } = await request.json();
    const out = await sanitizeEmailHtmlAsync(html, opts);
    return Response.json({ out, rewriter: typeof HTMLRewriter });
  },
};
`;

let mf: Miniflare | undefined;

beforeAll(async () => {
  const source = readFileSync(
    new URL("../../src/security/sanitize-html.ts", import.meta.url),
    "utf8",
  );
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  mf = new Miniflare({
    compatibilityDate: "2024-12-30",
    modules: [
      { type: "ESModule", path: "harness.js", contents: HARNESS },
      { type: "ESModule", path: "sanitize-html.js", contents: js },
    ],
  });
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
});

async function inWorkerd(html: string, opts: SanitizeOptions = {}): Promise<string> {
  const res = await mf!.dispatchFetch("http://sanitize.test/", {
    method: "POST",
    body: JSON.stringify({ html, opts }),
  });
  const body = (await res.json()) as { out: string; rewriter: string };
  expect(body.rewriter).toBe("function");
  return body.out;
}

const count = (html: string, re: RegExp) => html.match(re)?.length ?? 0;

describe("reader markers under workerd's HTMLRewriter", () => {
  it("marks a blocked remote image, and nothing once images are allowed", async () => {
    const raw = fixture("github-deploy.html");
    const blocked = await inWorkerd(raw, { allowRemoteImages: false, keepCidImages: true });
    expect(blocked).toMatch(/<img[^>]*data-mv-blocked="1"/);
    expect(blocked).not.toMatch(/<img[^>]*src="https:/);
    const allowed = await inWorkerd(raw, { allowRemoteImages: true, keepCidImages: true });
    expect(allowed).not.toContain("data-mv-blocked");
    expect(allowed).toMatch(/<img[^>]*src="https:/);
  });

  it("marks quoted history from Gmail, Apple Mail and Outlook", async () => {
    const out = await inWorkerd(
      '<p>Yes.</p><div class="gmail_quote"><div>On Mon, A wrote:</div><blockquote>old</blockquote></div>' +
        '<blockquote type="cite">apple</blockquote>' +
        '<div id="divRplyFwdMsg">From: x</div><div>original</div>',
    );
    expect(out).toContain('<div data-mv-quote="1">');
    expect(out).toContain('<blockquote data-mv-quote="1">apple</blockquote>');
    expect(out).toContain('<div data-mv-quote="after">From: x</div>');
    // The class and id that triggered the marker are still dropped.
    expect(out).not.toMatch(/class=|id=/);
  });

  it("agrees with the Node fallback on every fixture", async () => {
    for (const name of [
      "github-deploy.html",
      "newsletter.html",
      "stripe-receipt.html",
      "reply-thread.html",
      "inline-image.html",
      "forwarded.html",
    ]) {
      for (const allowRemoteImages of [false, true]) {
        const opts = { allowRemoteImages, keepCidImages: true };
        const raw = fixture(name);
        const edge = await inWorkerd(raw, opts);
        const node = sanitizeEmailHtml(raw, opts);
        for (const re of [/data-mv-blocked="1"/g, /data-mv-quote="1"/g, /data-mv-quote="after"/g]) {
          expect(count(edge, re), `${name} ${re} remote=${allowRemoteImages}`).toBe(
            count(node, re),
          );
        }
      }
    }
  });

  it("never lets a sender supply, upgrade or spoof a marker", async () => {
    const forged = await inWorkerd(
      '<p data-mv-quote="1" data-mv-blocked="1" DATA-MV-QUOTE="after">a</p>' +
        '<div data-mv-quote="after">b</div>' +
        '<blockquote type="cite" data-mv-quote="after">c</blockquote>' +
        '<img data-mv-blocked="1" src="data:image/png;base64,iVBORw0KGgo=" alt="ok">' +
        '<img src="cid:logo" data-mv-blocked="0">' +
        "<span data-mv-quote='1\" onclick=\"x'>d</span>",
      { allowRemoteImages: false, keepCidImages: true },
    );
    expect(forged).not.toContain("data-mv-blocked");
    expect(forged).not.toContain('data-mv-quote="after"');
    expect(forged).not.toContain("onclick");
    // The only marker left is the one the sanitizer derived itself from type="cite".
    expect(count(forged, /data-mv-quote/g)).toBe(1);
    expect(forged).toContain('<blockquote data-mv-quote="1">c</blockquote>');
    expect(forged).toContain("<p>a</p>");
    expect(forged).toContain("<div>b</div>");
  });

  it("does not print a doctype or processing instruction as text", async () => {
    const out = await inWorkerd(
      '<!DOCTYPE html><?xml version="1.0"?><html><body><p>Hi</p></body></html>',
    );
    expect(out).not.toMatch(/&lt;!doctype|&lt;\?xml/i);
    expect(out).toContain("<p>Hi</p>");
  });
});
