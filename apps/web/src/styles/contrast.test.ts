import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * Contrast is a design constraint, not a review comment. Neo-pop paints ink on loud fills and
 * deep "-text" status shades on paper/cards, so every pair below is a combination a screen
 * actually paints, measured with WCAG 2.x relative luminance. Small text needs 4.5:1 (AA).
 *
 * Themes: `:root` is Paper (light). `[data-theme="graphite"]` (Night pop) overrides a subset of
 * tokens, so its effective palette is :root merged with the graphite block — exactly what the
 * cascade does in the browser.
 */

// jsdom gives import.meta.url an http form, so resolve from the workspace root instead.
const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
const componentsCss = readFileSync(resolve(process.cwd(), "src/styles/components.css"), "utf8");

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
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

const ratio = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const AA = 4.5;

/** [foreground, background, what it is] — all small text, 4.5:1. */
const pairs: Array<[string, string, string]> = [
  // Ink on paper and cards.
  ["--text", "--bg", "body text on the page"],
  ["--text", "--surface", "body text on a card"],
  ["--text", "--surface-2", "body text on a raised strip"],
  ["--text", "--sunken", "text in a code well"],
  ["--text", "--hover", "text on a hovered row"],
  ["--muted", "--bg", "secondary text on the page"],
  ["--muted", "--surface", "secondary text on a card"],
  ["--muted", "--surface-2", "secondary text on a raised strip"],
  ["--faint", "--bg", "meta text on the page"],
  ["--faint", "--surface", "meta text on a card"],
  ["--faint", "--surface-2", "meta text on a raised strip"],
  ["--faint", "--sunken", "meta text in a code well"],
  ["--accent", "--surface", "a link on a card"],
  ["--accent", "--bg", "a link on the page"],
  ["--accent", "--accent-tint", "the accent on its own tint"],
  // Status words (deep shades) on cards and their own tints.
  ["--ai", "--surface", "AI label on a card"],
  ["--ai", "--ai-tint", "AI text on its own tint"],
  ["--info", "--surface", "info label on a card"],
  ["--info", "--info-tint", "info text on its own tint"],
  ["--ok", "--surface", "a verified status word"],
  ["--ok", "--ok-tint", "verified text on its own tint"],
  ["--warn", "--surface", "a warning word"],
  ["--warn", "--warn-tint", "warning text on its own tint"],
  ["--danger", "--surface", "a danger word"],
  ["--danger", "--danger-tint", "danger text on its own tint"],
  // Ink on loud fills — the neo-pop rule: fills always carry ink.
  ["--on-fill", "--lemon", "ink on a lemon fill"],
  ["--on-fill", "--coral", "ink on a coral fill (white fails here; that is why it is ink)"],
  ["--on-fill", "--mint", "ink on a mint fill"],
  ["--on-fill", "--sky", "ink on a sky fill"],
  ["--on-fill", "--violet", "ink on a violet fill"],
  ["--on-fill", "--pink", "ink on a pink fill"],
  ["--primary-ink", "--primary", "the label on a primary button"],
  ["--primary-ink", "--primary-press", "the label on a pressed primary button"],
  ["--cta-ink", "--cta", "the label on a send/CTA button"],
  ["--fab-ink", "--fab-bg", "the label on a compose FAB"],
  ["--ai-ink", "--ai-fill", "ink on solid AI fill"],
  ["--info-ink", "--info-fill", "ink on solid info fill"],
  ["--ok-ink", "--ok-fill", "ink on solid verified fill"],
  ["--warn-ink", "--warn-fill", "ink on solid warning fill"],
  ["--danger-ink", "--danger-fill", "ink on solid danger fill"],
  // Toasts.
  ["--toast-text", "--toast-bg", "toast message text"],
  ["--toast-action", "--toast-bg", "toast action button text"],
];

const paper = block(":root");
const themes: Array<[string, Record<string, string>]> = [
  ["paper", paper],
  ["graphite", { ...paper, ...block('[data-theme="graphite"]') }],
];

describe("colour tokens stay readable (WCAG AA)", () => {
  for (const [label, tokens] of themes) {
    it(`${label}: every painted pair clears 4.5:1`, () => {
      const failures: string[] = [];
      for (const [fg, bg, name] of pairs) {
        const f = resolveHex(tokens, fg);
        const b = resolveHex(tokens, bg);
        const r = ratio(f, b);
        if (r < AA) failures.push(`${name}: ${fg}=${f} on ${bg}=${b} → ${r.toFixed(2)}:1`);
      }
      expect(failures, `${label} pairs below AA`).toEqual([]);
    });

    it(`${label}: 10-hue identity discs (--mbx-N on --mbx-N-bg) clear 4.5:1`, () => {
      for (let i = 0; i <= 9; i += 1) {
        const fg = resolveHex(tokens, `--mbx-${i}`);
        const bg = resolveHex(tokens, `--mbx-${i}-bg`);
        expect(ratio(fg, bg), `${label}: --mbx-${i} (${fg}) on --mbx-${i}-bg (${bg})`).toBeGreaterThanOrEqual(AA);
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

  it("fills never change ink between themes (a lemon button reads the same in both)", () => {
    const graphite = themes[1]![1];
    for (const t of ["--on-fill", "--primary-ink", "--cta-ink", "--fab-ink"]) {
      expect(resolveHex(graphite, t), t).toBe(resolveHex(paper, t));
    }
  });

  // BYOC rows no longer paint their own .byoc-av fills: both mail modes use the shared
  // monogram, whose hue classes must stay wired to the measured --mbx-N-bg tokens.
  it("row avatar hues (.mbx-c0..c9) use the --mbx-N-bg fills and clear 4.6:1 against ink", () => {
    const ink = resolveHex(paper, "--on-fill");
    for (let i = 0; i <= 9; i += 1) {
      const m = new RegExp(`\\.mbx-c${i}\\s*\\{\\s*--hue:\\s*var\\((--[\\w-]+)\\)`).exec(componentsCss);
      expect(m, `components.css is missing .mbx-c${i} { --hue: var(...) }`).toBeTruthy();
      expect(m![1]).toBe(`--mbx-${i}-bg`);
      const hex = resolveHex(paper, `--mbx-${i}-bg`);
      expect(ratio(hex, ink), `.mbx-c${i} (${hex}) vs ink ${ink}`).toBeGreaterThanOrEqual(4.6);
    }
  });
});
