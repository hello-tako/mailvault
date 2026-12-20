import type {
  AliasMemberPermission,
  AliasMemberRole,
  MessageAssignment,
  MessageAssignmentInput,
  MessageInternalNote,
  MessagePresenceViewer,
  SharedTicketPriority,
  SharedTicketStatus,
} from "@mailvault/shared";
import { notFound } from "../lib/errors";
import { newId, nowIso } from "../lib/util";
import { visibleMessageSql } from "./visibility";

interface AssignmentRow {
  message_id: string;
  assignee_email: string | null;
  status: SharedTicketStatus;
  priority?: SharedTicketPriority | null;
  sla_due_at?: string | null;
  assigned_by: string | null;
  updated_at: string;
}

interface NoteRow {
  id: string;
  message_id: string;
  author_email: string;
  body: string;
  created_at: string;
}

function toAssignment(r: AssignmentRow): MessageAssignment {
  return {
    messageId: r.message_id,
    assigneeEmail: r.assignee_email,
    status: r.status,
    priority: r.priority ?? "NORMAL",
    slaDueAt: r.sla_due_at ?? null,
    assignedBy: r.assigned_by,
    updatedAt: r.updated_at,
  };
}

function toNote(r: NoteRow): MessageInternalNote {
  return {
    id: r.id,
    messageId: r.message_id,
    authorEmail: r.author_email,
    body: r.body,
    createdAt: r.created_at,
  };
}

async function assertMessageVisible(db: D1Database, messageId: string): Promise<void> {
  const row = await db
    .prepare(`SELECT id FROM messages m WHERE m.id = ?1 AND ${visibleMessageSql()}`)
    .bind(messageId)
    .first<{ id: string }>();
  if (!row) throw notFound("Message not found");
}

export async function getMessageCollaboration(
  db: D1Database,
  messageId: string,
  workspaceId?: string | null,
): Promise<{
  assignment: MessageAssignment | null;
  notes: MessageInternalNote[];
  viewers: MessagePresenceViewer[];
}> {
  await assertMessageVisible(db, messageId);
  const wsId = workspaceId ?? null;
  const staleCutoff = new Date(Date.now() - 45_000).toISOString();
  const [assignRow, notesRes, viewersRes] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM message_assignments
          WHERE message_id = ?1 AND (?2 IS NULL OR workspace_id IS NULL OR workspace_id = ?2)`,
      )
      .bind(messageId, wsId)
      .first<AssignmentRow>(),
    db
      .prepare(
        `SELECT * FROM message_internal_notes
          WHERE message_id = ?1 AND (?2 IS NULL OR workspace_id IS NULL OR workspace_id = ?2)
          ORDER BY created_at ASC LIMIT 100`,
      )
      .bind(messageId, wsId)
      .all<NoteRow>(),
    db
      .prepare(
        `SELECT actor_email, mode, updated_at
           FROM message_presence
          WHERE message_id = ?1 AND updated_at >= ?2
          ORDER BY updated_at DESC`,
      )
      .bind(messageId, staleCutoff)
      .all<{ actor_email: string; mode: "viewing" | "replying"; updated_at: string }>()
      .catch(() => ({ results: [] })),
  ]);
  return {
    assignment: assignRow ? toAssignment(assignRow) : null,
    notes: (notesRes.results ?? []).map(toNote),
    viewers: (viewersRes.results ?? []).map((v) => ({
      actorEmail: v.actor_email,
      mode: v.mode === "replying" ? "replying" : "viewing",
      updatedAt: v.updated_at,
    })),
  };
}

export async function setMessageAssignment(
  db: D1Database,
  messageId: string,
  input: MessageAssignmentInput,
  actorEmail: string,
  workspaceId?: string | null,
): Promise<MessageAssignment> {
  await assertMessageVisible(db, messageId);
  const existing = await db
    .prepare(`SELECT * FROM message_assignments WHERE message_id = ?1`)
    .bind(messageId)
    .first<AssignmentRow>();

  const nextAssignee =
    input.assigneeEmail === undefined ? (existing?.assignee_email ?? null) : input.assigneeEmail;
  const nextStatus: SharedTicketStatus = input.status ?? existing?.status ?? "OPEN";
  const nextPriority: SharedTicketPriority = input.priority ?? existing?.priority ?? "NORMAL";
  const nextSlaDueAt =
    input.slaDueAt === undefined ? (existing?.sla_due_at ?? null) : input.slaDueAt;
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO message_assignments (message_id, workspace_id, assignee_email, status, priority, sla_due_at, assigned_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(message_id) DO UPDATE SET
         workspace_id = COALESCE(excluded.workspace_id, message_assignments.workspace_id),
         assignee_email = excluded.assignee_email,
         status = excluded.status,
         priority = excluded.priority,
         sla_due_at = excluded.sla_due_at,
         assigned_by = excluded.assigned_by,
         updated_at = excluded.updated_at`,
    )
    .bind(
      messageId,
      workspaceId ?? null,
      nextAssignee,
      nextStatus,
      nextPriority,
      nextSlaDueAt,
      actorEmail.toLowerCase(),
      now,
    )
    .run();

  return {
    messageId,
    assigneeEmail: nextAssignee,
    status: nextStatus,
    priority: nextPriority,
    slaDueAt: nextSlaDueAt,
    assignedBy: actorEmail.toLowerCase(),
    updatedAt: now,
  };
}

