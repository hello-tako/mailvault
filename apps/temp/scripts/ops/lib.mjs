/**
 * Shared helpers for the temp ops workflows (.github/workflows/temp-*.yml). Pure functions
 * are exported for test/unit/ops.test.ts; network calls stay in the entry scripts.
 * Nothing here writes to Cloudflare: the workflows are read-only reporters.
 */

export const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Pool domains from TEMP_POOL_DOMAINS (comma list) or the admin API (active + cooldown). */
export async function poolDomains(env = process.env, fetchImpl = fetch) {
  const fromVar = (env.TEMP_POOL_DOMAINS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (fromVar.length) return fromVar.filter((d) => DOMAIN_RE.test(d));
  if (!env.TEMP_ADMIN_URL || !env.TEMP_ADMIN_TOKEN) return [];
  const r = await fetchImpl(`${env.TEMP_ADMIN_URL.replace(/\/$/, "")}/admin/domains`, { headers: { authorization: `Bearer ${env.TEMP_ADMIN_TOKEN}` } });
  if (!r.ok) throw new Error(`admin /domains → ${r.status}`);
  const rows = await r.json();
  return rows.filter((x) => x.status === "active" || x.status === "cooldown").map((x) => String(x.domain).toLowerCase()).filter((d) => DOMAIN_RE.test(d));
}

/** Parse a newline list (comments with #) into a Set of lowercase domains. */
export function parseList(text) {
  const out = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const d = line.replace(/#.*/, "").trim().toLowerCase();
    if (d && DOMAIN_RE.test(d)) out.add(d);
  }
  return out;
}

/** A domain is listed when it, or a parent of it, is in the set. */
export function listedIn(domain, set) {
  const parts = domain.split(".");
  for (let i = 0; i < parts.length - 1; i++) if (set.has(parts.slice(i).join("."))) return true;
  return false;
}

/**
 * DNSBL answer → verdict. Spamhaus DBL: 127.0.1.2–127.0.1.106 listed, 127.255.255.252–255
 * means the query was refused (open/public resolver) so the result is unknown.
 * SURBL multi: 127.0.0.x with any bit set = listed (127.0.0.1 = refused).
 * URIBL multi: 127.0.0.1 = refused, other 127.0.0.x = listed.
 */
export function dnsblVerdict(zone, addrs) {
  if (!addrs || !addrs.length) return "clean";
  const a = addrs[0];
  if (zone.endsWith("spamhaus.org")) {
    if (a.startsWith("127.255.255.")) return "unknown";
    return a.startsWith("127.0.1.") ? "listed" : "unknown";
  }
  if (a === "127.0.0.1") return "unknown";
  return a.startsWith("127.0.0.") ? "listed" : "unknown";
}

/** Cloudflare DoH JSON → list of record data strings of the wanted type. */
export function dohData(json, type) {
  const T = { A: 1, MX: 15, TXT: 16, NS: 2 }[type];
  return (json?.Answer || []).filter((x) => x.type === T).map((x) => String(x.data).replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
}

/** Email Routing health of one pool domain from its MX / TXT / DMARC answers. */
export function routingHealth({ mx, txt, dmarc }) {
  const problems = [];
  const hosts = mx.map((m) => m.split(/\s+/).pop().replace(/\.$/, "").toLowerCase());
  if (!hosts.length) problems.push("no MX");
  else if (!hosts.every((h) => /^route\d\.mx\.cloudflare\.net$/.test(h))) problems.push(`MX not Cloudflare Email Routing (${hosts.join(", ")})`);
  if (!txt.some((t) => /^v=spf1/i.test(t))) problems.push("no SPF");
  else if (!txt.some((t) => /include:_spf\.mx\.cloudflare\.net/i.test(t))) problems.push("SPF lacks include:_spf.mx.cloudflare.net");
  if (!dmarc.some((t) => /^v=DMARC1/i.test(t))) problems.push("no DMARC");
  return { ok: problems.length === 0, problems };
}

export async function doh(name, type, fetchImpl = fetch) {
  const r = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" } });
  if (!r.ok) throw new Error(`DoH ${name} ${type} → ${r.status}`);
  return dohData(await r.json(), type);
}

/** Markdown table helper. */
export function table(head, rows) {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

/** Append to the GitHub job summary when running in Actions, else print. */
export async function summary(md) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (f) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(f, md + "\n");
  }
  console.log(md);
}

/** Weekly report markdown from /admin/budget days + AE funnel rows. */
export function weeklyMarkdown(days, funnel, now = new Date()) {
  const last7 = days.slice(0, 7);
  const sum = (k) => last7.reduce((s, d) => s + (Number(d[k]) || 0), 0);
  const peak = Math.max(0, ...last7.map((d) => Math.max(((Number(d.rows_written) || 0) + (Number(d.purge_reserve) || 0)) / 100_000, (Number(d.worker_req) || 0) / 100_000, (Number(d.do_req) || 0) / 100_000)));
  const red = last7.filter((d) => d.mode === "RED" || d.mode === "BLACK").length;
  const avgPeak = last7.length ? last7.reduce((s, d) => s + Math.max(((Number(d.rows_written) || 0) + (Number(d.purge_reserve) || 0)) / 100_000, (Number(d.worker_req) || 0) / 100_000, (Number(d.do_req) || 0) / 100_000), 0) / last7.length : 0;
  const ev = Object.fromEntries((funnel || []).map((r) => [r.event, Number(r.n) || 0]));
  const rate = (a, b) => (ev[b] ? `${Math.round(((ev[a] || 0) / ev[b]) * 1000) / 10}%` : "—");
  const upgrade = [];
  if (red >= 2) upgrade.push(`RED/BLACK on ${red} days`);
  if (avgPeak >= 0.6) upgrade.push(`7-day average peak ratio ${Math.round(avgPeak * 100)}%`);
  if ((ev.waitlist_submit || 0) > 200) upgrade.push(`waitlist ${ev.waitlist_submit}/week`);
  return [
    `## MailVault Temp — weekly report (${now.toISOString().slice(0, 10)})`,
    "",
    table(
      ["day", "mode", "inboxes", "mails", "worker req", "DO req", "DO rows (+purge reserve)", "D1 writes", "waitlist"],
      days.slice(0, 7).map((d) => [d.day, d.mode ?? "—", d.inboxes ?? 0, d.mails ?? 0, d.worker_req ?? 0, d.do_req ?? 0, `${d.rows_written ?? 0} (+${d.purge_reserve ?? 0})`, d.d1_writes ?? 0, d.waitlist ?? 0]),
    ),
    "",
    `**7 days:** ${sum("inboxes")} inboxes, ${sum("mails")} mails, peak quota ratio ${Math.round(peak * 100)}%.`,
    "",
    funnel && funnel.length
      ? `**Funnel (Analytics Engine, 7 days):** first mail ${rate("first_mail", "inbox_created")} of inboxes · OTP copied ${rate("otp_copied", "inbox_created")} · CTA ${rate("cta_click", "inbox_created")} · claim ${rate("claim_click", "inbox_created")} · waitlist ${ev.waitlist_submit || 0}`
      : "_Funnel: Analytics Engine not configured (set CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN)._",
    "",
    upgrade.length ? `⚠️ **Workers Paid upgrade threshold met (DESIGN.md §17):** ${upgrade.join("; ")}.` : "Upgrade thresholds (DESIGN.md §17): not met.",
  ].join("\n");
}
