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
import { verifySnapshot } from "./r2-manifest-backup.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseVerifyArgs(argv) {
  let file = "";
  let manifest = "";
  let snapshot = "";
  let snapshotHash = "";
  let json = false;
  let sqliteBin = "sqlite3";
  for (const arg of argv) {
    if (/^--[^=]+=$/.test(arg)) throw new Error("Empty option: " + arg);
    if (arg.startsWith("--file=")) file = arg.slice(7);
    else if (arg.startsWith("--manifest=")) manifest = arg.slice(11);
    else if (arg.startsWith("--snapshot=")) snapshot = arg.slice(11);
    else if (arg.startsWith("--snapshot-sha256=")) snapshotHash = arg.slice(18);
    else if (arg.startsWith("--sqlite=")) sqliteBin = arg.slice(9);
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (Boolean(snapshot) !== Boolean(snapshotHash) || (snapshot && !manifest))
    throw new Error("Combined verification requires --manifest, --snapshot and --snapshot-sha256");
  return { help: false, file, manifest, snapshot, snapshotHash, json, sqliteBin };
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function runSqlite(sqliteBin, dbPath, sql) {
  const res = spawnSync(sqliteBin, ["-safe", "-batch", "-bail", "-init", devNull, dbPath], {
    input: sql,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw new Error(`Failed to run ${sqliteBin}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`sqlite3 verification failed (exit ${res.status})`);
  }
  return res.stdout.trim();
}

export function verifyBackupFile({ file, manifest = "", sqliteBin = "sqlite3", snapshotObjects }) {
  const sqlPath = resolve(file);
  if (!existsSync(sqlPath)) throw new Error(`Backup SQL file not found: ${sqlPath}`);

  const rawBuf = readFileSync(sqlPath);
  if (rawBuf.byteLength === 0) throw new Error("Backup SQL file is empty.");
  const actualSha = sha256Buffer(rawBuf);
  const sqlText = rawBuf.toString("utf-8");

  const errors = [];
  if (!sqlText.includes("CREATE TABLE")) {
    errors.push("Backup file contains no CREATE TABLE statements.");
  }

  let parsedManifest = null;
  if (manifest) {
    const manifestPath = resolve(manifest);
    if (!existsSync(manifestPath)) throw new Error(`Manifest file not found: ${manifestPath}`);
    parsedManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (parsedManifest?.sha256 !== actualSha) {
      errors.push("SHA-256 mismatch or missing checksum");
    }
    if (parsedManifest?.bytes !== rawBuf.byteLength) errors.push("Byte size mismatch");
    if (!parsedManifest?.tables || typeof parsedManifest.tables !== "object" ||
        Array.isArray(parsedManifest.tables) || !Object.keys(parsedManifest.tables).length)
      errors.push("Missing table counts");
  }
  // Never feed a failed checksum to SQLite, even in an isolated restore.
  if (errors.length) {
    return { ok: false, errors, file: sqlPath, bytes: rawBuf.byteLength, sha256: actualSha,
      integrity: "not run", foreignKeysOk: false, tableCount: 0, triggerCount: 0,
      virtualTables: [], ftsRows: null, totalRows: 0, tables: {} };
  }

  const workDir = mkdtempSync(join(tmpdir(), "mv-restore-verify-"));
  const tempDb = join(workDir, "verify.sqlite");
  try {
    // 1. Apply the entire SQL dump into a fresh SQLite DB.
    runSqlite(sqliteBin, tempDb, sqlText);

    // 2. Structural & foreign-key checks.
    const integrity = runSqlite(sqliteBin, tempDb, "PRAGMA integrity_check;");
    if (integrity !== "ok") errors.push(`PRAGMA integrity_check failed: ${integrity}`);

    const fkOutput = runSqlite(sqliteBin, tempDb, "PRAGMA foreign_key_check;");
    if (fkOutput) {
      const fkLines = fkOutput.split("\n").filter(Boolean);
      errors.push(`PRAGMA foreign_key_check reported ${fkLines.length} violation(s): ${fkLines.slice(0, 3).join("; ")}`);
    }

    // 3. Collect regular tables, triggers, virtual tables, and row counts.
    const schema = JSON.parse(runSqlite(sqliteBin, tempDb,
      `SELECT json_group_array(json_object('type',type,'name',name))
       FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual')
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`));
    const virtualTables = schema.filter(t => t.type === "virtual").map(t => t.name);
    const regularTables = schema.filter(t => t.type === "table").map(t => t.name);
    const triggerCount = Number(runSqlite(sqliteBin, tempDb,
      "SELECT count(*) FROM sqlite_master WHERE type='trigger'"));
    if (!regularTables.length) throw new Error("No regular tables restored");
    const countSql = regularTables.map(name =>
      `SELECT COUNT(*) FROM "${name.replaceAll('"', '""')}"`).join(" UNION ALL ");
    const totals = runSqlite(sqliteBin, tempDb, countSql).split("\n").map(Number);
    if (totals.length !== regularTables.length || !totals.every(Number.isSafeInteger))
      throw new Error("Invalid restored row counts");
    const counts = Object.fromEntries(regularTables.map((name, i) => [name, totals[i]]));
    const totalRows = totals.reduce((sum, n) => sum + n, 0);

    // 4. Verify FTS5 readability when messages_fts exists.
    let ftsRows = null;
    if (virtualTables.includes("messages_fts")) {
      const ftsStr = runSqlite(sqliteBin, tempDb, "SELECT COUNT(*) FROM messages_fts;");
      ftsRows = Number.parseInt(ftsStr, 10) || 0;
    }

    // 5. Compare per-table counts against manifest if supplied.
    if (parsedManifest && parsedManifest.tables && typeof parsedManifest.tables === "object") {
      if (parsedManifest.version === 1 && Object.keys(parsedManifest.tables).length !== regularTables.length)
        errors.push("Table count mismatch");
      for (const [table, expectedCount] of Object.entries(parsedManifest.tables)) {
        const actualCount = counts[table];
        if (actualCount !== expectedCount) {
          errors.push(`Row count mismatch for ${table}: expected ${expectedCount}, got ${actualCount ?? "missing"}`);
        }
      }
    }

    if (parsedManifest?.totalRows != null && parsedManifest.totalRows !== totalRows)
      errors.push("Total row count mismatch");
    if (parsedManifest?.triggerCount != null && parsedManifest.triggerCount !== triggerCount)
      errors.push("Trigger count mismatch");
    if (parsedManifest?.virtualTables?.some(name => !virtualTables.includes(name)))
      errors.push("Missing virtual table");

    // Only committed mail. Pending uploads, cleanup jobs and fleet bundles have separate lifecycles.
    let mailReferences;
    if (snapshotObjects) {
      const inventory = new Map(snapshotObjects.map(o => [o.key, o.size]));
      const refs = JSON.parse(runSqlite(sqliteBin, tempDb,
        `SELECT json_group_array(json_array(k, bytes)) FROM (
          SELECT raw_r2_key AS k, raw_size AS bytes FROM messages WHERE deletion_pending=0
          UNION ALL SELECT parsed_r2_key, NULL FROM messages WHERE deletion_pending=0 AND parsed_r2_key IS NOT NULL
          UNION ALL SELECT a.r2_key, a.size FROM attachments a JOIN messages m ON m.id=a.message_id WHERE m.deletion_pending=0
        )`));
      mailReferences = refs.length;
      const missing = refs.filter(([key]) => !inventory.has(key)).length;
      const wrongSize = refs.filter(([key, size]) => size != null && inventory.has(key) && inventory.get(key) !== size).length;
      if (missing || wrongSize) errors.push(`R2 mail objects missing=${missing}, size mismatches=${wrongSize}`);
    }

    return {
      ok: errors.length === 0,
      mailReferences,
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
        "Usage: node scripts/ops/d1-restore-verify.mjs --file=<backup.sql> [--manifest=<file.manifest.json>] [--snapshot=<dir> --snapshot-sha256=<hash>] [--json]",
      );
      process.exit(opts.help ? 0 : 2);
    }
    const snapshot = opts.snapshot ? await verifySnapshot(opts.snapshot, opts.snapshotHash) : null;
    if (snapshot?.prefix) throw new Error("Combined verification needs an unfiltered snapshot");
    const report = verifyBackupFile({ ...opts, snapshotObjects: snapshot?.objects });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      if (snapshot) console.log("Verified mail references:", report.mailReferences);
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
