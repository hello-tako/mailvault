import { defineConfig } from "vitest/config";

/**
 * Unit specs run pure modules in Node. Integration specs boot the real worker in workerd
 * through programmatic Miniflare (test/integration/_mf.ts): Durable Objects (SQLite,
 * alarms, hibernatable WebSockets), D1 and the email() handler.
 */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 60000,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
