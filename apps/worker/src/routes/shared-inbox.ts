import { Hono } from "hono";
import { z } from "zod";
import {
  AliasMemberPermissionInputSchema,
  InternalNoteInputSchema,
  MessageAssignmentInputSchema,
  MessagePresenceInputSchema,
} from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  addInternalNote,
  deleteAliasMemberPermission,
  deleteInternalNote,
  getMessageCollaboration,
  getSharedInboxSummary,
  listAliasMemberPermissions,
  setMessageAssignment,
  touchMessagePresence,
  upsertAliasMemberPermission,
} from "../db/shared-inbox";
import { forbidden, notFound } from "../lib/errors";
import { ensureWorkspaceForActor } from "../db/saas";
import { assertFeatureEntitlement } from "../saas/entitlements";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });
const NoteParam = z.object({ id: z.string().min(1), noteId: z.string().min(1) });
const AliasMemberParam = z.object({ id: z.string().min(1), email: z.string().email() });

/** Shared Team Inbox (`support@`, `sales@`) — Assignments, SLA, Presence, Per-Alias RBAC & Internal Notes. */
export const sharedInboxRoute = new Hono<AppEnv>()
  .get("/api/shared-inbox/summary", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    return c.json(await getSharedInboxSummary(c.env.DB, ws.id));
  })

  .get("/api/messages/:id/collaboration", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id } = IdParam.parse({ id: c.req.param("id") });
    return c.json(await getMessageCollaboration(c.env.DB, id, ws.id));
  })

  .post("/api/messages/:id/presence", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const input = await readJson(c, MessagePresenceInputSchema);
    const viewers = await touchMessagePresence(c.env.DB, id, actor.email, input.mode);
    return c.json({ viewers });
  })

  .put("/api/messages/:id/assignment", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const input = await readJson(c, MessageAssignmentInputSchema);
    const assignment = await setMessageAssignment(c.env.DB, id, input, actor.email, ws.id);
    log.info("shared_inbox_assigned", {
      messageId: id,
      assignee: assignment.assigneeEmail,
      status: assignment.status,
      priority: assignment.priority,
      slaDueAt: assignment.slaDueAt,
    });
    return c.json(assignment);
  })

  .post("/api/messages/:id/notes", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { body } = await readJson(c, InternalNoteInputSchema);
    const note = await addInternalNote(c.env.DB, id, actor.email, body, ws.id);
    log.info("shared_inbox_note_added", { messageId: id, noteId: note.id });
    return c.json(note, 201);
  })

  .delete("/api/messages/:id/notes/:noteId", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id, noteId } = NoteParam.parse({ id: c.req.param("id"), noteId: c.req.param("noteId") });
    const removed = await deleteInternalNote(c.env.DB, id, noteId, {
      actorEmail: actor.email,
      isAdminOrOwner: ws.role === "owner" || ws.role === "admin",
      workspaceId: ws.id,
    });
    if (!removed) throw notFound("Internal note not found");
    return c.json({ removed });
  })

  .get("/api/aliases/:id/permissions", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    const { id } = IdParam.parse({ id: c.req.param("id") });
    return c.json({ items: await listAliasMemberPermissions(c.env.DB, id) });
  })

  .put("/api/aliases/:id/permissions", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can modify alias permissions");
    }
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const input = await readJson(c, AliasMemberPermissionInputSchema);
    const saved = await upsertAliasMemberPermission(c.env.DB, id, input.memberEmail, input.role);
    return c.json(saved);
  })

  .delete("/api/aliases/:id/permissions/:email", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertFeatureEntitlement(c.env, ws.id, actor, "sharedInbox");
    if (ws.role !== "owner" && ws.role !== "admin") {
      throw forbidden("Only workspace owners or admins can modify alias permissions");
    }
    const { id, email } = AliasMemberParam.parse({
      id: c.req.param("id"),
      email: decodeURIComponent(c.req.param("email")),
    });
    const removed = await deleteAliasMemberPermission(c.env.DB, id, email);
    if (!removed) throw notFound("Alias permission not found");
    return c.json({ removed });
  });
