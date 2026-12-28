/**
 * Sealed Inbox CPU (T3). The DO seals every message of a sealed inbox: one ephemeral P-256
 * key + ECDH + HKDF, then AES-256-GCM over the head and the raw MIME. Measured as process
 * CPU (user + system), best of 3, after a warm-up, in Node's WebCrypto (OpenSSL); workerd
 * uses BoringSSL, same order of cost. The email() handler itself does no sealing, so its
 * 10 ms Free-plan budget is unchanged; production truth is the `seal_ms` AE point.
 */
import { describe, expect, test } from "vitest";
import { importSealPublic, newInboxKey, sealer } from "../../src/seal";

const STRICT = process.env.BENCH_STRICT !== "0";

async function cpuMs(fn: () => Promise<unknown>): Promise<number> {
  const t0 = process.cpuUsage();
  await fn();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000;
}

describe("seal() CPU per message", () => {
  test("head + raw at 4 KB / 64 KB / 256 KB / 2 MB", async () => {
    const k = await newInboxKey();
    const pub = await importSealPublic(k.publicRaw);
    const head = new TextEncoder().encode(JSON.stringify({ fromName: "Notion", fromAddr: "notify@mail.notion.so", subject: "Mã đăng nhập Notion của bạn", preview: "x".repeat(160), otp: { code: "482913", conf: 0.9 }, links: [{ host: "www.notion.so", url: "https://www.notion.so/loginwithemail?token=abc" }] }));
    const one = async (raw: Uint8Array) => {
      const sl = await sealer(pub, "mint.otter.7xk2q9@cskh.dev");
      await sl.seal("head", head);
      await sl.seal("raw", raw);
    };
    for (let i = 0; i < 20; i++) await one(new Uint8Array(4096)); // warm
    const rows: string[] = [];
    const res: Record<string, number> = {};
    for (const [name, size] of [["4KB", 4096], ["64KB", 65536], ["256KB", 262144], ["2MB", 2 * 1024 * 1024]] as const) {
      const raw = crypto.getRandomValues(new Uint8Array(Math.min(size, 65536)));
      const big = new Uint8Array(size);
      for (let o = 0; o < size; o += raw.length) big.set(raw.subarray(0, Math.min(raw.length, size - o)), o);
      const samples: number[] = [];
      for (let i = 0; i < 15; i++) samples.push(Math.min(await cpuMs(() => one(big)), await cpuMs(() => one(big)), await cpuMs(() => one(big))));
      samples.sort((a, b) => a - b);
      res[name] = samples[Math.floor(samples.length / 2)]!;
      rows.push(`${name.padEnd(6)} p50=${res[name]!.toFixed(3)} max=${samples[samples.length - 1]!.toFixed(3)} ms`);
    }
    console.log(`seal CPU (ECDH+HKDF+AES-GCM head+raw)\n${rows.join("\n")}`);
    if (STRICT) {
      expect(res["4KB"]).toBeLessThan(5);
      expect(res["256KB"]).toBeLessThan(8);
    }
  });
});
