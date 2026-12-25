import { readFileSync, readdirSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { listFollowUpNudges } from "../../src/db/nudges";
import { sweepExpiredAuthArtifacts } from "../../src/db/ops";
import { bumpMessagesSync } from "../../src/db/sync";
import { newId } from "../../src/lib/util";
import { processScheduledSend, sweepOverdueScheduledSends } from "../../src/mail/scheduled";
import { LARGE_JSON_BODY_BYTES, MAX_JSON_BODY_BYTES } from "../../src/routes/_helpers";
import { getTestBindings, type TestBindings } from "./_mf";

const DAY_MS = 86_400_000;
const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

function statementsFrom(sql: string): string[] {
  const statements: string[] = [];
  let pending = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    if (line.trim().startsWith("--")) continue;
    if (!pending.trim() && /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(line)) {
      inTrigger = true;
    }
    pending += `${line}\n`;
    if (inTrigger) {
      if (/^\s*END\s*;\s*$/.test(line)) {
        statements.push(pending.trim().replace(/;$/, ""));
        pending = "";
        inTrigger = false;
      }
      continue;
    }
    const pieces = pending.split(";");
    pending = pieces.pop() ?? "";
    statements.push(...pieces.map((statement) => statement.trim()).filter(Boolean));
  }
  if (pending.trim()) statements.push(pending.trim());
  return statements.filter((statement) => !/^PRAGMA/i.test(statement));
}

let bindings: TestBindings;
let env: Env;
let db: D1Database;

async function resetTables(): Promise<void> {
  for (const table of [
    "inbound_staging_objects",
    "inbound_staging",
    "billing_webhook_events",
    "step_up_grants",
    "rate_limit_buckets",
    "user_sessions",
    "auth_tokens",
    "oauth_states",
    "sync_log",
    "threads",
    "scheduled_sends",
    "deletion_jobs",
    "message_labels",
    "labels",
    "messages",
    "aliases",
    "domains",
    "fleet_nodes",
    "workspace_subscriptions",
    "mailbox_shards",
    "jmap_tokens",
    "pgp_keys",
    "workspace_members",
    "workspaces",
    "users",
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
}

async function seedMailbox(): Promise<{ domainId: string; aliasId: string; address: string }> {
  const domainId = newId();
  const aliasId = newId();
  const domain = `perf-${domainId.slice(0, 8)}.example`;
  const address = `owner-${aliasId.slice(0, 8)}@${domain}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO domains (id, cloudflare_zone_id, name, zone_status, zone_type, mail_status, sending_status)
         VALUES (?1, ?2, ?3, 'active', 'full', 'READY', 'ENABLED')`,
      )
      .bind(domainId, `zone-${domainId.slice(0, 8)}`, domain),
    db
      .prepare(
        `INSERT INTO aliases (id, domain_id, local_part, address, status)
         VALUES (?1, ?2, ?3, ?4, 'ACTIVE')`,
      )
      .bind(aliasId, domainId, `owner-${aliasId.slice(0, 8)}`, address),
  ]);
  return { domainId, aliasId, address };
}

beforeAll(async () => {
  bindings = await getTestBindings();
  env = bindings.env;
  db = bindings.db;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await bindings?.dispose();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetTables();
});

