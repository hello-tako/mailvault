/**
 * Owner-facing Gmail-exit importer: start, watch, pause, resume and cancel a pull of old mail
 * from Gmail or any IMAP server into one alias. Lives under /api (Access + CSRF guard). The
 * source password goes in once, is sealed immediately, and is never returned.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { getAliasById } from "../db/aliases";
import { notFound, rateLimited } from "../lib/errors";
import { checkRateLimit } from "../lib/rate-limit";
import {
  GMAIL_PRESET,
  cancelImportJob,
  createImportJob,
  getImportJob,
  importAvailability,
  listImportJobs,
  pauseImportJob,
  resumeImportJob,
} from "../import/jobs";
import { actorOf, readJson } from "./_helpers";

const CreateSchema = z.object({
  aliasId: z.string().min(1).max(64),
  provider: z.enum(["gmail", "imap"]),
  host: z.string().trim().max(253).optional().default(""),
  port: z.number().int().optional(),
  username: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(512),
  scope: z.enum(["inbox", "all"]).default("inbox"),
  sinceDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
});

const ResumeSchema = z.object({ password: z.string().max(512).optional() });

export const importAdminRoute = new Hono<AppEnv>()
  .get("/api/import/status", (c) => {
    const a = importAvailability(c.env);
    return c.json({ ...a, gmail: GMAIL_PRESET });
  })

  .get("/api/import/jobs", async (c) => c.json({ jobs: await listImportJobs(c.env.DB) }))

  .get("/api/import/jobs/:id", async (c) => {
    const job = await getImportJob(c.env.DB, c.req.param("id"));
    if (!job) throw notFound("Import not found");
    return c.json({ job });
  })

  .post("/api/import/jobs", async (c) => {
    const body = await readJson(c, CreateSchema);
    const rl = await checkRateLimit(c.env.DB, { key: "import:create", limit: 10, windowSeconds: 86_400, failClosed: true });
    if (!rl.allowed) throw rateLimited("Too many imports started today. Try again tomorrow.", rl.retryAfterSeconds);
    const alias = await getAliasById(c.env.DB, body.aliasId);
    if (!alias) throw notFound("Alias not found");
    const job = await createImportJob(c.env, {
      aliasId: alias.id,
      provider: body.provider,
      host: body.provider === "gmail" ? GMAIL_PRESET.host : body.host,
      port: body.provider === "gmail" ? GMAIL_PRESET.port : (body.port ?? 993),
      username: body.username,
      password: body.password,
      scope: body.scope,
      sinceDate: body.sinceDate ?? null,
      createdBy: actorOf(c)?.email ?? null,
    });
    return c.json({ job }, 201);
  })

  .post("/api/import/jobs/:id/pause", async (c) => c.json({ job: await pauseImportJob(c.env.DB, c.req.param("id")) }))

  .post("/api/import/jobs/:id/resume", async (c) => {
    const body = await readJson(c, ResumeSchema);
    return c.json({ job: await resumeImportJob(c.env, c.req.param("id"), body.password ?? null) });
  })

  .delete("/api/import/jobs/:id", async (c) => c.json({ job: await cancelImportJob(c.env.DB, c.req.param("id")) }));
