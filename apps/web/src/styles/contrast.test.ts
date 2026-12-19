import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * Contrast is a design constraint, not a review comment. These pairs are the combinations a
 * screen actually paints — meta text on a card, a link on a card, a status word on its own
 * tint, inks on solid accent/status/AI/info/toast fills, 10-hue domain identities, and BYOC
 * avatar discs — measured using WCAG's relative-luminance ratio.
 */

// jsdom gives import.meta.url an http form, so resolve from the workspace root instead.
const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
const mailCss = readFileSync(resolve(process.cwd(), "src/styles/mail.css"), "utf8");

function extractVars(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+?)\s*;/g)) {
    out[m[1] as string] = m[2] as string;
  }
  return out;
}

function block(selector: string): Record<string, string> {
  const needle = `${selector} {`;
  const start = tokensCss.indexOf(needle);
  expect(start, `tokens.css has no ${selector} block`).toBeGreaterThanOrEqual(0);
  const open = start + needle.length;
  const close = tokensCss.indexOf("}", open);
  expect(close, `tokens.css block ${selector} is unclosed`).toBeGreaterThan(open);
  return extractVars(tokensCss.slice(open, close));
}

function resolveHex(tokens: Record<string, string>, name: string, depth = 0): string {
  expect(depth, `cyclic CSS variable ${name}`).toBeLessThan(6);
  const raw = tokens[name];
  expect(raw, `missing token ${name}`).toBeTruthy();
  const value = (raw as string).trim();
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref) return resolveHex(tokens, ref[1] as string, depth + 1);
  expect(value, `token ${name} must be a 6-digit hex, got "${value}"`).toMatch(/^#[0-9a-fA-F]{6}$/);
  return value;
}

const rgb = (hex: string): [number, number, number] => {
  const c = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255) as [number, number, number];
};

const luminance = (hex: string): number => {
  const [r, g, b] = rgb(hex);
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

const ratio = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

/** Small text: 4.5:1. */
const pairs: Array<[string, string, string, number]> = [
  ["--text", "--bg", "body text on the page", 4.5],
  ["--text", "--surface", "body text on a card", 4.5],
  ["--text", "--sunken", "text in a code well", 4.5],
  ["--muted", "--surface", "secondary text on a card", 4.5],
  ["--faint", "--surface", "meta text on a card", 4.5],
  ["--faint", "--surface-2", "meta text on a raised strip", 4.5],
  ["--accent", "--surface", "a link on a card", 4.5],
  ["--accent", "--accent-tint", "the accent on its own tint", 4.5],
  ["--ai", "--surface", "AI label on a card", 4.5],
  ["--ai", "--ai-tint", "AI text on its own tint", 4.5],
  ["--ai-ink", "--ai", "ink on solid AI fill", 4.5],
  ["--info", "--surface", "info label on a card", 4.5],
  ["--info", "--info-tint", "info text on its own tint", 4.5],
  ["--info-ink", "--info", "ink on solid info fill", 4.5],
  ["--ok", "--surface", "a verified status word", 4.5],
  ["--warn", "--surface", "a warning word", 4.5],
  ["--danger", "--surface", "a danger word", 4.5],
  ["--ok", "--ok-tint", "verified text on its own tint", 4.5],
  ["--warn", "--warn-tint", "warning text on its own tint", 4.5],
  ["--danger", "--danger-tint", "danger text on its own tint", 4.5],
  ["--primary-ink", "--primary", "the label on a primary button", 4.5],
  ["--primary-ink", "--primary-press", "the label on a pressed primary button", 4.5],
  ["--fab-ink", "--fab-bg", "the label on a compose FAB", 4.5],
  ["--accent-ink", "--accent", "ink on solid accent fill", 4.5],
  ["--on-accent", "--accent", "on-accent alias on solid accent fill", 4.5],
  ["--ok-ink", "--ok", "ink on solid verified fill", 4.5],
  ["--warn-ink", "--warn", "ink on solid warning fill", 4.5],
  ["--danger-ink", "--danger", "ink on solid danger fill", 4.5],
  ["--toast-text", "--toast-bg", "toast message text", 4.5],
  ["--toast-action", "--toast-bg", "toast action button text", 4.5],
];

describe("colour tokens stay readable", () => {
  for (const [selector, label] of [
    [":root", "graphite"],
    ['[data-theme="paper"]', "paper"],
    [":root:not([data-theme])", "paper (prefers-color-scheme: light fallback)"],
  ] as const) {
    const tokens = block(selector);
    it(`${label}: every pair clears its ratio`, () => {
      for (const [fg, bg, name, min] of pairs) {
        const f = resolveHex(tokens, fg);
        const b = resolveHex(tokens, bg);
        expect(ratio(f, b), `${label}: ${name} (${fg}=${f} on ${bg}=${b})`).toBeGreaterThanOrEqual(min);
      }
    });

    it(`${label}: 10-hue domain identity tokens (--mbx-0..9) clear 4.5:1 on their bg and surface`, () => {
      const surface = resolveHex(tokens, "--surface");
      for (let i = 0; i <= 9; i += 1) {
        const fg = resolveHex(tokens, `--mbx-${i}`);
        const bg = resolveHex(tokens, `--mbx-${i}-bg`);
        expect(ratio(fg, bg), `${label}: --mbx-${i} (${fg}) on --mbx-${i}-bg (${bg})`).toBeGreaterThanOrEqual(4.5);
        expect(ratio(fg, surface), `${label}: --mbx-${i} (${fg}) on --surface (${surface})`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${label}: the three status colours are told apart by hue, not lightness`, () => {
      const hue = (hex: string) => {
        const [r, g, b] = rgb(hex);
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const d = max - min;
        if (d === 0) return -1;
        const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        return (h * 60 + 360) % 360;
      };
      const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
      const ok = hue(resolveHex(tokens, "--ok"));
      const warn = hue(resolveHex(tokens, "--warn"));
      const danger = hue(resolveHex(tokens, "--danger"));
      expect(apart(ok, warn), `${label}: verified and warning are too close in hue`).toBeGreaterThanOrEqual(30);
      expect(apart(warn, danger), `${label}: warning and danger are too close in hue`).toBeGreaterThanOrEqual(20);
      expect(apart(ok, danger), `${label}: verified and danger are too close in hue`).toBeGreaterThanOrEqual(60);
    });
  }

  it("prefers-color-scheme: light fallback matches [data-theme=\"paper\"]", () => {
    expect(block(":root:not([data-theme])")).toEqual(block('[data-theme="paper"]'));
  });

  it("BYOC avatar colours (.byoc-av.c0..c5) all clear 4.6:1 against #ffffff", () => {
    for (let i = 0; i <= 5; i += 1) {
      const m = new RegExp(`\\.byoc-av\\.c${i}\\s*\\{[^}]*background:\\s*(#[0-9a-fA-F]{6})`).exec(mailCss);
      expect(m, `mail.css is missing .byoc-av.c${i} hex background`).toBeTruthy();
      const hex = m![1] as string;
      expect(ratio(hex, "#ffffff"), `.byoc-av.c${i} (${hex}) vs #ffffff`).toBeGreaterThanOrEqual(4.6);
    }
  });
});
