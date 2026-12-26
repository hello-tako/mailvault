import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

const migrationPath = new URL("../../migrations/0040_staged_attachment_workspace_scope.sql", import.meta.url);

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

async function migrateLegacyDatabase(workspaceIds: string[]) {
  const mf = new Miniflare({
    script: `export default { fetch(){ return new Response("ok"); } }`,
    modules: true,
    compatibilityDate: "2024-12-30",
    d1Databases: { DB: `workspace-scope-${crypto.randomUUID()}` },
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  await db.batch([
    db.prepare(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE staged_attachments (
      id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, filename TEXT NOT NULL, safe_filename TEXT NOT NULL,
      content_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, is_inline INTEGER NOT NULL DEFAULT 0,
      cid_token TEXT, claimed_message_id TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE scheduled_sends (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, send_at TEXT NOT NULL,
      state TEXT NOT NULL, message_id TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
  ]);
  for (const [index, id] of workspaceIds.entries()) {
    await db.prepare(`INSERT INTO workspaces (id, created_at) VALUES (?1, ?2)`)
      .bind(id, `2026-01-0${index + 1}T00:00:00.000Z`)
      .run();
  }
  await db.prepare(
    `INSERT INTO staged_attachments
       (id, r2_key, filename, safe_filename, content_type, size, sha256, is_inline, created_at, expires_at)
     VALUES ('legacy-att', 'staging/att/legacy/file.txt', 'file.txt', 'file.txt', 'text/plain', 4, 'hash', 0, ?1, ?2)`,
  ).bind("2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z").run();
  await db.prepare(
    `INSERT INTO scheduled_sends (id, kind, payload_json, send_at, state, created_at, updated_at)
     VALUES ('legacy-send', 'compose', '{"subject":"retain-me"}', '2026-12-02T00:00:00.000Z', 'WAITING', ?1, ?1)`,
  ).bind("2026-12-01T00:00:00.000Z").run();

  const migration = statementsFrom(readFileSync(migrationPath, "utf8"));
  await db.batch(migration.map((sql) => db.prepare(sql)));
  return { db, dispose: () => mf.dispose() };
}

describe("0040 workspace scope migration", () => {
  it("backfills legacy staged attachments and pending schedules when there is exactly one workspace", async () => {
    const { db, dispose } = await migrateLegacyDatabase(["ws-only"]);
    try {
      const attachment = await db.prepare(`SELECT workspace_id FROM staged_attachments WHERE id = 'legacy-att'`).first<{ workspace_id: string | null }>();
      const send = await db.prepare(`SELECT workspace_id, state, payload_json FROM scheduled_sends WHERE id = 'legacy-send'`).first<{
        workspace_id: string | null;
        state: string;
        payload_json: string;
      }>();
      expect(attachment?.workspace_id).toBe("ws-only");
      expect(send).toEqual({ workspace_id: "ws-only", state: "WAITING", payload_json: '{"subject":"retain-me"}' });
    } finally {
      await dispose();
    }
  });

  it("does not guess legacy ownership with multiple workspaces and fails pending sends closed without deleting payloads", async () => {
    const { db, dispose } = await migrateLegacyDatabase(["ws-a", "ws-b"]);
    try {
      const attachment = await db.prepare(`SELECT workspace_id FROM staged_attachments WHERE id = 'legacy-att'`).first<{ workspace_id: string | null }>();
      const send = await db.prepare(`SELECT workspace_id, state, error, payload_json FROM scheduled_sends WHERE id = 'legacy-send'`).first<{
        workspace_id: string | null;
        state: string;
        error: string | null;
        payload_json: string;
      }>();
      expect(attachment?.workspace_id).toBeNull();
      expect(send?.workspace_id).toBeNull();
      expect(send?.state).toBe("FAILED");
      expect(send?.error).toMatch(/^WORKSPACE_SCOPE_REQUIRED:/);
      expect(send?.payload_json).toBe('{"subject":"retain-me"}');
    } finally {
      await dispose();
    }
  });
});
