import { AppError } from "../lib/errors";

export function guard(db: D1Database, condition: string, ...values: (string | number | null)[]) {
  const stmt = db.prepare(
    `INSERT INTO write_preconditions(ok) SELECT CASE WHEN (${condition}) THEN 1 ELSE 0 END`,
  );
  return values.length ? stmt.bind(...values) : stmt;
}

export function guardFailed(error: unknown) {
  return error instanceof Error && error.message.includes("operation_precondition");
}

export function clearGuards(db: D1Database) {
  return db.prepare("DELETE FROM write_preconditions");
}

export async function checkOperation(
  db: D1Database,
  workspaceId: string,
  operation: "send" | "dns" | "checkout" | "ai",
) {
  const paused = await db
    .prepare(`SELECT pause_${operation} FROM workspace_controls WHERE workspace_id = ?1`)
    .bind(workspaceId)
    .first<number>(`pause_${operation}`);
  if (paused)
    throw new AppError(
      503,
      "OPERATION_PAUSED",
      "This operation has been paused for this workspace.",
    );
}
