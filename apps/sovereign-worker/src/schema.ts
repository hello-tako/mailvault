import { type D1Database } from "./types";

export const SCHEMA_VERSION = 4;

let schemaReady = false;
let schemaInFlight: Promise<void> | null = null;

export function resetSchemaCache(): void {
  schemaReady = false;
  schemaInFlight = null;
}

interface ColumnMigration {
  name: string;
  ddl: string;
}

const MESSAGES_MIGRATION_COLS: readonly ColumnMigration[] = [
  { name: "dedupe_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN dedupe_key TEXT" },
  { name: "direction", ddl: "ALTER TABLE byoc_messages ADD COLUMN direction TEXT NOT NULL DEFAULT 'IN'" },
  { name: "thread_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN thread_key TEXT" },
  { name: "message_id_header", ddl: "ALTER TABLE byoc_messages ADD COLUMN message_id_header TEXT" },
  { name: "in_reply_to", ddl: "ALTER TABLE byoc_messages ADD COLUMN in_reply_to TEXT" },
  { name: "auth_verdict", ddl: "ALTER TABLE byoc_messages ADD COLUMN auth_verdict TEXT" },
  { name: "sender_name", ddl: "ALTER TABLE byoc_messages ADD COLUMN sender_name TEXT" },
  { name: "text_body", ddl: "ALTER TABLE byoc_messages ADD COLUMN text_body TEXT" },
  { name: "html_body", ddl: "ALTER TABLE byoc_messages ADD COLUMN html_body TEXT" },
  { name: "otp_code", ddl: "ALTER TABLE byoc_messages ADD COLUMN otp_code TEXT" },
  { name: "raw_key", ddl: "ALTER TABLE byoc_messages ADD COLUMN raw_key TEXT NOT NULL DEFAULT ''" },
  { name: "has_attachments", ddl: "ALTER TABLE byoc_messages ADD COLUMN has_attachments INTEGER NOT NULL DEFAULT 0" },
  { name: "is_read", ddl: "ALTER TABLE byoc_messages ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0" },
  { name: "starred", ddl: "ALTER TABLE byoc_messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0" },
  { name: "archived", ddl: "ALTER TABLE byoc_messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0" },
  { name: "trashed", ddl: "ALTER TABLE byoc_messages ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0" },
  { name: "is_spam", ddl: "ALTER TABLE byoc_messages ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0" },
  { name: "mailbox_domain", ddl: "ALTER TABLE byoc_messages ADD COLUMN mailbox_domain TEXT" },
  { name: "mailbox_address", ddl: "ALTER TABLE byoc_messages ADD COLUMN mailbox_address TEXT" },
  { name: "auth_results_json", ddl: "ALTER TABLE byoc_messages ADD COLUMN auth_results_json TEXT" },
  { name: "ai_decision_json", ddl: "ALTER TABLE byoc_messages ADD COLUMN ai_decision_json TEXT" },
];

const ALIASES_MIGRATION_COLS: readonly ColumnMigration[] = [
  { name: "label", ddl: "ALTER TABLE byoc_aliases ADD COLUMN label TEXT" },
  { name: "status", ddl: "ALTER TABLE byoc_aliases ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'" },
  { name: "from_name", ddl: "ALTER TABLE byoc_aliases ADD COLUMN from_name TEXT" },
  { name: "signature_html", ddl: "ALTER TABLE byoc_aliases ADD COLUMN signature_html TEXT" },
];

// Kept aligned with control-plane `bootstrapCustomerD1Schema` in apps/worker/src/saas/byoc.ts.
const ATTACHMENTS_MIGRATION_COLS: readonly ColumnMigration[] = [
  { name: "size_bytes", ddl: "ALTER TABLE byoc_attachments ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0" },
  { name: "content_id", ddl: "ALTER TABLE byoc_attachments ADD COLUMN content_id TEXT" },
  { name: "is_inline", ddl: "ALTER TABLE byoc_attachments ADD COLUMN is_inline INTEGER NOT NULL DEFAULT 0" },
  { name: "r2_key", ddl: "ALTER TABLE byoc_attachments ADD COLUMN r2_key TEXT NOT NULL DEFAULT ''" },
];

async function addMissingColumns(
  db: D1Database,
  table: "byoc_messages" | "byoc_aliases" | "byoc_attachments",
  migrations: readonly ColumnMigration[],
): Promise<void> {
  const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name?: string }>();
  const existing = new Set((info.results ?? []).map((col) => (col.name ?? "").toLowerCase()));
  if (existing.size === 0) return;
  for (const col of migrations) {
    if (!existing.has(col.name)) {
      await db.prepare(col.ddl).run();
    }
  }
}

