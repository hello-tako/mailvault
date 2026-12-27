#!/usr/bin/env node
/**
 * Static site build for MailVault Temp (DESIGN.md §14). Every page is a static asset
 * (free, unlimited); only /api/* and /admin/* run the worker.
 *
 *   node site/build.mjs            → site/dist
 * Env (all optional, read at build time):
 *   SITE_ORIGIN         https://<brand domain>      canonical / hreflang / sitemap
 *   TURNSTILE_SITE_KEY  public Turnstile site key   (empty = dev mode, sends cf=dev)
 *   MAILVAULT_URL       MailVault main origin for CTA links
 *   CF_BEACON_TOKEN     Cloudflare Web Analytics token (optional)
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "dist");
const ORIGIN = (process.env.SITE_ORIGIN || "https://temp.example").replace(/\/$/, "");
const SITEKEY = process.env.TURNSTILE_SITE_KEY || "";
const MAILVAULT = (process.env.MAILVAULT_URL || "https://mailvault.example").replace(/\/$/, "");
const BEACON = process.env.CF_BEACON_TOKEN || "";
const LOCALES = ["vi", "en", "ja"];
const DEFAULT = "vi"; // Vietnamese is the default locale (served at /)
const T = Object.fromEntries(LOCALES.map((l) => [l, JSON.parse(readFileSync(join(HERE, "i18n", `${l}.json`), "utf8"))]));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hash = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10);

// Empty dist/ in place (keeping the directory) so a running `wrangler dev` keeps watching it.
if (existsSync(DIST)) for (const f of readdirSync(DIST)) rmSync(join(DIST, f), { recursive: true, force: true });
mkdirSync(join(DIST, "assets"), { recursive: true });
cpSync(join(HERE, "public", "fonts"), join(DIST, "fonts"), { recursive: true });

// --- assets ---------------------------------------------------------------------------
const css = readFileSync(join(HERE, "public", "tm.css"));
const cssName = `tm.${hash(css)}.css`;
writeFileSync(join(DIST, "assets", cssName), css);

const js = await build({
  entryPoints: { app: join(HERE, "app", "main.ts") },
  bundle: true,
  splitting: true,
  format: "esm",
  target: "es2020",
  minify: true,
  outdir: join(DIST, "assets"),
  entryNames: "[name].[hash]",
  chunkNames: "c.[hash]",
  metafile: true,
  legalComments: "none",
  logLevel: "warning",
});
const appJs = Object.keys(js.metafile.outputs).find((p) => /assets\/app\.[^/]+\.js$/.test(p)).split("/").pop();

const LOGO = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`;

// --- routes ---------------------------------------------------------------------------
const PAGES = ["home", "ten", "hour", "faq", "terms", "privacy", "aup", "le"];
function path(lc, page) {
  const base = `/${lc}/`;
  switch (page) {
    case "home":
      return base;
    case "ten":
      return `${base}${T[lc].slugs.ten}/`;
    case "hour":
      return `${base}${T[lc].slugs.hour}/`;
    case "faq":
      return `${base}faq/`;
    case "terms":
      return `${base}terms/`;
    case "privacy":
      return `${base}privacy/`;
    case "aup":
      return `${base}acceptable-use/`;
    case "le":
      return `${base}law-enforcement/`;
  }
}

function head(lc, page, title, description, { jsonld = [], app = false } = {}) {
  const t = T[lc];
  const alt = LOCALES.map((l) => `<link rel="alternate" hreflang="${l}" href="${ORIGIN}${path(l, page)}">`).join("");
  const xdef = page === "home" ? `<link rel="alternate" hreflang="x-default" href="${ORIGIN}/">` : `<link rel="alternate" hreflang="x-default" href="${ORIGIN}${path(DEFAULT, page)}">`;
  return `<!doctype html><html lang="${t.meta.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">
<link rel="canonical" href="${ORIGIN}${path(lc, page)}">${alt}${xdef}
<meta property="og:type" content="website"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${ORIGIN}${path(lc, page)}"><meta property="og:locale" content="${t.meta.ogLocale}"><meta name="twitter:card" content="summary">
<meta name="theme-color" content="#FFF8EC"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/fonts/8143a9d7a4.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/${cssName}">
${jsonld.map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`).join("")}
${app ? `<script type="module" src="/assets/${appJs}"></script>` : ""}
${BEACON ? `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${esc(BEACON)}"}'></script>` : ""}
</head>`;
}

function nav(lc, page) {
  const t = T[lc];
  const langs = LOCALES.map((l) => `<a href="${path(l, page)}" hreflang="${l}" lang="${l}"${l === lc ? ' aria-current="page"' : ""}>${l.toUpperCase()}</a>`).join("");
  return `<a class="sr" href="#app">${esc(t.nav.skip)}</a>
<div id="langhint" class="langhint" hidden></div>
<nav class="nb"><a class="logo" href="${path(lc, "home")}"><span class="mk">${LOGO}</span>MailVault <small>TEMP</small></a>
<a href="${path(lc, "ten")}">${esc(t.nav.ten)}</a><a href="${path(lc, "hour")}">${esc(t.nav.hour)}</a><a href="${path(lc, "faq")}">${esc(t.nav.faq)}</a>
<span class="sp"></span><div class="lang" aria-label="Language">${langs}</div>
<a class="btn hide-m" href="${MAILVAULT}/?src=temp&amp;w=nav" rel="noopener">${esc(t.nav.mailvault)}</a></nav>`;
}

function footer(lc) {
  const t = T[lc];
  const langs = LOCALES.map((l) => `<a href="${path(l, "home")}" hreflang="${l}"${l === lc ? ' aria-current="page"' : ""}>${l.toUpperCase()}</a>`).join("");
  return `<footer class="foot"><a class="logo" href="${path(lc, "home")}" style="font-size:15px"><span class="mk" style="width:22px;height:22px">${LOGO}</span>MailVault Temp</a>
<a href="${path(lc, "terms")}">${esc(t.footer.terms)}</a><a href="${path(lc, "aup")}">${esc(t.footer.aup)}</a><a href="${path(lc, "privacy")}">${esc(t.footer.privacy)}</a><a href="${path(lc, "le")}">${esc(t.footer.abuse)}</a><a href="${path(lc, "le")}">${esc(t.footer.le)}</a>
<span class="sp"></span><div class="lang">${langs}</div></footer>`;
}

/** Server-rendered skeleton of the app (address card + inbox) so first paint matches t1. */
function appShell(lc, page) {
  const t = T[lc];
  const h1a = page === "ten" || page === "hour" ? t.pages[page].h1a : t.hero.h1a;
  const h1b = page === "ten" || page === "hour" ? t.pages[page].h1b : t.hero.h1b;
  return `<main id="app" class="wrap" aria-live="polite">
<section class="hero"><div class="copy"><span class="chip ok"><span class="dot"></span>${esc(t.hero.badge)}</span>
<h1 style="margin-top:14px">${esc(h1a)}<br><span class="hl">${esc(h1b)}</span></h1>
<p class="lead">${esc(t.hero.lead)}</p><div class="ticks">${t.hero.ticks.map((x) => `<span>${esc(x)}</span>`).join("")}</div></div>
<div class="card addr" id="addr"><div class="ahead"><span class="label">${esc(t.app.yourAddress)}</span><span class="sp"></span></div>
<div class="addr-line"><span class="a"><span class="loc skeleton">mint.otter.7xk2q9@sunbox.example</span></span><button class="btn pri cp" disabled>${esc(t.app.copy)}</button></div>
<div class="prog"><span>${esc(t.app.creating)}</span></div></div></section>
<section class="inbox-sec"><div class="card panel"><div class="panel-h"><h2>${esc(t.app.inbox)}</h2></div><div class="wait"><span class="dot off"></span>${esc(t.app.waiting)}</div></div>
<div class="side"><div class="card upsell"><span class="chip">${esc(t.app.upsellChip)}</span><h3>${esc(t.app.upsellH)}</h3><p>${esc(t.app.upsellP)}</p><a class="btn ink" href="${MAILVAULT}/register?src=temp&amp;w=side" rel="noopener">${esc(t.app.upsellBtn)}</a></div></div></section>
</main>`;
}

