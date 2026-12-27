#!/usr/bin/env node
/**
 * Generates the static Open Graph cards (1200×630) for VI / EN / JA into site/public/og/.
 * Run by hand when the hero copy changes (`node scripts/og.mjs`), then commit the PNGs:
 * they are plain static assets (free), never rendered by the worker.
 * Uses the site's own fonts (site/public/fonts) and the i18n hero copy; Playwright Chromium.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "site", "public", "og");
mkdirSync(OUT, { recursive: true });
const fontsCss = readFileSync(join(ROOT, "site", "public", "tm.css"), "utf8")
  .split("\n")
  .filter((l) => l.startsWith("@font-face"))
  .join("\n")
  .replace(/url\(\/fonts\//g, `url(${pathToFileURL(join(ROOT, "site", "public", "fonts")).href}/`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const SUB = { vi: "Mã OTP đã tách sẵn", en: "Code pulled out for you", ja: "認証コードを自動抽出" };
const FROM = { vi: "Mã đăng nhập của bạn", en: "Your sign-in code", ja: "ログインコード" };

function page(lc) {
  const t = JSON.parse(readFileSync(join(ROOT, "site", "i18n", `${lc}.json`), "utf8"));
  const h = t.hero;
  const ja = lc === "ja";
  return `<!doctype html><html lang="${lc}"><head><meta charset="utf-8"><style>
${fontsCss}
*{box-sizing:border-box;margin:0;padding:0}
body{width:1200px;height:630px;background:#FFF8EC;color:#141414;font-family:'Inter','Noto Sans CJK JP',sans-serif;overflow:hidden;position:relative}
.wrap{position:absolute;inset:0;padding:48px 64px 96px;display:grid;grid-template-columns:1.12fr .88fr;gap:48px;align-items:center}
.badge{display:inline-flex;align-items:center;gap:10px;border:2px solid #141414;border-radius:999px;padding:8px 16px;font-weight:600;font-size:20px;background:#fff}
.dot{width:12px;height:12px;border-radius:50%;background:#1F7A50}
h1{font-family:'Bricolage Grotesque','Noto Sans CJK JP',sans-serif;font-weight:800;letter-spacing:-.03em;line-height:1.02;font-size:${ja ? 56 : lc === "vi" ? 64 : 70}px;margin-top:26px}
.hl{background:linear-gradient(transparent 58%,#FFE14D 58%,#FFE14D 92%,transparent 92%);padding:0 4px}
.ticks{margin-top:26px;display:flex;flex-wrap:wrap;gap:8px}
.ticks span{font-size:16px;font-weight:600;background:#E3FAEF;color:#1F7A50;border:1.5px solid #BDEBD3;border-radius:10px;padding:6px 12px}
.card{background:#fff;border:2px solid #141414;border-radius:20px;box-shadow:8px 8px 0 #141414;padding:26px}
.lab{font-size:15px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#6b6459}
.addr{font-family:'JetBrains Mono',monospace;font-size:19px;font-weight:700;margin-top:10px;white-space:nowrap}
.bar{height:8px;border-radius:99px;background:#FBF3E3;margin-top:16px;overflow:hidden}.bar i{display:block;height:100%;width:62%;background:#FFE14D}
.mail{margin-top:22px;border-top:1.5px solid #ECE1CC;padding-top:18px;display:flex;align-items:center;gap:14px}
.av{width:44px;height:44px;border-radius:12px;background:#141414;color:#FFE14D;display:grid;place-items:center;font-weight:800;font-size:20px;flex:none}
.mt{flex:1;min-width:0}.mt b{display:block;font-size:19px}.mt small{color:#6b6459;font-size:16px}
.otp{font-family:'JetBrains Mono',monospace;font-weight:800;font-size:30px;background:#FFE14D;border:2px solid #141414;border-radius:12px;padding:6px 14px;white-space:nowrap}
.sub{margin-top:14px;font-size:16px;color:#1F7A50;font-weight:600}
.brand{position:absolute;left:64px;bottom:34px;display:flex;align-items:center;gap:12px;font-family:'Bricolage Grotesque',sans-serif;font-weight:800;font-size:26px}
.logo{width:40px;height:40px}
</style></head><body><div class="wrap"><div>
<span class="badge"><span class="dot"></span>${esc(h.badge)}</span>
<h1>${esc(h.h1a)}<br><span class="hl">${esc(h.h1b)}</span></h1>
<div class="ticks">${h.ticks.map((x) => `<span>${esc(x)}</span>`).join("")}</div>
</div><div class="card"><div class="lab">${esc(t.app.yourAddress)}</div>
<div class="addr">mint.otter.7xk2q9@sunbox.example</div><div class="bar"><i></i></div>
<div class="mail"><div class="av">N</div><div class="mt"><b>Notion</b><small>${esc(FROM[lc])}</small></div><span class="otp">482 913</span></div>
<div class="sub">✓ ${esc(SUB[lc])}</div></div></div>
<div class="brand"><svg class="logo" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="8" fill="#FFE14D" stroke="#141414" stroke-width="1.5"/><g fill="none" stroke="#141414" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="9" width="18" height="14" rx="2"/><path d="m7 11 9 6 9-6"/></g></svg>MailVault Temp</div>
</body></html>`;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
for (const lc of ["vi", "en", "ja"]) {
  const p = await ctx.newPage();
  // a file:// page so the @font-face file URLs are same-origin and actually load
  const tmp = join(OUT, `.og-${lc}.html`);
  writeFileSync(tmp, page(lc));
  await p.goto(pathToFileURL(tmp).href, { waitUntil: "load" });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: join(OUT, `og-${lc}.png`), type: "png" });
  const loaded = await p.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family));
  if (!loaded.some((f) => f.includes("Bricolage"))) throw new Error(`fonts did not load for ${lc}: ${loaded.join(",")}`);
  await p.close();
  rmSync(tmp);
  console.log(`og-${lc}.png`);
}
await browser.close();
