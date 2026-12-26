#!/usr/bin/env node
/**
 * Verified D1 offline backup integrity & restore tester.
 *
 * Restores a plain `.sql` dump produced by `d1-offline-backup.mjs` into an isolated
 * temporary SQLite database, runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`,
 * optionally validates SHA-256 + per-table row counts against the companion `.manifest.json`,
 * checks that `messages_fts` is readable, and removes the temporary database when finished.
 *
 * Usage:
 *   node scripts/ops/d1-restore-verify.mjs --file=mailvault-2026-12-17.sql [--manifest=mailvault-2026-12-17.manifest.json] [--json]
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseVerifyArgs(argv) {
  let file = "";
  let manifest = "";
  let json = false;
  let sqliteBin = "sqlite3";
  for (const arg of argv) {
    if (arg.startsWith("--file=")) file = arg.slice(7);
    else if (arg.startsWith("--manifest=")) manifest = arg.slice(11);
    else if (arg.startsWith("--sqlite=")) sqliteBin = arg.slice(9);
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { help: false, file, manifest, json, sqliteBin };
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function runSqlite(sqliteBin, dbPath, sql) {
  const res = spawnSync(sqliteBin, [dbPath], {
    input: sql,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw new Error(`Failed to run ${sqliteBin}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`sqlite3 failed (exit ${res.status}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`);
  }
  return res.stdout.trim();
}

export function verifyBackupFile({ file, manifest = "", sqliteBin = "sqlite3" }) {
  const sqlPath = resolve(file);
  if (!existsSync(sqlPath)) throw new Error(`Backup SQL file not found: ${sqlPath}`);

  const rawBuf = readFileSync(sqlPath);
  if (rawBuf.byteLength === 0) throw new Error("Backup SQL file is empty.");
  const actualSha = sha256Buffer(rawBuf);
  const sqlText = rawBuf.toString("utf-8");

  const errors = [];
  let parsedManifest = null;
  if (manifest) {
    const manifestPath = resolve(manifest);
    if (!existsSync(manifestPath)) throw new Error(`Manifest file not found: ${manifestPath}`);
    parsedManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (parsedManifest.sha256 && parsedManifest.sha256 !== actualSha) {
      errors.push(`SHA-256 mismatch: expected ${parsedManifest.sha256}, got ${actualSha}`);
    }
    if (typeof parsedManifest.bytes === "number" && parsedManifest.bytes !== rawBuf.byteLength) {
      errors.push(`Byte size mismatch: expected ${parsedManifest.bytes}, got ${rawBuf.byteLength}`);
    }
  }
  const verifiedEmptySnapshot =
    parsedManifest?.totalRows === 0 &&
    parsedManifest?.tables &&
    Object.keys(parsedManifest.tables).length === 0 &&
    Array.isArray(parsedManifest.virtualTables) &&
    parsedManifest.virtualTables.length === 0;
  if (!/\bCREATE\s+(?:VIRTUAL\s+)?TABLE\b/i.test(sqlText) && !verifiedEmptySnapshot) {
    errors.push("Backup file contains no table definitions and is not verified as an empty snapshot.");
  }

  const workDir = mkdtempSync(join(tmpdir(), "mv-restore-verify-"));
  const tempDb = join(workDir, "verify.sqlite");
  try {
    // 1. Apply the entire SQL dump into a fresh SQLite DB.
    runSqlite(sqliteBin, tempDb, `.bail on\n${sqlText}\n`);

    // 2. Structural & foreign-key checks.
    const integrity = runSqlite(sqliteBin, tempDb, "PRAGMA integrity_check;");
    if (integrity !== "ok") errors.push(`PRAGMA integrity_check failed: ${integrity}`);

    const fkOutput = runSqlite(sqliteBin, tempDb, "PRAGMA foreign_key_check;");
    if (fkOutput) {
      const fkLines = fkOutput.split("\n").filter(Boolean);
      errors.push(`PRAGMA foreign_key_check reported ${fkLines.length} violation(s): ${fkLines.slice(0, 3).join("; ")}`);
    }

    // 3. Collect regular tables, triggers, virtual tables, and row counts.
    const schemaOut = runSqlite(
      sqliteBin,
      tempDb,
      "SELECT type, name, COALESCE(sql, '') FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name;",
    );
    const virtualTables = [];
    const regularTables = [];
    let triggerCount = 0;
    const rows = schemaOut ? schemaOut.split("\n").filter(Boolean) : [];
    const parsedRows = rows.map((line) => {
      const first = line.indexOf("|");
      const second = line.indexOf("|", first + 1);
      return {
        type: line.slice(0, first),
        name: line.slice(first + 1, second),
        sql: line.slice(second + 1),
      };
    });
    for (const r of parsedRows) {
      if (r.type === "table" && /^CREATE VIRTUAL/i.test(r.sql)) virtualTables.push(r.name);
      else if (r.type === "trigger") triggerCount += 1;
    }
    const isShadow = (name) => virtualTables.some((vt) => name.startsWith(`${vt}_`));
    for (const r of parsedRows) {
      if (r.type === "table" && !/^CREATE VIRTUAL/i.test(r.sql) && !isShadow(r.name)) {
        regularTables.push(r.name);
      }
    }

    const counts = {};
    let totalRows = 0;
    for (const table of regularTables) {
      const escaped = table.replace(/"/g, '""');
      const countStr = runSqlite(sqliteBin, tempDb, `SELECT COUNT(*) FROM "${escaped}";`);
      const n = Number.parseInt(countStr, 10) || 0;
      counts[table] = n;
      totalRows += n;
    }

    // 4. Verify FTS5 readability when messages_fts exists.
    let ftsRows = null;
    if (virtualTables.includes("messages_fts")) {
      const ftsStr = runSqlite(sqliteBin, tempDb, "SELECT COUNT(*) FROM messages_fts;");
      ftsRows = Number.parseInt(ftsStr, 10) || 0;
    }

    // 5. Compare per-table counts against manifest if supplied.
    if (parsedManifest && parsedManifest.tables && typeof parsedManifest.tables === "object") {
      for (const [table, expectedCount] of Object.entries(parsedManifest.tables)) {
        const actualCount = counts[table];
        if (actualCount !== expectedCount) {
          errors.push(`Row count mismatch for ${table}: expected ${expectedCount}, got ${actualCount ?? "missing"}`);
        }
      }
    }

    return {
      ok: errors.length === 0,
      file: sqlPath,
      bytes: rawBuf.byteLength,
      sha256: actualSha,
      integrity,
      foreignKeysOk: fkOutput.length === 0,
      tableCount: regularTables.length,
      triggerCount,
      virtualTables,
      ftsRows,
      totalRows,
      tables: counts,
      errors,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseVerifyArgs(process.argv.slice(2));
    if (opts.help || !opts.file) {
      console.log(
        "Usage: node scripts/ops/d1-restore-verify.mjs --file=<backup.sql> [--manifest=<file.manifest.json>] [--json]",
      );
      process.exit(opts.help ? 0 : 2);
    }
    const report = verifyBackupFile(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log(
        `OK    D1 restore verified: ${report.tableCount} tables, ${report.totalRows} rows, ${report.triggerCount} triggers, fts=${report.ftsRows ?? "n/a"}, sha256=${report.sha256.slice(0, 16)}...`,
      );
    } else {
      console.error(`FAIL  D1 restore verification failed (${report.errors.length} error(s)):`);
      for (const e of report.errors) console.error(`  - ${e}`);
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