function seo(lc) {
  const s = T[lc].seo;
  const marq = [...s.marquee, s.marquee[0]].map((m, i) => `<span>${esc(m)}</span>${i < s.marquee.length ? "<em>✸</em>" : ""}`).join("");
  return `<div id="seo"><div class="marq" aria-hidden="true">${marq}</div><div class="wrap">
<section class="sec"><span class="chip">${esc(s.howChip)}</span><h2 class="t">${esc(s.howH)}</h2><div class="grid3">${s.steps
    .map((x, i) => `<div class="card tile"><span class="n">0${i + 1}</span><h3>${esc(x.h)}</h3><p>${esc(x.p)}</p></div>`)
    .join("")}</div></section>
<section class="sec"><h2 class="t">${esc(s.diffH)}</h2><p class="sub">${esc(s.diffSub)}</p><div class="grid4">${s.feats
    .map((x) => `<div class="card tile"><h3>${esc(x.h)}</h3><p>${esc(x.p)}</p></div>`)
    .join("")}</div>
<table class="cmp"><thead><tr>${s.cmpHead.map((h, i) => `<th${i === 3 ? ' class="mv"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${s.cmpRows
    .map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<td><b>${esc(c)}</b></td>` : `<td${i === 3 ? ' class="mv"' : ""}>${esc(c)}</td>`)).join("")}</tr>`)
    .join("")}</tbody></table></section>
