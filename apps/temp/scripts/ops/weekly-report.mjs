#!/usr/bin/env node
/**
 * Weekly report (DESIGN.md §15/§17), read-only: 14 days of /admin/budget plus the 7-day
 * funnel from the Workers Analytics Engine SQL API. Written to the job summary; never
 * contains addresses, IPs or mail content (none of those are stored in either source).
 * Env: TEMP_ADMIN_URL + TEMP_ADMIN_TOKEN (required); CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN
 * (optional, Account Analytics Read on the temp account).
 */
import { summary, weeklyMarkdown } from "./lib.mjs";

const { TEMP_ADMIN_URL, TEMP_ADMIN_TOKEN, CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN } = process.env;
if (!TEMP_ADMIN_URL || !TEMP_ADMIN_TOKEN) {
  await summary("Weekly report: TEMP_ADMIN_URL / TEMP_ADMIN_TOKEN not set. Nothing to do.");
  process.exit(0);
}

const r = await fetch(`${TEMP_ADMIN_URL.replace(/\/$/, "")}/admin/budget`, { headers: { authorization: `Bearer ${TEMP_ADMIN_TOKEN}` } });
if (!r.ok) throw new Error(`admin /budget → ${r.status}`);
const { days } = await r.json();

let funnel = null;
if (CF_ACCOUNT_ID && CF_ANALYTICS_TOKEN) {
  const sql = "SELECT index1 AS event, SUM(_sample_interval * double1) AS n FROM mailvault_temp_events WHERE timestamp > NOW() - INTERVAL '7' DAY AND index1 != 'budget' GROUP BY index1 ORDER BY n DESC FORMAT JSON";
  const a = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${CF_ANALYTICS_TOKEN}` },
    body: sql,
  });
  if (a.ok) funnel = (await a.json()).data ?? null;
  else console.warn(`AE SQL → ${a.status}`);
}

await summary(weeklyMarkdown(days, funnel));
