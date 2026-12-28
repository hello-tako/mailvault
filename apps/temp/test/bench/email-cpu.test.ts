/**
 * email() CPU benchmark on the synthetic 200-mail corpus (REVIEW.md §B2; DESIGN.md §4).
 * Workers Free gives 10 ms CPU per invocation; the target is p99 < 5 ms for the parse work.
 * Runs in Node's V8 (same engine family as workerd); production truth is Workers Logs
 * `cpuTime` for the `email` handler, which SETUP.md §10 tells the owner to watch.
 *
 * Measured per message: (1) mimeLite + sender policy, which is all the CPU email() spends
 * besides one HMAC, as process CPU time (not wall time, so a busy CI box or a parallel job
 * does not count), best of 3 runs; (2) the whole handleEmail() with stub bindings, wall time,
 * a loose upper bound that includes crypto.subtle and stream reads.
 */
import { describe, expect, test } from "vitest";
import { buildCorpus } from "./corpus";
import { mimeLite } from "../../src/ingest/mime-lite";
import { classifySender } from "../../src/ingest/sender-policy";
import { handleEmail } from "../../src/ingest/email";
import { generateAddress } from "../../src/ingest/address";
import type { Env } from "../../src/env";

const KEY = "bench-addr-key-0123456789abcdef";
const STRICT = process.env.BENCH_STRICT !== "0";

/** CPU milliseconds spent by this process while fn runs (user + system). */
function cpuMs(fn: () => void): number {
  const t0 = process.cpuUsage();
  fn();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000;
}

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

function stubEnv(): Env {
  const stmt = { bind: () => stmt, all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) };
  return {
    ENVIRONMENT: "test",
    ADDR_KEY: KEY,
    POOL_DOMAINS: "sunbox.example",
    TEMP_DB: { prepare: () => stmt } as unknown as D1Database,
    TEMP_INBOX: {
      idFromName: () => ({}),
      get: () => ({ deliver: async () => ({ ok: true, id: 1, rowsWritten: 1, purgeRows: 1 }) }),
    } as unknown as Env["TEMP_INBOX"],
  } as Env;
}

describe("email() CPU on a synthetic 200-mail corpus", async () => {
  const to = (await generateAddress(KEY, "sunbox.example")).address;
  const corpus = buildCorpus(to);

  test("corpus is 200 synthetic messages, all under the 2 MiB cap", () => {
    expect(corpus).toHaveLength(200);
    for (const m of corpus) expect(m.raw.byteLength).toBeLessThan(2 * 1024 * 1024);
    expect(new Set(corpus.map((m) => m.kind)).size).toBeGreaterThanOrEqual(9);
  });

  test("mimeLite + sender policy: p99 < 5 ms, max < 10 ms", () => {
    for (const m of corpus.slice(0, 40)) mimeLite(m.raw); // warm the JIT like a hot isolate
    const all: number[] = [];
    const byKind = new Map<string, number[]>();
    for (const m of corpus) {
      const run = () => {
        const s = mimeLite(m.raw);
        classifySender(s.fromAddr, s.auth.dkimDomain);
      };
      const dt = Math.min(cpuMs(run), cpuMs(run), cpuMs(run));
      all.push(dt);
      byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), dt]);
    }
    const rows = [...byKind].map(([k, v]) => `${k.padEnd(20)} n=${String(v.length).padStart(3)} p50=${pct(v, 50).toFixed(3)} p99=${pct(v, 99).toFixed(3)} max=${Math.max(...v).toFixed(3)} ms`);
    console.log(`mimeLite CPU p50=${pct(all, 50).toFixed(3)} p95=${pct(all, 95).toFixed(3)} p99=${pct(all, 99).toFixed(3)} max=${Math.max(...all).toFixed(3)} ms\n${rows.join("\n")}`);
    if (STRICT) {
      expect(pct(all, 99)).toBeLessThan(5);
      expect(Math.max(...all)).toBeLessThan(10);
    }
  });

  test("whole handleEmail() with stub bindings delivers all 200 (bank mail as metadata only); wall p99 < 25 ms", async () => {
    const env = stubEnv();
    const times: number[] = [];
    const outcomes = new Map<string, number>();
    for (const m of corpus) {
      const msg = {
        from: m.from,
        to,
        rawSize: m.raw.byteLength,
        raw: new Response(m.raw).body!,
        headers: new Headers(),
        setReject: () => {},
      } as unknown as ForwardableEmailMessage;
      const t0 = performance.now();
      const o = await handleEmail(msg, env);
      times.push(performance.now() - t0);
      outcomes.set(o, (outcomes.get(o) ?? 0) + 1);
    }
    console.log(`handleEmail wall p50=${pct(times, 50).toFixed(3)} p99=${pct(times, 99).toFixed(3)} max=${Math.max(...times).toFixed(3)} ms; outcomes ${JSON.stringify(Object.fromEntries(outcomes))}`);
    expect(outcomes.get("delivered")).toBe(200);
    // wall time on a shared runner: only a gross-regression guard
    if (STRICT) expect(pct(times, 99)).toBeLessThan(25);
  });
});
