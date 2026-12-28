import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
// @ts-expect-error plain .mjs helper without types
import { dnsblVerdict, dohData, listedIn, parseList, poolDomains, routingHealth, weeklyMarkdown } from "../../scripts/ops/lib.mjs";

const ROOT = new URL("../../../../", import.meta.url).pathname;

describe("ops helpers (workflows are read-only reporters)", () => {
  test("lists: comments ignored, parent domains match", () => {
    const s = parseList("# header\nsunbox.example\n bad line here\nMAILPOP.TEST # trailing\n");
    expect([...s].sort()).toEqual(["mailpop.test", "sunbox.example"]);
    expect(listedIn("sunbox.example", s)).toBe(true);
    expect(listedIn("a.sunbox.example", s)).toBe(true);
    expect(listedIn("sunbox.example.org", s)).toBe(false);
  });

  test("DNSBL verdicts never read a refused query as clean", () => {
    expect(dnsblVerdict("dbl.spamhaus.org", [])).toBe("clean");
    expect(dnsblVerdict("dbl.spamhaus.org", ["127.0.1.2"])).toBe("listed");
    expect(dnsblVerdict("dbl.spamhaus.org", ["127.255.255.254"])).toBe("unknown");
    expect(dnsblVerdict("multi.surbl.org", ["127.0.0.1"])).toBe("unknown");
    expect(dnsblVerdict("multi.surbl.org", ["127.0.0.8"])).toBe("listed");
    expect(dnsblVerdict("multi.uribl.com", ["127.0.0.2"])).toBe("listed");
  });

  test("Email Routing health from DoH answers", () => {
    const mx = dohData({ Answer: [15, 15, 15].map((type, i) => ({ type, data: `${10 * (i + 1)} route${i + 1}.mx.cloudflare.net.` })) }, "MX");
    const txt = dohData({ Answer: [{ type: 16, data: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' }] }, "TXT");
    const dmarc = ["v=DMARC1; p=reject"];
    expect(routingHealth({ mx, txt, dmarc })).toEqual({ ok: true, problems: [] });
    const bad = routingHealth({ mx: ["10 mx.other.example."], txt: ["v=spf1 -all"], dmarc: [] });
    expect(bad.ok).toBe(false);
    expect(bad.problems.join("|")).toMatch(/MX not Cloudflare.*SPF lacks.*no DMARC/);
  });

  test("pool domains come from the variable, else the admin API (active + cooldown only)", async () => {
    expect(await poolDomains({ TEMP_POOL_DOMAINS: "A.example, bad_domain ,b.test" })).toEqual(["a.example", "b.test"]);
    expect(await poolDomains({})).toEqual([]);
    const fake = async () => new Response(JSON.stringify([{ domain: "x.example", status: "active" }, { domain: "y.example", status: "retired" }, { domain: "z.example", status: "cooldown" }]));
    expect(await poolDomains({ TEMP_ADMIN_URL: "https://t.example/", TEMP_ADMIN_TOKEN: "t" }, fake)).toEqual(["x.example", "z.example"]);
  });

  test("weekly report flags the DESIGN.md §17 upgrade thresholds", () => {
    const days = Array.from({ length: 7 }, (_, i) => ({ day: `2027-01-0${7 - i}`, mode: i < 2 ? "RED" : "GREEN", inboxes: 1000, mails: 1300, worker_req: 70_000, do_req: 50_000, rows_written: 50_000, purge_reserve: 20_000, d1_writes: 900, waitlist: 40 }));
    const md = weeklyMarkdown(days, [
      { event: "inbox_created", n: 7000 },
      { event: "first_mail", n: 5600 },
      { event: "waitlist_submit", n: 280 },
    ]);
    expect(md).toMatch(/upgrade threshold met/i);
    expect(md).toMatch(/RED\/BLACK on 2 days/);
    expect(md).toMatch(/first mail 80%/);
    expect(weeklyMarkdown([], null)).toMatch(/not configured/);
  });

  test("ops workflows are gated by TEMP_OPS_ENABLED and hold no write permissions", () => {
    for (const f of ["temp-blocklist.yml", "temp-dns-health.yml", "temp-weekly-report.yml"]) {
      const y = readFileSync(`${ROOT}.github/workflows/${f}`, "utf8");
      expect(y, f).toMatch(/if: vars\.TEMP_OPS_ENABLED == 'true'/);
      expect(y, f).toMatch(/permissions:\n {2}contents: read/);
      expect(y, f).not.toMatch(/wrangler|write/);
    }
  });
});