describe("migration 0037 foreign keys, orphan cleanup & indexes", () => {
  it("passes PRAGMA foreign_key_check, preserves subscription data through later migrations, drops orphans, and cascades workspace deletes", async () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => /^\d.*\.sql$/.test(f))
      .sort();
    expect(files.length).toBeGreaterThanOrEqual(37);

    // 1. Fresh DB through 0037 has clean foreign_key_check.
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    // 2. Upgrade fixture: apply 0001..0036, insert valid + orphan rows, then apply 0037.
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: ["DB"],
    });
    try {
      const upDb = (await mf.getD1Database("DB")) as unknown as D1Database;
      for (const file of files.filter((f) => f < "0037")) {
        const stmts = statementsFrom(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
        if (stmts.length > 0) await upDb.batch(stmts.map((s) => upDb.prepare(s)));
      }

      const now = new Date().toISOString();
      await upDb.batch([
        upDb
          .prepare(
            `INSERT INTO users (id, email, password_hash, password_salt, created_at, updated_at)
             VALUES ('u1', 'owner@ws.example', 'h', 's', ?1, ?1)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO workspaces (id, slug, name, owner_user_id, created_at, updated_at)
             VALUES ('ws-valid', 'ws-valid', 'Valid WS', 'u1', ?1, ?1)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO fleet_nodes (id, workspace_id, cf_account_id, created_at, updated_at)
             VALUES ('fn-ok', 'ws-valid', 'acc-1', ?1, ?1), ('fn-orphan', 'ws-missing', 'acc-2', ?1, ?1)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO workspace_subscriptions (
               workspace_id, plan, provider, status, external_customer_id, external_subscription_id,
               current_period_end, seats_limit, domains_limit, sends_per_day_limit, updated_at,
               cancel_at_period_end, grace_until, aliases_limit, ai_requests_per_day
             ) VALUES
               ('ws-valid', 'PRO', 'dodo', 'ACTIVE', 'cus_1', 'sub_1', ?1, 5, 10, 500, ?1, 1, ?1, 25, 200),
               ('ws-missing', 'PRO', 'dodo', 'ACTIVE', 'cus_2', 'sub_2', ?1, 5, 10, 500, ?1, 0, NULL, 25, 200)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO mailbox_shards (id, workspace_id, owner_email, shard_name, updated_at)
             VALUES ('sh-ok', 'ws-valid', 'owner@ws.example', 'shard-ok', ?1),
                    ('sh-orphan', 'ws-missing', 'x@ws.example', 'shard-orphan', ?1)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO jmap_tokens (id, workspace_id, owner_email, label, token_hash, token_hint, created_at)
             VALUES ('jt-ok', 'ws-valid', 'owner@ws.example', 'Mail', 'hash-ok', 'hint-ok', ?1),
                    ('jt-orphan', 'ws-missing', 'x@ws.example', 'Mail', 'hash-orphan', 'hint-orphan', ?1)`,
          )
          .bind(now),
        upDb
          .prepare(
            `INSERT INTO pgp_keys (id, workspace_id, owner_email, fingerprint, armored_public_key, created_at, updated_at)
             VALUES ('pk-ok', 'ws-valid', 'owner@ws.example', 'FP1', 'PUB1', ?1, ?1),
                    ('pk-orphan', 'ws-missing', 'x@ws.example', 'FP2', 'PUB2', ?1, ?1)`,
          )
          .bind(now),
      ]);

      for (const file of files.filter((f) => f >= "0037")) {
        const stmts = statementsFrom(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
        if (stmts.length > 0) await upDb.batch(stmts.map((s) => upDb.prepare(s)));
      }

      expect((await upDb.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

      // Migration 0037 preserves the original 15-column row; 0039 adds three columns.
      const subCols =
        (
          await upDb
            .prepare("PRAGMA table_info(workspace_subscriptions)")
            .all<{ name: string }>()
        ).results ?? [];
      expect(subCols).toHaveLength(18);
      expect(subCols.map((column) => column.name)).toEqual(
        expect.arrayContaining(["plan_version", "last_invoice_id", "provider_event_at"]),
      );
      const sub = await upDb
        .prepare("SELECT * FROM workspace_subscriptions")
        .all<Record<string, unknown>>();
      expect(sub.results).toHaveLength(1);
      expect(sub.results?.[0]).toMatchObject({
        workspace_id: "ws-valid",
        plan: "PRO",
        provider: "dodo",
        external_subscription_id: "sub_1",
        cancel_at_period_end: 1,
        grace_until: now,
        aliases_limit: 25,
        ai_requests_per_day: 200,
      });

      // Expected indexes exist and idx_billing_invoices_code is absent.
      const idxRows =
        (
          await upDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all<{ name: string }>()
        ).results ?? [];
      const idxNames = new Set(idxRows.map((r) => r.name));
      for (const expected of [
        "idx_fleet_nodes_status",
        "idx_workspace_subscriptions_ext_sub",
        "idx_mailbox_shards_ws",
        "idx_jmap_tokens_ws",
        "idx_pgp_keys_owner",
        "idx_pgp_keys_ws_fp",
        "idx_pgp_keys_primary",
        "idx_messages_thread_dir_rec",
      ]) {
        expect(idxNames.has(expected), `missing index ${expected}`).toBe(true);
      }
      expect(idxNames.has("idx_billing_invoices_code")).toBe(false);

      // Deleting the workspace cascades to all 5 rebuilt tables.
      await upDb.prepare("DELETE FROM workspaces WHERE id = 'ws-valid'").run();
      for (const table of [
        "fleet_nodes",
        "workspace_subscriptions",
        "mailbox_shards",
        "jmap_tokens",
        "pgp_keys",
      ]) {
        const count = await upDb.prepare(`SELECT COUNT(*) AS c FROM ${table}`).first<{ c: number }>();
        expect(Number(count?.c ?? -1), `${table} should be empty after cascade`).toBe(0);
      }
    } finally {
      await mf.dispose();
    }
  });
});

