import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import {
  FTS_BACKFILL_META_KEY,
  SCHEMA_VERSION,
  backfillSearchIndex,
  ensureSchema,
  resetSchemaCache,
} from "../../../sovereign-worker/src/schema";
import type { D1Database as SovereignD1Database } from "../../../sovereign-worker/src/types";
import { BYOC_SOVEREIGN_WORKER_MJS } from "../../src/saas/generated-sovereign-worker";

/*
 * Body search in the sovereign node reads the FTS5 index. The v4 upgrade used to backfill
 * that index only when the stored schema was below v4 — after stamping v4 — so a mailbox
 * already stamped v4 with mail the index never saw (an interrupted backfill, or mail written
 * by an older bundle during a rollout) could never find that mail by its body. These specs
 * pin the fix: the backfill is its own idempotent, bounded, resumable step.
 */

const ACCESS_KEY = "sk_sovereign_fts_test_key_0123456789";

let n = 0;
async function loadBundle(): Promise<{ fetch(r: Request, env: Record<string, unknown>): Promise<Response> }> {
  n += 1;
  const src = `/* fts-bundle-${n} */\n${BYOC_SOVEREIGN_WORKER_MJS}`;
  const mod = (await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(src).toString("base64")}`)) as {
    default: { fetch(r: Request, env: Record<string, unknown>): Promise<Response> };
  };
  return mod.default;
}

async function insertUnindexed(db: D1Database, count: number, start = 0, body = (i: number) => `plain body ${i}`) {
  for (let i = start; i < start + count; i += 1) {
    await db
      .prepare(
        `INSERT INTO byoc_messages (id, direction, thread_key, sender, recipient, subject, preview, text_body,
           raw_key, is_read, starred, archived, trashed, is_spam, received_at)
         VALUES (?1, 'IN', ?1, 'a@b.example', 'me@c.example', ?2, ?2, ?3, '', 0, 0, 0, 0, 0, ?4)`,
      )
      .bind(`m${i}`, `Subject ${i}`, body(i), new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString())
      .run();
  }
}

async function ftsCount(db: D1Database): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS c FROM byoc_messages_fts").first<{ c: number }>();
  return Number(r?.c ?? 0);
}

async function marker(db: D1Database): Promise<string | null> {
  const r = await db
    .prepare("SELECT value FROM byoc_meta WHERE key = ?1")
    .bind(FTS_BACKFILL_META_KEY)
    .first<{ value: string }>();
  return r?.value ?? null;
}

describe("sovereign v4 search index backfill", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeEach(async () => {
    resetSchemaCache();
    mf = new Miniflare({
      script: `export default { fetch() { return new Response("ok"); } }`,
      modules: true,
      compatibilityDate: "2024-12-30",
      d1Databases: { DB: `fts-backfill-${Date.now()}-${Math.random()}` },
    });
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    // A mailbox already at v4 whose index is empty: the shape the old code never repaired.
    await ensureSchema(db as unknown as SovereignD1Database);
    await db.prepare("DELETE FROM byoc_meta WHERE key = ?1").bind(FTS_BACKFILL_META_KEY).run();
    resetSchemaCache();
  });

  afterEach(async () => {
    resetSchemaCache();
    await mf.dispose();
  });

  it("indexes pre-v4 mail on a database already stamped v4, so body search finds it", async () => {
    await insertUnindexed(db, 3, 0, (i) => (i === 1 ? "the quarterly zephyrine figures" : `plain body ${i}`));
    const ver = await db.prepare("SELECT value FROM byoc_meta WHERE key = 'schema_version'").first<{ value: string }>();
    expect(Number(ver?.value)).toBe(SCHEMA_VERSION);
    expect(await ftsCount(db)).toBe(0);

    const worker = await loadBundle();
    const res = await worker.fetch(
      new Request("https://node.example/api/messages?q=zephyrine", { headers: { Authorization: `Bearer ${ACCESS_KEY}` } }),
      { DB: db, OWNER_ACCESS_KEY: ACCESS_KEY },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ id: string }> };
    expect(body.items.map((i) => i.id)).toEqual(["m1"]);
    expect(await ftsCount(db)).toBe(3);
    expect(await marker(db)).toBe("done");
  });

  it("is idempotent: rerunning (or a second isolate) never duplicates index rows", async () => {
    await insertUnindexed(db, 4);
    // One row already indexed by the live ingest path.
    await db
      .prepare("INSERT INTO byoc_messages_fts (message_id, subject, preview, sender, recipient, text_body) VALUES ('m0','Subject 0','Subject 0','a@b.example','me@c.example','plain body 0')")
      .run();
    const first = await backfillSearchIndex(db as unknown as SovereignD1Database);
    expect(first).toEqual({ indexed: 3, complete: true });
    await db.prepare("DELETE FROM byoc_meta WHERE key = ?1").bind(FTS_BACKFILL_META_KEY).run();
    const second = await backfillSearchIndex(db as unknown as SovereignD1Database);
    expect(second).toEqual({ indexed: 0, complete: true });
    expect(await ftsCount(db)).toBe(4);
    const dup = await db
      .prepare("SELECT message_id, COUNT(*) AS c FROM byoc_messages_fts GROUP BY message_id HAVING c > 1")
      .all();
    expect(dup.results ?? []).toHaveLength(0);
  });

  it("is bounded per call and resumes until complete, recording completion only at the end", async () => {
    await insertUnindexed(db, 7);
    const a = await backfillSearchIndex(db as unknown as SovereignD1Database, { chunk: 2, maxChunks: 2 });
    expect(a).toEqual({ indexed: 4, complete: false });
    expect(await marker(db)).toBeNull();
    const b = await backfillSearchIndex(db as unknown as SovereignD1Database, { chunk: 2, maxChunks: 2 });
    expect(b).toEqual({ indexed: 3, complete: true });
    expect(await marker(db)).toBe("done");
    expect(await ftsCount(db)).toBe(7);
    // Once complete, a later call is one meta read and touches nothing.
    await insertUnindexed(db, 1, 50);
    const c = await backfillSearchIndex(db as unknown as SovereignD1Database, { chunk: 2, maxChunks: 2 });
    expect(c).toEqual({ indexed: 0, complete: true });
  });

  it("never throws when the index is unusable; the mailbox keeps serving", async () => {
    await insertUnindexed(db, 2);
    await db.prepare("DROP TABLE byoc_messages_fts").run();
    const r = await backfillSearchIndex(db as unknown as SovereignD1Database);
    expect(r.complete).toBe(false);
    expect(await marker(db)).toBeNull();
  });
});
