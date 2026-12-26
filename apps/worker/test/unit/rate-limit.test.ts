import { describe, expect, it } from "vitest";
import { checkRateLimit } from "../../src/lib/rate-limit";

function dbThatRejects(message: string): D1Database {
  return {
    prepare: () => ({
      bind: () => ({
        first: async () => {
          throw new Error(message);
        },
      }),
    }),
  } as unknown as D1Database;
}

describe("checkRateLimit D1 failure policy", () => {
  const input = { key: "test", limit: 5, windowSeconds: 60, nowMs: 1_700_000_000_000 };

  it("fails closed when the rate-limit table is missing", async () => {
    const result = await checkRateLimit(dbThatRejects("no such table: rate_limit_buckets"), {
      ...input,
      failClosed: true,
    });

    expect(result).toMatchObject({
      allowed: false,
      count: 0,
      limit: 5,
      remaining: 0,
      retryAfterSeconds: 15,
      degraded: true,
    });
  });

  it("keeps the configured fail-open behavior when the rate-limit table is missing", async () => {
    const result = await checkRateLimit(dbThatRejects("no such table: rate_limit_buckets"), input);

    expect(result.allowed).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.remaining).toBe(5);
  });

  it("fails closed for transient D1 errors when requested", async () => {
    const result = await checkRateLimit(dbThatRejects("database connection unavailable"), {
      ...input,
      failClosed: true,
    });

    expect(result.allowed).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.remaining).toBe(0);
  });

  it("fails closed when the D1 binding is unavailable", async () => {
    const result = await checkRateLimit(undefined, { ...input, failClosed: true });

    expect(result.allowed).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.remaining).toBe(0);
  });
});