describe("bumpMessagesSync batching & accuracy", () => {
  it("syncs 200 messages across 200 distinct threads in <= 15 db.batch calls with <= 50 statements per batch", async () => {
    const { domainId, aliasId } = await seedMailbox();
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const ids: string[] = [];
    const insertStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 200; i += 1) {
      const id = `msg-single-${String(i).padStart(3, "0")}`;
      ids.push(id);
      const ts = new Date(baseMs + i * 1000).toISOString();
      insertStmts.push(
        db
          .prepare(
            `INSERT INTO messages (
               id, domain_id, alias_id, dedupe_key, direction, thread_root_id,
               header_from, subject, preview, received_at, raw_r2_key, is_read, ingest_status, created_at
             ) VALUES (?1, ?2, ?3, ?4, 'IN', ?1, ?5, ?6, ?7, ?8, ?9, ?10, 'COMMITTED', ?8)`,
          )
          .bind(
            id,
            domainId,
            aliasId,
            `dk-${id}`,
            `sender${i}@example.com`,
            `Subject ${i}`,
            `Preview ${i}`,
            ts,
            `raw/${id}.eml`,
            i % 2,
          ),
      );
    }
    for (let i = 0; i < insertStmts.length; i += 50) {
      await db.batch(insertStmts.slice(i, i + 50));
    }

    // Miniflare exposes D1Database as an RPC Proxy whose own properties cannot be intercepted
    // directly with `vi.spyOn(db, "batch")`; wrap it via a thin Proxy and spy on the delegate.
    let directExecs = 0;
    const delegate = {
      batch: <T = unknown>(stmts: D1PreparedStatement[]) => db.batch<T>(stmts),
    };
    const batchSpy = vi.spyOn(delegate, "batch");
    const spiedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "batch") return delegate.batch;
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get(sTarget, sProp) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => wrapStmt(sTarget.bind(...args));
                  }
                  if (sProp === "run" || sProp === "all" || sProp === "first" || sProp === "raw") {
                    return (...args: unknown[]) => {
                      directExecs += 1;
                      return (Reflect.get(sTarget, sProp) as (...a: unknown[]) => unknown).apply(
                        sTarget,
                        args,
                      );
                    };
                  }
                  const sv = Reflect.get(sTarget, sProp);
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            return wrapStmt(stmt);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    await bumpMessagesSync(spiedDb, ids, "upsert");

    expect(directExecs).toBe(0);
    expect(batchSpy.mock.calls.length).toBeGreaterThan(0);
    expect(batchSpy.mock.calls.length).toBeLessThanOrEqual(15);
    for (const [stmts] of batchSpy.mock.calls) {
      expect(stmts.length).toBeLessThanOrEqual(50);
    }

    const msgLogs = await db
      .prepare(`SELECT COUNT(*) AS c FROM sync_log WHERE entity_type = 'message' AND change_type = 'upsert'`)
      .first<{ c: number }>();
    const threadLogs = await db
      .prepare(`SELECT COUNT(*) AS c FROM sync_log WHERE entity_type = 'thread' AND change_type = 'upsert'`)
      .first<{ c: number }>();
    const threadCount = await db.prepare(`SELECT COUNT(*) AS c FROM threads`).first<{ c: number }>();
    expect(Number(msgLogs?.c)).toBe(200);
    expect(Number(threadLogs?.c)).toBe(200);
    expect(Number(threadCount?.c)).toBe(200);

    // Every message's mod_seq matches its sync_log seq.
    const mismatch = await db
      .prepare(
        `SELECT COUNT(*) AS c FROM messages m
           JOIN sync_log s ON s.entity_type = 'message' AND s.entity_id = m.id
          WHERE m.mod_seq <> s.seq`,
      )
      .first<{ c: number }>();
    expect(Number(mismatch?.c)).toBe(0);
  });

  it("aggregates multi-message threads accurately and deletes emptied threads on delete bump", async () => {
    const { domainId, aliasId } = await seedMailbox();
    const t1 = "2026-12-01T10:00:00.000Z";
    const t2 = "2026-12-01T10:05:00.000Z";
    await db.batch([
      db
        .prepare(
          `INSERT INTO messages (
             id, domain_id, alias_id, dedupe_key, direction, thread_root_id,
             header_from, subject, preview, received_at, raw_r2_key, is_read, starred, ai_category, ingest_status, created_at
           ) VALUES ('r1', ?1, ?2, 'dk-r1', 'IN', NULL, 'alice@example.com', 'Launch Plan', 'First', ?3, 'raw/r1', 1, 0, 'work', 'COMMITTED', ?3)`,
        )
        .bind(domainId, aliasId, t1),
      db
        .prepare(
          `INSERT INTO messages (
             id, domain_id, alias_id, dedupe_key, direction, thread_root_id,
             header_from, subject, preview, received_at, raw_r2_key, is_read, starred, has_attachments, ingest_status, created_at
           ) VALUES ('r2', ?1, ?2, 'dk-r2', 'IN', 'r1', 'bob@example.com', 'Re: Launch Plan', 'Latest', ?3, 'raw/r2', 0, 1, 1, 'COMMITTED', ?3)`,
        )
        .bind(domainId, aliasId, t2),
    ]);

    await bumpMessagesSync(db, ["r1", "r2"], "upsert");
    const thread = await db
      .prepare(`SELECT * FROM threads WHERE id = 'r1'`)
      .first<Record<string, unknown>>();
    expect(thread).toMatchObject({
      id: "r1",
      subject: "Launch Plan",
      snippet: "Latest",
      message_count: 2,
      unread_count: 1,
      has_attachments: 1,
      starred: 1,
      ai_category: "work",
      last_message_at: t2,
    });
    expect(JSON.parse(String(thread?.participants_json))).toEqual(["alice@example.com", "bob@example.com"]);
    expect(Number(thread?.mod_seq)).toBeGreaterThan(0);

    // Marking both deletion_pending and bumping as delete removes the denormalized thread.
    await db.prepare(`UPDATE messages SET deletion_pending = 1 WHERE id IN ('r1', 'r2')`).run();
    await bumpMessagesSync(db, ["r1", "r2"], "delete");
    expect(await db.prepare(`SELECT id FROM threads WHERE id = 'r1'`).first()).toBeNull();
    const delThreadLog = await db
      .prepare(`SELECT change_type FROM sync_log WHERE entity_type = 'thread' AND entity_id = 'r1' ORDER BY seq DESC LIMIT 1`)
      .first<{ change_type: string }>();
    expect(delThreadLog?.change_type).toBe("delete");
  });
});

