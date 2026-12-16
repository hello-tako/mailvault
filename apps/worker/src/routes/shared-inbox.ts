import { Hono } from "hono";
import { z } from "zod";
import { InternalNoteInputSchema, MessageAssignmentInputSchema } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import {
  addInternalNote,
  deleteInternalNote,
  getMessageCollaboration,
  getSharedInboxSummary,
  setMessageAssignment,
} from "../db/shared-inbox";
import { notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });
const NoteParam = z.object({ id: z.string().min(1), noteId: z.string().min(1) });

/** Phase 5: Shared Team Inbox (`support@`, `sales@`) — Assignments, Status & Private Internal Notes. */
export const sharedInboxRoute = new Hono<AppEnv>()
  .get("/api/shared-inbox/summary", async (c) => {
    return c.json(await getSharedInboxSummary(c.env.DB));
  })

  .get("/api/messages/:id/collaboration", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    return c.json(await getMessageCollaboration(c.env.DB, id));
  })

  .put("/api/messages/:id/assignment", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const input = await readJson(c, MessageAssignmentInputSchema);
    const assignment = await setMessageAssignment(c.env.DB, id, input, actorOf(c).email);
    log.info("shared_inbox_assigned", {
      messageId: id,
      assignee: assignment.assigneeEmail,
      status: assignment.status,
    });
    return c.json(assignment);
  })

  .post("/api/messages/:id/notes", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const { body } = await readJson(c, InternalNoteInputSchema);
    const note = await addInternalNote(c.env.DB, id, actorOf(c).email, body);
    log.info("shared_inbox_note_added", { messageId: id, noteId: note.id });
    return c.json(note, 201);
  })

  .delete("/api/messages/:id/notes/:noteId", async (c) => {
    const { id, noteId } = NoteParam.parse({ id: c.req.param("id"), noteId: c.req.param("noteId") });
    const removed = await deleteInternalNote(c.env.DB, id, noteId);
    if (!removed) throw notFound("Internal note not found");
    return c.json({ removed });
  });