/** Heartbeat viewer/typer presence for real-time collision detection across team members. */
export async function touchMessagePresence(
  db: D1Database,
  messageId: string,
  actorEmail: string,
  mode: "viewing" | "replying",
): Promise<MessagePresenceViewer[]> {
  await assertMessageVisible(db, messageId);
  const now = nowIso();
  const staleCutoff = new Date(Date.now() - 45_000).toISOString();
  const actor = actorEmail.trim().toLowerCase();

  await db
    .prepare(`DELETE FROM message_presence WHERE updated_at < ?1`)
    .bind(staleCutoff)
    .run();
  await db
    .prepare(
      `INSERT INTO message_presence (message_id, actor_email, mode, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(message_id, actor_email) DO UPDATE SET
         mode = excluded.mode,
         updated_at = excluded.updated_at`,
    )
    .bind(messageId, actor, mode, now)
    .run();

  const { results } = await db
    .prepare(
      `SELECT actor_email, mode, updated_at
         FROM message_presence
        WHERE message_id = ?1 AND updated_at >= ?2
        ORDER BY updated_at DESC`,
    )
    .bind(messageId, staleCutoff)
    .all<{ actor_email: string; mode: "viewing" | "replying"; updated_at: string }>();

  return (results ?? []).map((v) => ({
    actorEmail: v.actor_email,
    mode: v.mode === "replying" ? "replying" : "viewing",
    updatedAt: v.updated_at,
  }));
}

export async function listAliasMemberPermissions(
  db: D1Database,
  aliasId: string,
): Promise<AliasMemberPermission[]> {
  const { results } = await db
    .prepare(
      `SELECT alias_id, member_email, role, created_at
         FROM alias_member_permissions
        WHERE alias_id = ?1
        ORDER BY member_email ASC`,
    )
    .bind(aliasId)
    .all<{ alias_id: string; member_email: string; role: AliasMemberRole; created_at: string }>();
  return (results ?? []).map((r) => ({
    aliasId: r.alias_id,
    memberEmail: r.member_email,
    role: r.role,
    createdAt: r.created_at,
  }));
}