describe("listFollowUpNudges batched reply filtering", () => {
  it("filters out replied inbound/outbound threads, ignores trashed/pending/spam replies, and uses idx_messages_thread_dir_rec", async () => {
    const { domainId, aliasId } = await seedMailbox();
    const now = Date.now();
    const iso = (offsetHours: number) => new Date(now + offsetHours * 3_600_000).toISOString();

    const insertMsg = (p: {
      id: string;
      root: string | null;
      dir: "IN" | "OUT";
      at: string;
      needsReply?: number;
      urgency?: number | null;
      trashed?: string | null;
      pending?: number;
      spam?: number;
    }) =>
      db
        .prepare(
          `INSERT INTO messages (
             id, domain_id, alias_id, dedupe_key, direction, thread_root_id,
             header_from, subject, preview, received_at, raw_r2_key,
             ai_needs_reply, ai_urgency, trashed_at, deletion_pending, is_spam, ingest_status, created_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'a@example.com', ?1, 'body', ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'COMMITTED', ?7)`,
        )
        .bind(
          p.id,
          domainId,
          aliasId,
          `dk-${p.id}`,
          p.dir,
          p.root,
          p.at,
          `raw/${p.id}`,
          p.needsReply ?? null,
          p.urgency ?? null,
          p.trashed ?? null,
          p.pending ?? 0,
          p.spam ?? 0,
        );

    await db.batch([
      // 1. Inbound unreplied (NULL thread_root_id) -> keep
      insertMsg({ id: "in-open", root: null, dir: "IN", at: iso(-5), needsReply: 1, urgency: 0.9 }),
      // 2. Inbound replied by newer OUT -> exclude
      insertMsg({ id: "in-replied", root: "in-replied", dir: "IN", at: iso(-6), needsReply: 1, urgency: 0.95 }),
      insertMsg({ id: "out-reply", root: "in-replied", dir: "OUT", at: iso(-2) }),
      // 3. Inbound with only a trashed/pending OUT reply -> keep
      insertMsg({ id: "in-trashed-reply", root: "in-trashed-reply", dir: "IN", at: iso(-7), needsReply: 1, urgency: 0.8 }),
      insertMsg({ id: "out-trashed", root: "in-trashed-reply", dir: "OUT", at: iso(-1), trashed: iso(-1) }),
      insertMsg({ id: "out-pending", root: "in-trashed-reply", dir: "OUT", at: iso(-1), pending: 1 }),
      // 4. Inbound with only an older OUT message -> keep
      insertMsg({ id: "in-after-out", root: "th-4", dir: "IN", at: iso(-4), needsReply: 1, urgency: 0.7 }),
      insertMsg({ id: "out-older", root: "th-4", dir: "OUT", at: iso(-10) }),
      // 5. Outbound awaiting reply (>3d) -> keep
      insertMsg({ id: "out-open", root: null, dir: "OUT", at: iso(-24 * 5) }),
      // 6. Outbound replied by newer non-spam IN -> exclude
      insertMsg({ id: "out-replied", root: "out-replied", dir: "OUT", at: iso(-24 * 4) }),
      insertMsg({ id: "in-reply", root: "out-replied", dir: "IN", at: iso(-24 * 2) }),
      // 7. Outbound replied only by newer SPAM IN -> keep
      insertMsg({ id: "out-spam-reply", root: "out-spam-reply", dir: "OUT", at: iso(-24 * 6) }),
      insertMsg({ id: "in-spam", root: "out-spam-reply", dir: "IN", at: iso(-24 * 1), spam: 1 }),
    ]);

    const nudges = await listFollowUpNudges(db, { minInboundHours: 1, minOutboundDays: 3, limit: 15 });
    expect(nudges.map((n) => [n.message.id, n.reason])).toEqual([
      ["in-open", "needs_reply"],
      ["in-trashed-reply", "needs_reply"],
      ["in-after-out", "needs_reply"],
      ["out-open", "awaiting_reply"],
      ["out-spam-reply", "awaiting_reply"],
    ]);

    // Over-fetching (limit * 3) ensures a small limit still returns unreplied items when
    // the highest-urgency candidate (`in-replied`, 0.95) has already been answered.
    const limited = await listFollowUpNudges(db, { minInboundHours: 1, minOutboundDays: 3, limit: 2 });
    expect(limited.map((n) => n.message.id)).toEqual(["in-open", "in-trashed-reply"]);

    // Verify reply lookup uses the partial index rather than scanning messages.
    const planRows =
      (
        await db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT thread_root_id, id, direction, received_at, is_spam
               FROM messages
              WHERE (thread_root_id IN (?1, ?2) OR (thread_root_id IS NULL AND id IN (?1, ?2)))
                AND trashed_at IS NULL
                AND deletion_pending = 0`,
          )
          .bind("in-open", "in-replied")
          .all<{ detail: string }>()
      ).results ?? [];
    const plan = planRows.map((r) => r.detail).join("\n");
    expect(plan).toContain("idx_messages_thread_dir_rec");
    expect(plan).toContain("sqlite_autoindex_messages_1");
    expect(plan).not.toContain("messages_trash_idx");
    expect(plan).not.toMatch(/SCAN messages\b/);
  });
});

describe("sweepExpiredAuthArtifacts 8-table pruning", () => {
  it("prunes expired/aged rows across all 8 tables while retaining active rows and the latest 1000 sync_log entries", async () => {
    const nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
    const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, email, password_hash, password_salt, created_at, updated_at)
           VALUES ('u1', 'prune@example.com', 'h', 's', ?1, ?1)`,
        )
        .bind(iso(-100 * DAY_MS)),
      db
        .prepare(
          `INSERT INTO workspaces (id, slug, name, owner_user_id, created_at, updated_at)
           VALUES ('w1', 'prune', 'Prune', 'u1', ?1, ?1)`,
        )
        .bind(iso(-100 * DAY_MS)),
      // user_sessions: 1 expired, 1 revoked >7d, 1 active, 1 revoked 1d ago
      db
        .prepare(
          `INSERT INTO user_sessions (id, token_hash, user_id, workspace_id, expires_at, revoked_at, created_at, last_seen_at)
           VALUES
             ('s-exp', 'th-1', 'u1', 'w1', ?1, NULL, ?2, ?2),
             ('s-rev-old', 'th-2', 'u1', 'w1', ?3, ?4, ?2, ?2),
             ('s-active', 'th-3', 'u1', 'w1', ?3, NULL, ?2, ?2),
             ('s-rev-new', 'th-4', 'u1', 'w1', ?3, ?5, ?2, ?2)`,
        )
        .bind(iso(-60_000), iso(-20 * DAY_MS), iso(10 * DAY_MS), iso(-8 * DAY_MS), iso(-1 * DAY_MS)),
      // auth_tokens: 1 expired, 1 used >7d, 1 valid, 1 used 1d ago
      db
        .prepare(
          `INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at)
           VALUES
             ('t-exp', 'u1', 'verify_email', 'at-1', ?1, NULL, ?2),
             ('t-used-old', 'u1', 'verify_email', 'at-2', ?3, ?4, ?2),
             ('t-valid', 'u1', 'verify_email', 'at-3', ?3, NULL, ?2),
             ('t-used-new', 'u1', 'verify_email', 'at-4', ?3, ?5, ?2)`,
        )
        .bind(iso(-60_000), iso(-20 * DAY_MS), iso(10 * DAY_MS), iso(-8 * DAY_MS), iso(-1 * DAY_MS)),
      // oauth_states: 1 expired, 1 active
      db
        .prepare(
          `INSERT INTO oauth_states (state_hash, redirect_origin, code_verifier, expires_at, created_at)
           VALUES ('os-exp', 'https://example.com', 'v', ?1, ?2),
                  ('os-ok', 'https://example.com', 'v', ?3, ?2)`,
        )
        .bind(iso(-60_000), iso(-1 * DAY_MS), iso(60_000)),
      // rate_limit_buckets: 1 expired, 1 active
      db
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start, count, expires_at)
           VALUES ('rl:exp', 1, 1, 1), ('rl:ok', ?1, 1, ?2)`,
        )
        .bind(Math.floor(nowMs / 1000), Math.floor(nowMs / 1000) + 3600),
      // step_up_grants: 1 expired, 1 active
      db
        .prepare(
          `INSERT INTO step_up_grants (token_hash, created_at, expires_at)
           VALUES ('su-exp', ?2, ?1), ('su-ok', ?2, ?3)`,
        )
        .bind(iso(-60_000), iso(-1 * DAY_MS), iso(60_000)),
      // sync_log: max seq = 1500, cutoff = 500
      //   seq 10 (old >30d, <500) -> delete
      //   seq 20 (recent 5d, <500) -> keep
      //   seq 600 (old >30d, >=500) -> keep
      //   seq 1500 (recent, max) -> keep
      db
        .prepare(
          `INSERT INTO sync_log (seq, entity_type, entity_id, change_type, changed_at)
           VALUES
             (10, 'message', 'm1', 'upsert', ?1),
             (20, 'message', 'm2', 'upsert', ?2),
             (600, 'message', 'm3', 'upsert', ?1),
             (1500, 'message', 'm4', 'upsert', ?2)`,
        )
        .bind(iso(-45 * DAY_MS), iso(-5 * DAY_MS)),
      // billing_webhook_events: 1 old (>90d), 1 recent (10d)
      db
        .prepare(
          `INSERT INTO billing_webhook_events (provider, event_id, event_type, received_at)
           VALUES ('dodo', 'ev-old', 'payment.succeeded', ?1),
                  ('dodo', 'ev-new', 'payment.succeeded', ?2)`,
        )
        .bind(iso(-95 * DAY_MS), iso(-10 * DAY_MS)),
      // inbound_staging:
      //   st-comm-old (COMMITTED, 8d) -> delete
      //   st-tomb-done (TOMBSTONED, settled+confirmed, 8d) -> delete
      //   st-comm-new (COMMITTED, 2d) -> keep
      //   st-tomb-open (TOMBSTONED, cleanup_confirmed=0, 8d) -> keep
      //   st-writing (WRITING, 8d) -> keep
      db
        .prepare(
          `INSERT INTO inbound_staging (
             message_id, dedupe_key, alias_id, state, lease_token, lease_expires_at,
             writes_settled, cleanup_confirmed, created_at, updated_at
           ) VALUES
             ('st-comm-old', 'd1', 'a1', 'COMMITTED', 'l1', ?1, 1, 0, ?1, ?1),
             ('st-tomb-done', 'd2', 'a1', 'TOMBSTONED', 'l2', ?1, 1, 1, ?1, ?1),
             ('st-comm-new', 'd3', 'a1', 'COMMITTED', 'l3', ?2, 1, 0, ?2, ?2),
             ('st-tomb-open', 'd4', 'a1', 'TOMBSTONED', 'l4', ?1, 1, 0, ?1, ?1),
             ('st-writing', 'd5', 'a1', 'WRITING', 'l5', ?1, 0, 0, ?1, ?1)`,
        )
        .bind(iso(-8 * DAY_MS), iso(-2 * DAY_MS)),
    ]);

    const cleaned = await sweepExpiredAuthArtifacts(db, nowMs);
    expect(cleaned).toEqual({
      sessions: 2,
      authTokens: 2,
      oauthStates: 1,
      rateLimits: 1,
      stepUpGrants: 1,
      syncLog: 1,
      billingWebhookEvents: 1,
      inboundStaging: 2,
    });

    const remainingSessions = (
      await db.prepare(`SELECT id FROM user_sessions ORDER BY id`).all<{ id: string }>()
    ).results?.map((r) => r.id);
    expect(remainingSessions).toEqual(["s-active", "s-rev-new"]);

    const remainingSync = (
      await db.prepare(`SELECT seq FROM sync_log ORDER BY seq`).all<{ seq: number }>()
    ).results?.map((r) => Number(r.seq));
    expect(remainingSync).toEqual([20, 600, 1500]);

    const remainingStaging = (
      await db.prepare(`SELECT message_id FROM inbound_staging ORDER BY message_id`).all<{ message_id: string }>()
    ).results?.map((r) => r.message_id);
    expect(remainingStaging).toEqual(["st-comm-new", "st-tomb-open", "st-writing"]);
  });

  it("ignores missing optional tables cleanly via .catch(() => 0)", async () => {
    const partialDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("billing_webhook_events") || sql.includes("inbound_staging")) {
              return {
                bind: () => ({
                  run: () => Promise.reject(new Error("no such table")),
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const cleaned = await sweepExpiredAuthArtifacts(partialDb);
    expect(cleaned).toEqual({
      sessions: 0,
      authTokens: 0,
      oauthStates: 0,
      rateLimits: 0,
      stepUpGrants: 0,
      syncLog: 0,
      billingWebhookEvents: 0,
      inboundStaging: 0,
    });
  });
});

describe("sweepOverdueScheduledSends & request body defaults", () => {
  it("never claims a future scheduled_sends row, even if send_at moves into the future between SELECT and UPDATE", async () => {
    const { address } = await seedMailbox();
    const sent: unknown[] = [];
    const baseEnv = {
      ...env,
      EMAIL: {
        send: async (msg: unknown) => {
          sent.push(msg);
          return { messageId: `<m-${sent.length}@perf.example>` };
        },
      },
    } as unknown as Env;

    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const overdueIso = new Date(Date.now() - 120_000).toISOString();
    const payload = JSON.stringify({
      fromAddress: address,
      to: ["dest@example.net"],
      subject: "Future",
      text: "Do not send early",
      idempotencyKey: "sched-race",
      scheduledKind: "compose",
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO scheduled_sends (id, kind, payload_json, send_at, state, created_at, updated_at)
           VALUES ('sched-future', 'compose', ?1, ?2, 'WAITING', ?3, ?3)`,
        )
        .bind(payload, futureIso, nowIso),
      db
        .prepare(
          `INSERT INTO scheduled_sends (id, kind, payload_json, send_at, state, created_at, updated_at)
           VALUES ('sched-race', 'compose', ?1, ?2, 'WAITING', ?2, ?2)`,
        )
        .bind(payload, overdueIso),
    ]);

    expect(await processScheduledSend(baseEnv, "sched-future", { requireDue: true })).toBe("skipped");

    // Simulate a concurrent reschedule of `sched-race` into the future right before the claim UPDATE.
    let pushed = false;
    const raceDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!pushed && sql.includes("UPDATE scheduled_sends") && sql.includes("SET error = ?2")) {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp) {
                          if (bProp === "first") {
                            return async () => {
                              pushed = true;
                              await db
                                .prepare(`UPDATE scheduled_sends SET send_at = ?1 WHERE id = 'sched-race'`)
                                .bind(futureIso)
                                .run();
                              return bTarget.first();
                            };
                          }
                          const bv = Reflect.get(bTarget, bProp);
                          return typeof bv === "function" ? bv.bind(bTarget) : bv;
                        },
                      });
                    };
                  }
                  const sv = Reflect.get(sTarget, sProp);
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const processed = await sweepOverdueScheduledSends({ ...baseEnv, DB: raceDb });
    expect(pushed).toBe(true);
    expect(processed).toBe(0);
    expect(sent).toHaveLength(0);

    const rows =
      (
        await db
          .prepare(`SELECT id, state, error FROM scheduled_sends ORDER BY id`)
          .all<{ id: string; state: string; error: string | null }>()
      ).results ?? [];
    expect(rows).toEqual([
      { id: "sched-future", state: "WAITING", error: null },
      { id: "sched-race", state: "WAITING", error: null },
    ]);
  });

  it("exports the lowered 2 MiB default JSON cap and 25 MiB large cap", () => {
    expect(MAX_JSON_BODY_BYTES).toBe(2 * 1024 * 1024);
    expect(LARGE_JSON_BODY_BYTES).toBe(25 * 1024 * 1024);
  });
});