<section class="sec" id="faq"><span class="chip">${esc(s.faqChip)}</span><div class="faq">${s.faq
    .map((q, i) => `<details class="card"${i === 0 ? " open" : ""}><summary>${esc(q.q)}</summary><p>${esc(q.a)}</p></details>`)
    .join("")}</div></section>
<section class="card cta-band"><div style="flex:1"><span class="chip">${esc(s.ctaChip)}</span><h2 style="margin-top:8px">${esc(s.ctaH)}</h2></div><a class="btn lg ink" href="${MAILVAULT}/register?src=temp&amp;w=band" rel="noopener">${esc(s.ctaBtn)}</a></section>
</div></div>`;
}

function config(lc, page) {
  const t = T[lc];
  const cfg = {
    lang: lc,
    ttl: page === "hour" ? 3600 : 600,
    sitekey: SITEKEY,
    mailvault: MAILVAULT,
    home: path(lc, "home"),
    paths: Object.fromEntries(LOCALES.map((l) => [l, path(l, "home")])),
    hints: Object.fromEntries(LOCALES.map((l) => [l, T[l].langhint])),
    t: { app: t.app, reader: t.reader, expiring: t.expiring, expired: t.expired, busy: t.busy, errors: t.errors },
  };
  return `<script type="application/json" id="mvt-config">${JSON.stringify(cfg).replace(/</g, "\\u003c")}</script>`;
}

function faqLd(lc) {
  return { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: T[lc].seo.faq.map((q) => ({ "@type": "Question", name: q.q, acceptedAnswer: { "@type": "Answer", text: q.a } })) };
}
function appLd(lc) {
  return { "@context": "https://schema.org", "@type": "WebApplication", name: "MailVault Temp", url: `${ORIGIN}${path(lc, "home")}`, applicationCategory: "UtilitiesApplication", operatingSystem: "Any", inLanguage: lc, offers: { "@type": "Offer", price: "0", priceCurrency: "USD" }, description: T[lc].meta.description };
}

function write(rel, html) {
  const file = join(DIST, rel.replace(/^\//, ""), rel.endsWith("/") ? "index.html" : "");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, html);
}

function appPage(lc, page) {
  const t = T[lc];
  const meta = page === "home" ? t.meta : t.pages[page];
  return `${head(lc, page, meta.title, meta.description, { jsonld: [appLd(lc), faqLd(lc)], app: true })}<body>${nav(lc, page)}${appShell(lc, page)}${seo(lc)}${footer(lc)}${config(lc, page)}</body></html>`;
}

function proseSections(sections) {
  return sections.map((s) => `<h2>${esc(s.h)}</h2>${s.p.map((p) => `<p>${esc(p)}</p>`).join("")}`).join("");
}

function legalPage(lc, page) {
  const t = T[lc];
  const doc = t.legal[page];
  return `${head(lc, page, `${doc.title} — MailVault Temp`, doc.title)}<body>${nav(lc, page)}<main class="wrap"><article class="prose"><h1>${esc(doc.title)}</h1><p class="meta">${esc(t.legal.updated)}</p>${proseSections(doc.sections)}</article></main>${footer(lc)}</body></html>`;
}

function faqPage(lc) {
  const t = T[lc];
  const p = t.pages.faq;
  return `${head(lc, "faq", p.title, p.description, { jsonld: [faqLd(lc)] })}<body>${nav(lc, "faq")}<main class="wrap"><article class="prose"><h1>${esc(p.h1)}</h1>${t.seo.faq.map((q) => `<h2>${esc(q.q)}</h2><p>${esc(q.a)}</p>`).join("")}<p style="margin-top:24px"><a class="btn pri" href="${path(lc, "home")}">${esc(t.app.createBtn)} →</a></p></article></main>${footer(lc)}</body></html>`;
}

const urls = [];
for (const lc of LOCALES) {
  for (const page of PAGES) {
    const p = path(lc, page);
    urls.push(p);
    if (page === "home" || page === "ten" || page === "hour") write(p, appPage(lc, page));
    else if (page === "faq") write(p, faqPage(lc));
    else write(p, legalPage(lc, page));
  }
}
// "/" serves the Vietnamese home (canonical /vi/)
write("/", appPage(DEFAULT, "home"));
{
  const t = T.en.pages.notFound;
  const v = T.vi.pages.notFound;
  write(
    "/404.html",
    `${head("en", "home", t.title, t.p)}<body>${nav("vi", "home")}<main class="wrap"><article class="prose"><h1>${esc(v.h1)} · ${esc(t.h1)}</h1><p>${esc(v.p)}</p><p>${esc(t.p)}</p><p><a class="btn pri" href="/">${esc(v.home)}</a></p></article></main></body></html>`.replace(
      /<link rel="canonical"[^>]+>/,
      '<meta name="robots" content="noindex">',
    ),
  );
}

writeFileSync(
  join(DIST, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${LOCALES.flatMap((lc) =>
    PAGES.map(
      (page) =>
        `<url><loc>${ORIGIN}${path(lc, page)}</loc>${LOCALES.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${ORIGIN}${path(l, page)}"/>`).join("")}</url>`,
    ),
  ).join("\n")}\n</urlset>\n`,
);
writeFileSync(join(DIST, "robots.txt"), `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writeFileSync(join(DIST, "favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="8" fill="#FFE14D" stroke="#141414" stroke-width="1.5"/><g fill="none" stroke="#141414" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="9" width="18" height="14" rx="2"/><path d="m7 11 9 6 9-6"/></g></svg>`);

const wsHost = ORIGIN.replace(/^https?:\/\//, "");
const csp = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "frame-src https://challenges.cloudflare.com",
  `connect-src 'self' wss://${wsHost} https://cloudflareinsights.com`,
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");
writeFileSync(
  join(DIST, "_headers"),
  `/*\n  Content-Security-Policy: ${csp}\n  Strict-Transport-Security: max-age=31536000; includeSubDomains\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n  Cross-Origin-Opener-Policy: same-origin\n\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n\n/fonts/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
);

console.log(`site: ${urls.length + 2} pages → ${DIST} (app ${appJs}, css ${cssName})`);
