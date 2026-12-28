#!/usr/bin/env node
/**
 * DNS + endpoint health (read-only). Each pool domain must route mail to Cloudflare Email
 * Routing (MX route1-3.mx.cloudflare.net, SPF include, DMARC); the brand site must answer
 * /api/v1/status with JSON. Exits 1 on any problem.
 * Env: TEMP_POOL_DOMAINS or TEMP_ADMIN_URL + TEMP_ADMIN_TOKEN; TEMP_SITE_ORIGIN (optional).
 */
import { doh, poolDomains, routingHealth, summary, table } from "./lib.mjs";

const domains = await poolDomains();
const origin = (process.env.TEMP_SITE_ORIGIN || "").replace(/\/$/, "");
if (!domains.length && !origin) {
  await summary("DNS health: nothing configured (TEMP_POOL_DOMAINS / TEMP_ADMIN_URL / TEMP_SITE_ORIGIN). Nothing to do.");
  process.exit(0);
}

let bad = 0;
const rows = [];
for (const d of domains) {
  try {
    const [mx, txt, dmarc] = await Promise.all([doh(d, "MX"), doh(d, "TXT"), doh(`_dmarc.${d}`, "TXT")]);
    const h = routingHealth({ mx, txt, dmarc });
    if (!h.ok) bad++;
    rows.push([d, h.ok ? "ok" : "**FAIL**", h.problems.join("; ") || "—"]);
  } catch (e) {
    bad++;
    rows.push([d, "**ERROR**", String(e.message || e)]);
  }
}

let site = "not configured";
if (origin) {
  try {
    const t0 = Date.now();
    const r = await fetch(`${origin}/api/v1/status`, { headers: { accept: "application/json" } });
    const j = r.headers.get("content-type")?.includes("json") ? await r.json() : null;
    site = r.ok && j ? `ok · mode ${j.mode} · ${Date.now() - t0} ms` : `**FAIL** ${r.status}`;
    if (!(r.ok && j)) bad++;
  } catch (e) {
    bad++;
    site = `**ERROR** ${e.message || e}`;
  }
}

await summary([`## DNS / endpoint health (${new Date().toISOString()})`, "", `Brand \`/api/v1/status\`: ${site}`, "", rows.length ? table(["pool domain", "routing", "problems"], rows) : "_No pool domains._"].join("\n"));
process.exit(bad ? 1 : 0);
