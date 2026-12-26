import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { ensureWorkspaceForActor } from "../db/saas";
import {
  deleteStagedAttachment,
  stageBinaryAttachment,
} from "../db/staged-attachments";
import { log } from "../lib/logging";
import { actorOf } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1).max(80) });

function decodeHeaderFilename(rawHeader: string | undefined, queryParam: string | undefined): string {
  const candidate = rawHeader?.trim() || queryParam?.trim() || "attachment.bin";
  try {
    return decodeURIComponent(candidate);
  } catch {
    return candidate;
  }
}

export const attachmentsRoute = new Hono<AppEnv>()
  /**
   * Binary R2 Streaming Attachment Stage (`PUT /api/attachments/stage`).
   * Streams raw bytes from the browser directly into R2 without JSON Base64 amplification.
   */
  .on(["PUT", "POST"], "/api/attachments/stage", async (c) => {
    const actor = actorOf(c);
    const workspace = await ensureWorkspaceForActor(c.env.DB, actor);
    const filename = decodeHeaderFilename(
      c.req.header("x-attachment-filename"),
      c.req.query("filename"),
    );
    const rawContentType =
      c.req.header("x-attachment-type") ??
      c.req.header("content-type") ??
      "application/octet-stream";
    const contentType = rawContentType.split(";")[0]?.trim() || "application/octet-stream";
    const inline =
      c.req.header("x-attachment-inline") === "1" || c.req.query("inline") === "1";
    const cidToken = c.req.header("x-attachment-cid") ?? c.req.query("cid") ?? null;

    const staged = await stageBinaryAttachment(c.env.DB, c.env.MAIL_BUCKET, {
      workspaceId: workspace.id,
      filename,
      contentType,
      body: c.req.raw.body,
      inline,
      cidToken,
    });

    log.info("attachment_staged_binary", {
      actor: actor.email,
      stagedId: staged.id,
      size: staged.size,
      inline: staged.inline,
    });
    return c.json(staged, 201);
  })

  .delete("/api/attachments/stage/:id", async (c) => {
    const workspace = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const removed = await deleteStagedAttachment(c.env.DB, c.env.MAIL_BUCKET, id, workspace.id);
    return c.json({ removed });
  });
