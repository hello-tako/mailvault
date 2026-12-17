import type { MailboxShardInfo } from "@mailvault/shared";
import type { Env } from "../env";
import { newId, nowIso } from "../lib/util";
import { visibleMessageSql } from "../db/visibility";

interface ShardMessagePayload {
  id: string;
  subject: string | null;
  sender: string | null;
  preview: string | null;
  receivedAt: string;
  rawSize: number;
  modSeq: number;
}

/**
 * Phase 5: Per-Mailbox SQLite-backed Durable Object (`MailboxShard`, up to 10 GB SQLite per mailbox).
 * Isolates heavy enterprise mailboxes from D1 single-thread contention while preserving full SQL querying.
 */
export class MailboxShard implements DurableObject {
  private initialized = false;

  constructor(
    private readonly state: DurableObjectState,
    private readonly _env: Env,
  ) {}

  private ensureSchema(): void {
    if (this.initialized) return;
    const sql = (this.state.storage as unknown as { sql?: SqlStorage }).sql;
    if (sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS shard_messages (
          id TEXT PRIMARY KEY,
          subject TEXT,
          sender TEXT,
          preview TEXT,
          received_at TEXT NOT NULL,
          raw_size INTEGER NOT NULL DEFAULT 0,
          mod_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_shard_received ON shard_messages(received_at DESC);
      `);
    }
    this.initialized = true;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const sql = (this.state.storage as unknown as { sql?: SqlStorage }).sql;
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/upsert") {
      const body = (await request.json()) as { items?: ShardMessagePayload[] };
      const items = body.items ?? [];
      if (sql) {
        for (const m of items) {
          sql.exec(
            `INSERT INTO shard_messages (id, subject, sender, preview, received_at, raw_size, mod_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               subject = excluded.subject,
               sender = excluded.sender,
               preview = excluded.preview,
               received_at = excluded.received_at,
               raw_size = excluded.raw_size,
               mod_seq = excluded.mod_seq`,
            m.id,
            m.subject,
            m.sender,
            m.preview,
            m.receivedAt,
            m.rawSize,
            m.modSeq,
          );
        }
      }
      return Response.json({ upserted: items.length });
    }

    if (request.method === "GET" && url.pathname === "/stats") {
      if (!sql) return Response.json({ messageCount: 0, bytesEstimated: 0, maxSeq: 0 });
      const row = sql
        .exec(
          `SELECT COUNT(*) AS c, COALESCE(SUM(raw_size), 0) AS bytes, COALESCE(MAX(mod_seq), 0) AS seq
             FROM shard_messages`,
        )
        .one() as { c?: number; bytes?: number; seq?: number };
      return Response.json({
        messageCount: Number(row?.c ?? 0),
        bytesEstimated: Number(row?.bytes ?? 0),
        maxSeq: Number(row?.seq ?? 0),
      });
    }

    return new Response("Not found", { status: 404 });
  }
}

interface ShardRow {
  id: string;
  workspace_id: string;
  owner_email: string;
  shard_name: string;
  engine: "D1" | "DO_SQLITE";
  status: "ACTIVE" | "MIGRATING" | "READY";
  message_count: number;
  bytes_estimated: number;
  last_synced_seq: number;
  updated_at: string;
}

function toShardInfo(r: ShardRow): MailboxShardInfo {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    ownerEmail: r.owner_email,
    shardName: r.shard_name,
    engine: r.engine,
    status: r.status,
    messageCount: Number(r.message_count),
    bytesEstimated: Number(r.bytes_estimated),
    lastSyncedSeq: Number(r.last_synced_seq),
    updatedAt: r.updated_at,
  };
}

export function shardNameFor(workspaceId: string, ownerEmail: string): string {
  const safe = ownerEmail.toLowerCase().replace(/[^a-z0-9@._-]/g, "");
  return `shard:${workspaceId}:${safe}`;
}

export async function getWorkspaceShardStatus(
  env: Env,
  workspaceId: string,
  ownerEmail: string,
): Promise<{
  bindingAvailable: boolean;
  shard: MailboxShardInfo | null;
  d1Stats: { messageCount: number; bytesEstimated: number };
}> {
  const [shardRow, d1Row] = await Promise.all([
    env.DB.prepare(`SELECT * FROM mailbox_shards WHERE shard_name = ?1`)
      .bind(shardNameFor(workspaceId, ownerEmail))
      .first<ShardRow>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(raw_size), 0) AS bytes
         FROM messages m WHERE ${visibleMessageSql()}`,
    ).first<{ c: number; bytes: number }>(),
  ]);

  return {
    bindingAvailable: Boolean(env.MAILBOX_SHARD),
    shard: shardRow ? toShardInfo(shardRow) : null,
    d1Stats: {
      messageCount: Number(d1Row?.c ?? 0),
      bytesEstimated: Number(d1Row?.bytes ?? 0),
    },
  };
}

/**
 * Incrementally mirror D1 mailbox metadata into a dedicated SQLite Durable Object shard
 * (`MailboxShard`) by `mod_seq` for 10 GB per-mailbox scaling.
 */
export async function syncWorkspaceMailboxShard(
  env: Env,
  workspaceId: string,
  ownerEmail: string,
  limit = 200,
): Promise<{ shard: MailboxShardInfo; synced: number; engine: "D1" | "DO_SQLITE" }> {
  const name = shardNameFor(workspaceId, ownerEmail);
  const existing = await env.DB.prepare(`SELECT * FROM mailbox_shards WHERE shard_name = ?1`)
    .bind(name)
    .first<ShardRow>();
  const sinceSeq = Number(existing?.last_synced_seq ?? 0);

  const { results } = await env.DB.prepare(
    `SELECT id, subject, COALESCE(header_from, envelope_from) AS sender, preview,
            received_at, raw_size, mod_seq
       FROM messages m
      WHERE ${visibleMessageSql()} AND m.mod_seq > ?1
      ORDER BY m.mod_seq ASC, m.received_at ASC
      LIMIT ?2`,
  )
    .bind(sinceSeq, Math.min(Math.max(limit, 1), 500))
    .all<{
      id: string;
      subject: string | null;
      sender: string | null;
      preview: string | null;
      received_at: string;
      raw_size: number;
      mod_seq: number;
    }>();

  const items: ShardMessagePayload[] = (results ?? []).map((r) => ({
    id: r.id,
    subject: r.subject,
    sender: r.sender,
    preview: r.preview,
    receivedAt: r.received_at,
    rawSize: Number(r.raw_size ?? 0),
    modSeq: Number(r.mod_seq ?? 0),
  }));

  let engine: "D1" | "DO_SQLITE" = "D1";
  let totalCount = items.length;
  let totalBytes = items.reduce((a, b) => a + b.rawSize, 0);
  let maxSeq = items.reduce((m, x) => Math.max(m, x.modSeq), sinceSeq);

  if (env.MAILBOX_SHARD) {
    engine = "DO_SQLITE";
    const stub = env.MAILBOX_SHARD.get(env.MAILBOX_SHARD.idFromName(name));
    if (items.length > 0) {
      const upsertRes = await stub.fetch(
        new Request("https://shard/upsert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ items }),
        }),
      );
      if (!upsertRes.ok) {
        throw new Error(`MailboxShard upsert failed (HTTP ${upsertRes.status})`);
      }
    }
    const statsRes = await stub.fetch(new Request("https://shard/stats"));
    if (statsRes.ok) {
      const stats = (await statsRes.json()) as {
        messageCount?: number;
        bytesEstimated?: number;
        maxSeq?: number;
      };
      totalCount = Number(stats.messageCount ?? totalCount);
      totalBytes = Number(stats.bytesEstimated ?? totalBytes);
      maxSeq = Math.max(maxSeq, Number(stats.maxSeq ?? 0));
    }
  } else {
    const totals = await env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(raw_size), 0) AS bytes FROM messages m WHERE ${visibleMessageSql()}`,
    ).first<{ c: number; bytes: number }>();
    totalCount = Number(totals?.c ?? 0);
    totalBytes = Number(totals?.bytes ?? 0);
  }

  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO mailbox_shards (
       id, workspace_id, owner_email, shard_name, engine, status, message_count,
       bytes_estimated, last_synced_seq, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, 'READY', ?6, ?7, ?8, ?9)
     ON CONFLICT(shard_name) DO UPDATE SET
       engine = excluded.engine,
       status = 'READY',
       message_count = excluded.message_count,
       bytes_estimated = excluded.bytes_estimated,
       last_synced_seq = excluded.last_synced_seq,
       updated_at = excluded.updated_at`,
  )
    .bind(newId(), workspaceId, ownerEmail.toLowerCase(), name, engine, totalCount, totalBytes, maxSeq, now)
    .run();

  const saved = (await env.DB.prepare(`SELECT * FROM mailbox_shards WHERE shard_name = ?1`)
    .bind(name)
    .first<ShardRow>())!;

  return { shard: toShardInfo(saved), synced: items.length, engine };
}
