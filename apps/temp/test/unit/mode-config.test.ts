import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { computeMode, projectRatio, ratioOf, type Usage } from "../../src/budget/mode";
import { isForbiddenPoolDomain } from "../../src/config";
import { errorJson } from "../../src/errors";
import { handleEmail } from "../../src/ingest/email";
import type { Env } from "../../src/env";

const ROOT = new URL("../../", import.meta.url).pathname;
const u = (p: Partial<Usage>): Usage => ({ workerReq: 0, doReq: 0, rowsWritten: 0, rowsRead: 0, gbs: 0, pendingPurge: 0, ...p });

describe("budget modes (DESIGN.md §11 table)", () => {
  test.each([
    [u({ rowsWritten: 10_000 }), 0.2, "GREEN"],
    [u({ rowsWritten: 59_000 }), 0.9, "GREEN"],
    [u({ rowsWritten: 10_000 }), 1.05, "AMBER"],
    [u({ workerReq: 61_000 }), 0.7, "AMBER"],
    [u({ doReq: 80_000 }), 0.9, "RED"],
    [u({ rowsWritten: 85_000 }), 0.9, "RED"],
    [u({ rowsRead: 4_100_000 }), 0.9, "RED"],
    [u({ rowsWritten: 80_000, pendingPurge: 15_000 }), 1, "BLACK"],
    // REVIEW.md H2: the purge reserve counts toward the ratio, not only toward BLACK
    [u({ rowsWritten: 50_000, pendingPurge: 31_000 }), 0.9, "RED"],
    [u({ rowsWritten: 35_000, pendingPurge: 26_000 }), 0.9, "AMBER"],
    [u({ workerReq: 95_000 }), 1, "BLACK"],
  ])("%o projected %f → %s", (usage, projected, mode) => {
    expect(computeMode(usage, projected)).toBe(mode);
  });

  test("projection to midnight from the recent rate", () => {
    const now = u({ rowsWritten: 30_000 });
    const prev = u({ rowsWritten: 28_000 });
    // +2% per 30 min, 12 h left → +48% → ≈ 0.78
    expect(projectRatio(now, prev, 1_800_000, 0, 12 * 3_600_000)).toBeCloseTo(0.78, 2);
    expect(projectRatio(now, null, 1, null, 1)).toBe(ratioOf(now));
  });
});

describe("guards on config and repo", () => {
  test("owner domains are forbidden for the pool", () => {
    for (const d of ["tung.codes", "a.tung.codes", "tungjp.store", "MAIL.TUNGJP.STORE", "omnipos.tech", "x.y.omnipos.tech"]) expect(isForbiddenPoolDomain(d)).toBe(true);
    for (const d of ["sunbox.example", "nottung.codes.example", "tungjpstore.com"]) expect(isForbiddenPoolDomain(d)).toBe(false);
  });

  test("no send_email binding and no owner domain anywhere in the temp worker config or site", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        if (["node_modules", "dist", ".wrangler", "test", "test-results"].includes(f)) continue;
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(jsonc?|toml|html|ts|mjs|css)$/.test(f)) files.push(p);
      }
    };
    walk(ROOT);
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      if (f.endsWith("src/config.ts")) continue; // holds the deny-list itself
      expect(text, f).not.toMatch(/tung\.codes|tungjp\.store|omnipos\.tech/i);
      if (/wrangler.*\.jsonc$/.test(f)) expect(text.replace(/\/\/.*$/gm, ""), f).not.toMatch(/send_email/);
    }
  });

  test("main CI deploy job never deploys mailvault-temp", () => {
    const ci = readFileSync(join(ROOT, "../../.github/workflows/ci.yml"), "utf8");
    const deploy = ci.slice(ci.indexOf("\n  deploy:"));
    expect(deploy).not.toMatch(/apps\/temp|mailvault-temp/);
  });

  test("error envelope is translated", async () => {
    const r = errorJson("busy", "ja", { resetAt: 1 });
    expect(r.status).toBe(503);
    const j = (await r.json()) as { error: { code: string; message: string; resetAt: number } };
    expect(j.error).toMatchObject({ code: "busy", resetAt: 1 });
    expect(j.error.message).toMatch(/混雑/);
  });
});

describe("email() cheap rejections", () => {
  test("> 2 MiB is rejected before reading the body or touching any binding", async () => {
    let reason = "";
    const msg = { rawSize: 3 * 1024 * 1024, to: "a.b.0000@sunbox.example", from: "x@y.z", setReject: (r: string) => (reason = r) } as unknown as ForwardableEmailMessage;
    expect(await handleEmail(msg, {} as Env)).toBe("too_large");
    expect(reason).toBe("Message too large");
  });
});
