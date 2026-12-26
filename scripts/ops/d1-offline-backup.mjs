import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The offline D1 backup.
 *
 * This script builds a plain .sql dump through the ordinary query API: schema from
 * sqlite_master (the virtual table's CREATE statement included as text), one INSERT per
 * row of every regular table, then the migration-0003 backfill to repopulate the index on
 * restore. Wrangler can also export virtual tables with --compatibility=sqlite3_cli_only,
 * but that dump is SQLite-CLI-only and cannot be imported back into D1. This dump remains
 * D1-query-compatible and includes a manifest with SHA-256 and row counts. Read-only on
 * the source database.
 *
 * Restore: sqlite3 <fresh.db> < mailvault-<date>.sql  (see DEPLOYMENT.md, "Backups &
 * disaster recovery"). FTS contents are rebuilt by the backfill statement at the end.
 */

const args = process.argv.slice(2);
if (args.some((a) =>
  a !== "--local" &&
  !a.startsWith("--output=") &&
  !a.startsWith("--manifest=") &&
  !a.startsWith("--config=") &&
  !a.startsWith("--database="),
)) {
  console.error(
    "Usage: node scripts/ops/d1-offline-backup.mjs --output=<file.sql> [--manifest=<file.manifest.json>] [--config=<wrangler.jsonc>] [--database=<name>] [--local]",
  );
  process.exit(2);
}
const local = args.includes("--local");
const output = args.find((a) => a.startsWith("--output="))?.slice(9);
const manifestOutput = args.find((a) => a.startsWith("--manifest="))?.slice(11);
const configArg = args.find((a) => a.startsWith("--config="))?.slice(9);
const database = args.find((a) => a.startsWith("--database="))?.slice(11) ?? "mail-vault-db";
if (!output) {
  console.error("d1-offline-backup: --output=<file.sql> is required");
  process.exit(2);
}

const workerDir = fileURLToPath(new URL("../../apps/worker/", import.meta.url));
const config = configArg ?? (local ? "wrangler.dev.jsonc" : "wrangler.jsonc");

/** One D1 query through wrangler, parsed from its --json envelope. */
// GitHub runners have npx but no pnpm; the owner's machine has the repo's pinned pnpm.
const [runner, runnerArgs] = process.env.CI
  ? ["npx", ["--yes", "wrangler@4.160.0"]]
  : ["pnpm", ["exec", "wrangler"]];
function query(sql) {
  const res = spawnSync(
    runner,
    [
      ...runnerArgs, "d1", "execute", database,
      local ? "--local" : "--remote",
      "--config", config,
      "--command", sql,
      "--json",
    ],
    { cwd: workerDir, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    console.error(res.error ?? res.stdout);
    console.error(res.stderr);
    throw new Error(`D1 query failed: ${sql.slice(0, 80)}…`);
  }
  const batches = JSON.parse(res.stdout);
  const batch = Array.isArray(batches) ? batches[0] : batches;
  if (!batch?.success) throw new Error(`D1 query unsuccessful: ${sql.slice(0, 80)}…`);
  return batch.results ?? [];
}

const PAGE_SIZE = 500;

const sqlLiteral = (v) => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return `X'${Buffer.from(v).toString("hex")}'`;
  }
  if (Array.isArray(v) && v.every((b) => typeof b === "number" && b >= 0 && b <= 255)) {
    return `X'${Buffer.from(v).toString("hex")}'`;
  }
  const str = String(v);
  if (str.includes("\0")) {
    return str
      .split("\0")
      .map((part) => `'${part.replace(/'/g, "''")}'`)
      .join(" || char(0) || ");
  }
  return `'${str.replace(/'/g, "''")}'`;
};

function orderTablesTopologically(tableNames) {
  const nameSet = new Set(tableNames);
  const deps = new Map(tableNames.map((t) => [t, new Set()]));
  for (const table of tableNames) {
    try {
      const fks = query(`PRAGMA foreign_key_list("${table.replace(/"/g, '""')}")`);
      for (const fk of fks) {
        if (fk?.table && fk.table !== table && nameSet.has(fk.table)) {
          deps.get(table).add(fk.table);
        }
      }
    } catch {
      /* ignore pragma failures */
    }
  }
  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  function visit(t) {
    if (visited.has(t)) return;
    if (visiting.has(t)) return; // break self/cyclic FK
    visiting.add(t);
    for (const parent of deps.get(t) ?? []) visit(parent);
    visiting.delete(t);
    visited.add(t);
    ordered.push(t);
  }
  for (const t of tableNames) visit(t);
  return ordered;
}

function fetchAllRows(table, tableSql) {
  const escaped = table.replace(/"/g, '""');
  const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(tableSql ?? "");
  const all = [];
  if (!withoutRowid) {
    let lastRowId = null;
    while (true) {
      const where = lastRowId === null ? "" : ` WHERE rowid > ${Number(lastRowId)}`;
      const page = query(
        `SELECT rowid AS "__mv_rowid", * FROM "${escaped}"${where} ORDER BY rowid ASC LIMIT ${PAGE_SIZE}`,
      );
      if (page.length === 0) break;
      for (const row of page) {
        lastRowId = row.__mv_rowid;
        const copy = { ...row };
        delete copy.__mv_rowid;
        all.push(copy);
      }
      if (page.length < PAGE_SIZE) break;
    }
    return all;
  }
  let offset = 0;
  while (true) {
    const page = query(`SELECT * FROM "${escaped}" LIMIT ${PAGE_SIZE} OFFSET ${offset}`);
    if (page.length === 0) break;
    all.push(...page);
    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

const schema = query(
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type DESC, name",
);
const virtualTables = schema
  .filter((r) => r.type === "table" && /^CREATE VIRTUAL/i.test(r.sql ?? ""))
  .map((r) => r.name);
// Only the fts5 shadow tables (vt_data, vt_idx, …) are skipped; the virtual table's own
// CREATE statement is ordinary SQL text that a restore target runs without complaint.
const isShadow = (name) => virtualTables.some((vt) => name.startsWith(`${vt}_`));
const regularTableRows = schema.filter(
  (r) => r.type === "table" && !/^CREATE VIRTUAL/i.test(r.sql ?? "") && !isShadow(r.name),
);
const sqlByTable = new Map(regularTableRows.map((r) => [r.name, r.sql ?? ""]));
const tables = orderTablesTopologically(regularTableRows.map((r) => r.name));
const objects = schema.filter(
  (r) =>
    (r.type === "index" || r.type === "trigger" || r.type === "view") &&
    !isShadow(r.tbl_name) &&
    r.sql, // sqlite_autoindex rows carry no DDL of their own
);

// Explicit BEGIN/COMMIT is omitted so the resulting .sql restores cleanly via BOTH local
// `sqlite3 fresh.db < backup.sql` and `wrangler d1 execute --remote --file=backup.sql`.
const parts = [
  `-- MailVault offline D1 backup — generated ${new Date().toISOString()} (${local ? "local" : "remote"}).`,
  "-- Schema for every regular table plus the FTS5 virtual table's CREATE statement, then",
  "-- topologically ordered INSERT statements, then FTS index + body backfill reset.",
  "PRAGMA foreign_keys=OFF;",
];
const tableRowMap = new Map(regularTableRows.map((r) => [r.name, r]));
for (const name of tables) {
  const row = tableRowMap.get(name);
  if (row?.sql) parts.push(`${row.sql};`);
}
for (const row of schema.filter((r) => r.type === "table" && /^CREATE VIRTUAL/i.test(r.sql ?? ""))) {
  if (row.sql) parts.push(`${row.sql};`);
}
const indexesAndViews = objects.filter((r) => r.type === "index" || r.type === "view");
// Emit triggers AFTER all INSERTs and FTS backfill so resurrection-guard triggers
// (e.g. `prevent_deleted_message_resurrection`) do not abort restoring existing rows
// when `deletion_jobs` precedes `messages` alphabetically.
const triggers = objects.filter((r) => r.type === "trigger");
for (const row of indexesAndViews) {
  parts.push(`${row.sql};`);
}
const counts = [];
for (const table of tables) {
  const rows = fetchAllRows(table, sqlByTable.get(table));
  counts.push([table, rows.length]);
  const escapedTable = table.replace(/"/g, '""');
  for (const row of rows) {
    const cols = Object.keys(row);
    if (cols.length === 0) continue;
    parts.push(
      `INSERT INTO "${escapedTable}" (${cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ")}) VALUES (${cols
        .map((c) => sqlLiteral(row[c]))
        .join(", ")});`,
    );
  }
}
if (virtualTables.includes("messages_fts")) {
  parts.push(
    "-- Repopulate the FTS5 index for visible messages and arm R2 body backfill on next cron tick.",
    "INSERT INTO messages_fts (message_id, subject, preview, sender, body)",
    "SELECT id, COALESCE(subject, ''), COALESCE(preview, ''), COALESCE(header_from, ''), ''",
    "FROM messages WHERE COALESCE(deletion_pending, 0) = 0 AND id NOT IN (SELECT message_id FROM messages_fts);",
    "DELETE FROM app_settings WHERE key = 'ftsBodyBackfill';",
  );
}
for (const row of triggers) {
  parts.push(`${row.sql};`);
}
parts.push("PRAGMA foreign_keys=ON;", "");
const dumpText = parts.join("\n");
writeFileSync(output, dumpText, "utf-8");

const sha256 = createHash("sha256").update(dumpText, "utf-8").digest("hex");
const bytes = Buffer.byteLength(dumpText, "utf-8");
if (manifestOutput) {
  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    mode: local ? "local" : "remote",
    sha256,
    bytes,
    totalRows: counts.reduce((sum, [, n]) => sum + n, 0),
    tables: Object.fromEntries(counts),
    virtualTables,
  };
  writeFileSync(manifestOutput, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  console.log(`d1-offline-backup: wrote manifest ${manifestOutput}`);
}

console.log(`d1-offline-backup: wrote ${output} (${bytes} bytes, sha256=${sha256.slice(0, 16)}...)`);
for (const [table, n] of counts) console.log(`  ${String(n).padStart(7)}  ${table}`);
console.log(`  virtual: ${virtualTables.join(", ") || "none"} (rebuilt on restore)`);
