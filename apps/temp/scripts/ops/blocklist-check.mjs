#!/usr/bin/env node
/**
 * Pool domain blocklist check (read-only; DESIGN.md §12). For each pool domain:
 *   - public disposable-domain lists that sign-up forms use to refuse temp mail (the usual
 *     way a pool domain "burns"),
 *   - DNS blocklists (Spamhaus DBL, SURBL, URIBL). These refuse queries from public
 *     resolvers; a refused query is reported as "unknown", never as clean.
 * Exits 1 when any domain is listed, so the scheduled run shows red and notifies.
 * Env: TEMP_POOL_DOMAINS or TEMP_ADMIN_URL + TEMP_ADMIN_TOKEN.
 */
import { resolve4 } from "node:dns/promises";
import { dnsblVerdict, listedIn, parseList, poolDomains, summary, table } from "./lib.mjs";

const LISTS = {
  "disposable-email-domains": "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf",
  fakefilter: "https://raw.githubusercontent.com/7c/fakefilter/main/txt/data.txt",
  "burner-email-providers": "https://raw.githubusercontent.com/wesbos/burner-email-providers/master/emails.txt",
};
const DNSBL = ["dbl.spamhaus.org", "multi.surbl.org", "multi.uribl.com"];

const domains = await poolDomains();
if (!domains.length) {
  await summary("Blocklist check: no pool domains configured (TEMP_POOL_DOMAINS or TEMP_ADMIN_URL/TEMP_ADMIN_TOKEN). Nothing to do.");
  process.exit(0);
}

const sets = {};
for (const [name, url] of Object.entries(LISTS)) {
  try {
    const r = await fetch(url);
    sets[name] = r.ok ? parseList(await r.text()) : null;
  } catch {
    sets[name] = null;
  }
}

let listed = 0;
const rows = [];
for (const d of domains) {
  const cells = [d];
  for (const name of Object.keys(LISTS)) {
    const s = sets[name];
    const hit = s ? listedIn(d, s) : null;
    if (hit) listed++;
    cells.push(s === null ? "fetch failed" : hit ? "**LISTED**" : "—");
  }
  for (const zone of DNSBL) {
    let v;
    try {
      v = dnsblVerdict(zone, await resolve4(`${d}.${zone}`));
    } catch (e) {
      v = e && (e.code === "ENOTFOUND" || e.code === "ENODATA") ? "clean" : "unknown";
    }
    if (v === "listed") listed++;
    cells.push(v === "listed" ? "**LISTED**" : v === "clean" ? "—" : "unknown");
  }
  rows.push(cells);
}

await summary(
  [
    `## Pool domain blocklists (${new Date().toISOString().slice(0, 10)})`,
    "",
    table(["domain", ...Object.keys(LISTS), ...DNSBL], rows),
    "",
    listed
      ? `${listed} listing(s). A domain on a disposable list is expected over time; when sign-ups start failing, move it to cooldown (\`PATCH /admin/domains/<d>\` \`{"status":"cooldown"}\`) and activate a fresh one.`
      : "No listings found.",
  ].join("\n"),
);
process.exit(listed ? 1 : 0);