async function runEnsureSchema(db: D1Database): Promise<void> {
  await db
    .prepare("CREATE TABLE IF NOT EXISTS byoc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    .run();

  const verRow = await db
    .prepare("SELECT value FROM byoc_meta WHERE key = 'schema_version' LIMIT 1")
    .first<{ value?: string }>();

  const currentVersion = Number.parseInt(String(verRow?.value ?? "0"), 10) || 0;
  if (currentVersion >= SCHEMA_VERSION) {
    // A database stamped v4 can still hold mail the search index never saw: the v4
    // backfill used to run only on the <4 upgrade, after the stamp, so a failed or
    // interrupted backfill (or mail written by an older bundle mid-rollout) was never
    // indexed and body search silently missed it. The backfill is now its own step.
    await backfillSearchIndex(db);
    schemaReady = true;
    return;
  }

  const existingTablesRes = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('byoc_messages', 'byoc_aliases', 'byoc_attachments')",
    )
    .all<{ name?: string }>();
  const existingTables = new Set((existingTablesRes.results ?? []).map((r) => r.name ?? ""));

  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_messages (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT,
        direction TEXT NOT NULL DEFAULT 'IN',
        thread_key TEXT,
        message_id_header TEXT,
        in_reply_to TEXT,
        auth_verdict TEXT,
        sender TEXT NOT NULL,
        sender_name TEXT,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        preview TEXT NOT NULL,
        text_body TEXT,
        html_body TEXT,
        otp_code TEXT,
        raw_key TEXT NOT NULL DEFAULT '',
        has_attachments INTEGER NOT NULL DEFAULT 0,
        is_read INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        trashed INTEGER NOT NULL DEFAULT 0,
        is_spam INTEGER NOT NULL DEFAULT 0,
        mailbox_domain TEXT,
        mailbox_address TEXT,
        auth_results_json TEXT,
        ai_decision_json TEXT,
        received_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        content_id TEXT,
        is_inline INTEGER NOT NULL DEFAULT 0,
        r2_key TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_aliases (
        address TEXT PRIMARY KEY,
        label TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        from_name TEXT,
        signature_html TEXT,
        created_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_assignments (
        message_id TEXT PRIMARY KEY,
        assignee_email TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN',
        updated_by TEXT,
        updated_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_internal_notes (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        author_email TEXT NOT NULL,
        author_name TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    ),
  ]);

  if (existingTables.has("byoc_messages")) {
    await addMissingColumns(db, "byoc_messages", MESSAGES_MIGRATION_COLS);
  }
  if (existingTables.has("byoc_aliases")) {
    await addMissingColumns(db, "byoc_aliases", ALIASES_MIGRATION_COLS);
  }
  if (existingTables.has("byoc_attachments")) {
    await addMissingColumns(db, "byoc_attachments", ATTACHMENTS_MIGRATION_COLS);
  }

  // One-time idempotent v3 backfill for mailbox_address & mailbox_domain on pre-existing rows.
  if (existingTables.has("byoc_messages")) {
    await db
      .prepare(
        `UPDATE byoc_messages
            SET mailbox_address = LOWER(TRIM(
                  CASE
                    WHEN INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, ',') > 0
                    THEN SUBSTR(
                      CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END,
                      1,
                      INSTR(CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END, ',') - 1
                    )
                    ELSE CASE WHEN COALESCE(direction, 'IN') = 'OUT' THEN sender ELSE recipient END
                  END
                ))
          WHERE mailbox_address IS NULL`,
      )
      .run();
    await db
      .prepare(
        `UPDATE byoc_messages
            SET mailbox_address = LOWER(TRIM(
                  SUBSTR(mailbox_address, INSTR(mailbox_address, '<') + 1, INSTR(mailbox_address, '>') - INSTR(mailbox_address, '<') - 1)
                ))
          WHERE mailbox_address IS NOT NULL
            AND INSTR(mailbox_address, '<') > 0
            AND INSTR(mailbox_address, '>') > INSTR(mailbox_address, '<')`,
      )
      .run();
    await db
      .prepare(
        `UPDATE byoc_messages
            SET mailbox_domain = LOWER(TRIM(SUBSTR(mailbox_address, INSTR(mailbox_address, '@') + 1)))
          WHERE mailbox_domain IS NULL
            AND mailbox_address IS NOT NULL
            AND INSTR(mailbox_address, '@') > 0`,
      )
      .run();
  }

  await db.batch([
    db.prepare("CREATE INDEX IF NOT EXISTS idx_byoc_messages_received ON byoc_messages(received_at DESC)"),
    db.prepare(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_byoc_messages_dedupe ON byoc_messages(dedupe_key) WHERE dedupe_key IS NOT NULL",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_byoc_messages_thread ON byoc_messages(thread_key, received_at ASC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_byoc_attachments_msg ON byoc_attachments(message_id)"),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS idx_byoc_messages_domain_folder_rec ON byoc_messages(mailbox_domain, direction, archived, trashed, is_spam, received_at DESC, id DESC)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS idx_byoc_messages_domain_unread ON byoc_messages(mailbox_domain, is_read) WHERE archived = 0 AND trashed = 0 AND is_spam = 0 AND direction = 'IN'",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS idx_byoc_messages_addr_rec ON byoc_messages(mailbox_address, received_at DESC, id DESC)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS idx_byoc_notes_msg ON byoc_internal_notes(message_id, created_at ASC)",
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS byoc_rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE VIRTUAL TABLE IF NOT EXISTS byoc_messages_fts USING fts5(
        message_id UNINDEXED,
        subject,
        preview,
        sender,
        recipient,
        text_body
      )`,
    ),
    db
      .prepare("INSERT OR REPLACE INTO byoc_meta (key, value) VALUES ('schema_version', ?1)")
      .bind(String(SCHEMA_VERSION)),
  ]);

  // v4 FTS5 backfill for rows that predate the index (idempotent, bounded, resumable).
  await backfillSearchIndex(db);

  schemaReady = true;
}

/** byoc_meta key recording that every message written before it has an FTS row. */
export const FTS_BACKFILL_META_KEY = "fts_backfill_v4";
/** Rows indexed per statement; small enough to stay well inside a D1 statement's limits. */
export const FTS_BACKFILL_CHUNK = 500;
/** Chunks one isolate runs before serving; the rest resumes on the next cold start. */
export const FTS_BACKFILL_MAX_CHUNKS = 8;

/**
 * Index every message that has no row in byoc_messages_fts.
 *
 * Safe to run any number of times: each chunk inserts only ids the index does not hold,
 * so a rerun (or two isolates racing) never duplicates a row that was already there —
 * and a duplicate from a true race is harmless, because search reads the index through
 * `id IN (SELECT message_id ...)`. Work is bounded per call: at most MAX_CHUNKS chunks,
 * then the request goes on and the next isolate continues. Completion is recorded in
 * byoc_meta only after a chunk comes back short, so an interrupted run is retried.
 * Never throws: a failing backfill must not take the mailbox down with it.
 */
export async function backfillSearchIndex(
  db: D1Database,
  opts: { chunk?: number; maxChunks?: number } = {},
): Promise<{ indexed: number; complete: boolean }> {
  const chunk = Math.max(1, Math.floor(opts.chunk ?? FTS_BACKFILL_CHUNK));
  const maxChunks = Math.max(1, Math.floor(opts.maxChunks ?? FTS_BACKFILL_MAX_CHUNKS));
  let indexed = 0;
  try {
    const done = await db
      .prepare("SELECT value FROM byoc_meta WHERE key = ?1 LIMIT 1")
      .bind(FTS_BACKFILL_META_KEY)
      .first<{ value?: string }>();
    if (done?.value === "done") return { indexed: 0, complete: true };

    const hasMessages = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'byoc_messages' LIMIT 1")
      .first<{ name?: string }>();
    if (hasMessages?.name) {
      for (let i = 0; i < maxChunks; i += 1) {
        // Pick the ids first: FTS5 counts its shadow-table writes in `meta.changes`, so the
        // insert's own change count cannot say how many messages it indexed.
        const pending = await db
          .prepare(
            `SELECT id FROM byoc_messages
              WHERE id NOT IN (SELECT message_id FROM byoc_messages_fts WHERE message_id IS NOT NULL)
              ORDER BY received_at DESC
              LIMIT ?1`,
          )
          .bind(chunk)
          .all<{ id?: string }>();
        const ids = (pending.results ?? []).map((r) => r.id).filter((id): id is string => typeof id === "string");
        if (ids.length > 0) {
          await db
            .prepare(
              `INSERT INTO byoc_messages_fts (message_id, subject, preview, sender, recipient, text_body)
               SELECT id, COALESCE(subject, ''), COALESCE(preview, ''), COALESCE(sender, ''), COALESCE(recipient, ''), COALESCE(text_body, '')
                 FROM byoc_messages
                WHERE id IN (SELECT value FROM json_each(?1))
                  AND id NOT IN (SELECT message_id FROM byoc_messages_fts WHERE message_id IS NOT NULL)`,
            )
            .bind(JSON.stringify(ids))
            .run();
          indexed += ids.length;
        }
        if (ids.length < chunk) {
          await db
            .prepare("INSERT OR REPLACE INTO byoc_meta (key, value) VALUES (?1, 'done')")
            .bind(FTS_BACKFILL_META_KEY)
            .run();
          return { indexed, complete: true };
        }
      }
      return { indexed, complete: false };
    }
    await db
      .prepare("INSERT OR REPLACE INTO byoc_meta (key, value) VALUES (?1, 'done')")
      .bind(FTS_BACKFILL_META_KEY)
      .run();
    return { indexed, complete: true };
  } catch (err) {
    console.warn("byoc fts backfill deferred", err instanceof Error ? err.message : String(err));
    return { indexed, complete: false };
  }
}

export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  if (!schemaInFlight) {
    schemaInFlight = runEnsureSchema(db).finally(() => {
      schemaInFlight = null;
    });
  }
  await schemaInFlight;
}
