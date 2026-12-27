#!/usr/bin/env node
/**
 * Onboard one POOL domain on the SEPARATE temp Cloudflare account (DESIGN.md §12).
 * Run by hand only — never from the main CI. Dry-run by default; pass --apply to change things.
 *
 *   CF_API_TOKEN=…           token scoped to the TEMP account only:
 *                            Zone:Read, Zone:DNS:Edit, Zone:Email Routing Rules:Edit (+ Email Routing Addresses: Read)
 *   TEMP_ADMIN_URL=https://<brand domain>   TEMP_ADMIN_TOKEN=…  (the worker's ADMIN_TOKEN secret)
 *
 *   node scripts/domain-onboard.mjs --domain sunbox.example            # plan only
 *   node scripts/domain-onboard.mjs --domain sunbox.example --apply    # do it
 *
 * Steps: find zone → enable Email Routing (MX/SPF records) → catch-all → Worker
 * `mailvault-temp` → DMARC p=reject (domain never sends) → register in D1 via
 * /admin/domains (status probing) → DoH MX check → PATCH status active.
 */
const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes("--apply");
const domain = (arg("domain") || "").trim().toLowerCase();
const worker = arg("worker") || "mailvault-temp";
const FORBIDDEN = ["tung" + ".codes", "tungjp" + ".store", "omnipos" + ".tech"]; // owner's real domains: never in the pool

if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) {
  console.error("usage: --domain <pool domain> [--apply] [--worker mailvault-temp]");
  process.exit(2);
}
if (FORBIDDEN.some((f) => domain === f || domain.endsWith("." + f))) {
  console.error(`refusing: ${domain} is one of the owner's real domains and must never be a disposable pool domain`);
  process.exit(3);
}

const token = process.env.CF_API_TOKEN;
const adminUrl = (process.env.TEMP_ADMIN_URL || "").replace(/\/$/, "");
const adminToken = process.env.TEMP_ADMIN_TOKEN;
const log = (...a) => console.log(APPLY ? "•" : "• [plan]", ...a);

async function cf(path, init = {}) {
  if (!token) throw new Error("CF_API_TOKEN missing");
  const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(`${init.method || "GET"} ${path} → ${r.status} ${JSON.stringify(j.errors || j)}`);
  return j.result;
}

async function admin(path, method, body) {
  if (!adminUrl || !adminToken) throw new Error("TEMP_ADMIN_URL / TEMP_ADMIN_TOKEN missing");
  const r = await fetch(`${adminUrl}${path}`, { method, headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${await r.text()}`);
  return r.json();
}

async function mxOk() {
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${domain}&type=MX`, { headers: { accept: "application/dns-json" } });
  const j = await r.json();
  return (j.Answer || []).some((a) => /\.mx\.cloudflare\.net\.?$/i.test(String(a.data)));
}

const zones = token ? await cf(`/zones?name=${encodeURIComponent(domain)}`) : [];
const zone = zones[0];
if (!zone) {
  console.error(`zone ${domain} not found on this account. Add it (Free plan) and switch nameservers first.`);
  if (APPLY) process.exit(4);
}
log(`zone ${domain} → ${zone?.id ?? "?"} (${zone?.status ?? "?"})`);

log("enable Email Routing (adds the MX + SPF records Cloudflare requires)");
if (APPLY) {
  try {
    await cf(`/zones/${zone.id}/email/routing/dns`, { method: "POST", body: "{}" });
  } catch (e) {
    console.warn("  /email/routing/dns failed, trying legacy /enable:", e.message);
    await cf(`/zones/${zone.id}/email/routing/enable`, { method: "POST", body: "{}" });
  }
}

log(`catch-all → Worker ${worker}`);
if (APPLY) {
  await cf(`/zones/${zone.id}/email/routing/rules/catch_all`, {
    method: "PUT",
    body: JSON.stringify({ name: "mailvault-temp catch-all", enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [worker] }] }),
  });
}

log("DMARC TXT _dmarc: v=DMARC1; p=reject; sp=reject (pool domains never send mail)");
if (APPLY) {
  const existing = await cf(`/zones/${zone.id}/dns_records?type=TXT&name=_dmarc.${domain}`);
  if (!existing.length) {
    await cf(`/zones/${zone.id}/dns_records`, { method: "POST", body: JSON.stringify({ type: "TXT", name: `_dmarc.${domain}`, content: "v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s", ttl: 3600 }) });
  }
}

log(`register in D1: POST ${adminUrl || "<TEMP_ADMIN_URL>"}/admin/domains (status=probing)`);
if (APPLY) await admin("/admin/domains", "POST", { domain, zone_id: zone.id });

log("check MX via DoH, then activate");
if (APPLY) {
  let ok = false;
  for (let i = 0; i < 10 && !ok; i++) {
    ok = await mxOk();
    if (!ok) await new Promise((r) => setTimeout(r, 6000));
  }
  if (!ok) {
    console.warn("MX not visible yet; leaving status=probing. Re-run later or PATCH /admin/domains/" + domain + " {status:'active'}");
    process.exit(0);
  }
  await admin(`/admin/domains/${domain}`, "PATCH", { status: "active" });
  console.log(`✓ ${domain} is active in the pool`);
} else {
  console.log("\nDry run only. Re-run with --apply to make these changes.");
}