export async function upsertAliasMemberPermission(
  db: D1Database,
  aliasId: string,
  memberEmail: string,
  role: AliasMemberRole,
): Promise<AliasMemberPermission> {
  const email = memberEmail.trim().toLowerCase();
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO alias_member_permissions (alias_id, member_email, role, created_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(alias_id, member_email) DO UPDATE SET role = excluded.role`,
    )
    .bind(aliasId, email, role, now)
    .run();
  return { aliasId, memberEmail: email, role, createdAt: now };
}

export async function deleteAliasMemberPermission(
  db: D1Database,
  aliasId: string,
  memberEmail: string,
): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM alias_member_permissions WHERE alias_id = ?1 AND LOWER(member_email) = LOWER(?2)`)
    .bind(aliasId, memberEmail.trim())
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function addInternalNote(
  db: D1Database,
  messageId: string,
  authorEmail: string,
  body: string,
  workspaceId?: string | null,
): Promise<MessageInternalNote> {
  await assertMessageVisible(db, messageId);
  const id = newId();
  const now = nowIso();
  const trimmed = body.trim();
  await db
    .prepare(
      `INSERT INTO message_internal_notes (id, message_id, workspace_id, author_email, body, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(id, messageId, workspaceId ?? null, authorEmail.toLowerCase(), trimmed, now)
    .run();
  return { id, messageId, authorEmail: authorEmail.toLowerCase(), body: trimmed, createdAt: now };
}

export async function deleteInternalNote(
  db: D1Database,
  messageId: string,
  noteId: string,
  auth?: { actorEmail: string; isAdminOrOwner?: boolean; workspaceId?: string | null },
): Promise<boolean> {
  if (auth && !auth.isAdminOrOwner) {
    const res = await db
      .prepare(
        `DELETE FROM message_internal_notes
          WHERE id = ?1 AND message_id = ?2 AND LOWER(author_email) = LOWER(?3)
            AND (?4 IS NULL OR workspace_id IS NULL OR workspace_id = ?4)`,
      )
      .bind(noteId, messageId, auth.actorEmail, auth.workspaceId ?? null)
      .run();
    return Number(res.meta.changes ?? 0) > 0;
  }
  const res = await db
    .prepare(
      `DELETE FROM message_internal_notes
        WHERE id = ?1 AND message_id = ?2
          AND (?3 IS NULL OR workspace_id IS NULL OR workspace_id = ?3)`,
    )
    .bind(noteId, messageId, auth?.workspaceId ?? null)
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function getSharedInboxSummary(
  db: D1Database,
  workspaceId?: string | null,
): Promise<{
  open: number;
  pending: number;
  resolved: number;
  byAssignee: Array<{ assigneeEmail: string; open: number; pending: number; resolved: number }>;
}> {
  const wsId = workspaceId ?? null;
  const { results } = await db
    .prepare(
      `SELECT COALESCE(a.assignee_email, 'unassigned') AS assignee_email,
              a.status,
              COUNT(*) AS c
         FROM message_assignments a
         JOIN messages m ON m.id = a.message_id
        WHERE ${visibleMessageSql("m")} AND m.trashed_at IS NULL
          AND (?1 IS NULL OR a.workspace_id IS NULL OR a.workspace_id = ?1)
        GROUP BY assignee_email, a.status`,
    )
    .bind(wsId)
    .all<{ assignee_email: string; status: SharedTicketStatus; c: number }>();

  let open = 0;
  let pending = 0;
  let resolved = 0;
  const map = new Map<string, { assigneeEmail: string; open: number; pending: number; resolved: number }>();

  for (const r of results ?? []) {
    const n = Number(r.c ?? 0);
    if (r.status === "OPEN") open += n;
    else if (r.status === "PENDING") pending += n;
    else if (r.status === "RESOLVED") resolved += n;

    const entry = map.get(r.assignee_email) ?? {
      assigneeEmail: r.assignee_email,
      open: 0,
      pending: 0,
      resolved: 0,
    };
    if (r.status === "OPEN") entry.open += n;
    else if (r.status === "PENDING") entry.pending += n;
    else if (r.status === "RESOLVED") entry.resolved += n;
    map.set(r.assignee_email, entry);
  }

  return { open, pending, resolved, byAssignee: [...map.values()] };
}
