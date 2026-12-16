import { Hono } from "hono";
import { z } from "zod";
import { paginated } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { getDeltaSync, listDenormalizedThreads } from "../db/sync";
import { parseQuery } from "./_helpers";

const DeltaQuerySchema = z.object({
  sinceSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const ThreadsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * Phase 3: Monotonic `mod_seq` Delta Sync + Denormalized Thread Index endpoints.
 * Lets desktop/mobile/PWA clients stay synchronized in < 15ms without refetching whole lists.
 */
export const syncRoute = new Hono<AppEnv>()
  .get("/api/sync/delta", async (c) => {
    const { sinceSeq, limit } = parseQuery(c, DeltaQuerySchema);
    const delta = await getDeltaSync(c.env.DB, sinceSeq, limit);
    return c.json(delta);
  })

  .get("/api/threads", async (c) => {
    const { limit, offset } = parseQuery(c, ThreadsQuerySchema);
    const { items, total } = await listDenormalizedThreads(c.env.DB, { limit, offset });
    return c.json(paginated(items, { limit, offset, total }));
  });
