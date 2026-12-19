import { Hono } from "hono";
import type { Context } from "hono";
import { z, type ZodTypeAny, type output } from "zod";
import {
  AuthVerdict,
  SmartReplyRequestSchema,
  SummarizeRequestSchema,
  UpdateAiConfigSchema,
} from "@mailvault/shared";
import { runFptChatCompletion } from "../ai/fpt-factory";
import {
  WORKERS_AI_CHAT_MODEL,
  generateSmartReplyOptions,
  summarizeMessageContent,
} from "../ai/router";
import { analyzeAndPersistMessageDecision, readMessagePlainText } from "../ai/triage";
import { evaluateEmailDecisions } from "../ai/typesafe-jev";
import type { AppEnv } from "../app-env";
import { isDataPlaneOwner } from "../auth";
import {
  resolveWorkspaceAiConfig,
  toAiConfigStatus,
  updateWorkspaceAiConfig,
} from "../db/ai";
import { getMessageDetail, getMessageRow, listThread } from "../db/messages";
import { ensureWorkspaceForActor } from "../db/saas";
import { isDevelopment } from "../env";
import { AppError, badRequest, forbidden, notFound, rateLimited } from "../lib/errors";
import { log } from "../lib/logging";
import { checkRateLimit, rateLimitHeaders } from "../lib/rate-limit";
import { assertDailyQuota, incrementWorkspaceAiUsage } from "../saas/entitlements";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });
const MAX_AI_ACTION_BODY_BYTES = 64 * 1024;

async function readOptionalJson<T extends ZodTypeAny>(
  c: Context<AppEnv>,
  schema: T,
  maxBytes = MAX_AI_ACTION_BODY_BYTES,
): Promise<output<T>> {
  const declaredLen = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size");
  }
  const rawText = await c.req.text();
  if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size");
  }
  let raw: unknown = {};
  if (rawText.trim()) {
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw badRequest("Request body must be valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw badRequest("Validation failed", z.flattenError(parsed.error).fieldErrors);
  }
  return parsed.data as output<T>;
}

async function requireAdminWorkspace(c: Context<AppEnv>) {
  const actor = actorOf(c);
  const ws = await ensureWorkspaceForActor(c.env.DB, actor);
  if (ws.role !== "owner" && ws.role !== "admin") {
    throw forbidden("Only workspace owners or admins can update AI engine configuration.");
  }
  return { actor, ws };
}

export const aiRoute = new Hono<AppEnv>()
  .get("/api/ai/status", async (c) => {
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    return c.json(toAiConfigStatus(cfg));
  })

  .on(["PUT", "POST"], "/api/ai/config", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    const body = await readJson(c, UpdateAiConfigSchema);
    const status = await updateWorkspaceAiConfig(c.env, ws.id, body, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    log.info("workspace_ai_config_updated", {
      workspaceId: ws.id,
      actor: actor.email,
      generationMode: status.generationMode,
      fptConfigured: status.fptConfigured,
      typesafeConfigured: status.typesafeConfigured,
    });
    return c.json(status);
  })

  .post("/api/ai/test", async (c) => {
    const { actor, ws } = await requireAdminWorkspace(c);
    const rl = await checkRateLimit(c.env.DB, {
      key: "ai:test:" + ws.id,
      limit: 10,
      windowSeconds: 60,
    });
    for (const [k, v] of Object.entries(rateLimitHeaders(rl))) c.header(k, v);
    if (!rl.allowed) {
      throw rateLimited(
        "AI connectivity test rate limit exceeded. Wait a moment before retrying.",
        rl.retryAfterSeconds,
      );
    }
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });

    const probeWorkers = async (): Promise<{
      ok: boolean;
      configured: boolean;
      model: string;
      latencyMs: number;
      detail: string;
    }> => {
      const t0 = Date.now();
      if (!cfg.workersAiAvailable || !c.env.AI) {
        return {
          ok: false,
          configured: false,
          model: WORKERS_AI_CHAT_MODEL,
          latencyMs: 0,
          detail: "Workers AI binding is not available for this workspace.",
        };
      }
      try {
        const res = (await c.env.AI.run(WORKERS_AI_CHAT_MODEL, {
          messages: [
            { role: "system", content: "Reply with the single word OK." },
            { role: "user", content: "ping" },
          ],
          max_tokens: 32,
          temperature: 0,
        })) as { response?: string };
        const text = (res?.response ?? "").trim();
        return {
          ok: text.length > 0,
          configured: true,
          model: WORKERS_AI_CHAT_MODEL,
          latencyMs: Date.now() - t0,
          detail: text.slice(0, 80) || "Empty response",
        };
      } catch (err) {
        return {
          ok: false,
          configured: true,
          model: WORKERS_AI_CHAT_MODEL,
          latencyMs: Date.now() - t0,
          detail: err instanceof Error ? err.message : "Workers AI error",
        };
      }
    };

    const probeFpt = async (): Promise<{
      ok: boolean;
      configured: boolean;
      model: string;
      latencyMs: number;
      detail: string;
    }> => {
      const t0 = Date.now();
      if (!cfg.fptApiKey) {
        return {
          ok: false,
          configured: false,
          model: cfg.fptModel,
          latencyMs: 0,
          detail: "FPT AI Factory API key is not configured.",
        };
      }
      try {
        const out = await runFptChatCompletion({
          baseUrl: cfg.fptBaseUrl,
          apiKey: cfg.fptApiKey,
          model: cfg.fptModel,
          system: "Reply with the single word OK.",
          user: "ping",
          maxTokens: 256,
          thinking: false,
          allowLocalDev: isDevelopment(c.env),
        });
        return {
          ok: true,
          configured: true,
          model: out.model,
          latencyMs: Date.now() - t0,
          detail: out.text.slice(0, 80),
        };
      } catch (err) {
        return {
          ok: false,
          configured: true,
          model: cfg.fptModel,
          latencyMs: Date.now() - t0,
          detail: err instanceof Error ? err.message : "FPT AI Factory error",
        };
      }
    };

    const probeTypesafe = async (): Promise<{
      ok: boolean;
      configured: boolean;
      model: string;
      latencyMs: number;
      detail: string;
    }> => {
      const t0 = Date.now();
      if (!cfg.typesafeApiKey) {
        return {
          ok: false,
          configured: false,
          model: cfg.typesafeModel,
          latencyMs: 0,
          detail: "TypeSafe AI API key not set (calibrated heuristic fallback active).",
        };
      }
      try {
        const decision = await evaluateEmailDecisions(
          {
            subject: "Connectivity diagnostic",
            envelopeFrom: "ops@mailvault.test",
            headerFrom: "MailVault Ops <ops@mailvault.test>",
            replyTo: null,
            aliasAddress: "owner@mailvault.test",
            authVerdict: AuthVerdict.Trusted,
            auth: null,
            hasAttachments: false,
            codeCount: 0,
            textExcerpt: "Routine health probe confirming calibrated System-1 Jev readiness.",
          },
          cfg,
          { allowLocalDev: isDevelopment(c.env), allowFallback: false },
        );
        return {
          ok: decision.engine === "typesafe-jev",
          configured: true,
          model: decision.model,
          latencyMs: Date.now() - t0,
          detail: `category=${decision.category} phishing=${decision.phishingProb}`,
        };
      } catch (err) {
        return {
          ok: false,
          configured: true,
          model: cfg.typesafeModel,
          latencyMs: Date.now() - t0,
          detail: err instanceof Error ? err.message : "TypeSafe AI error",
        };
      }
    };

    const [workersAi, fptFactory, typesafeJev] = await Promise.all([
      probeWorkers(),
      probeFpt(),
      probeTypesafe(),
    ]);

    return c.json({ workersAi, fptFactory, typesafeJev });
  })

  /** Run System-1 (TypeSafe AI Jev / calibrated fallback) decision evaluation and persist on the message. */
  .post("/api/messages/:id/analyze", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const { decision } = await analyzeAndPersistMessageDecision(c.env, id, ws.id, undefined, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    await incrementWorkspaceAiUsage(c.env.DB, ws.id, 1);
    return c.json({ messageId: id, decision });
  })

  /** Summarize a single message or full conversation thread via parallel FPT AI Factory + Workers AI. */
  .post("/api/messages/:id/summarize", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readOptionalJson(c, SummarizeRequestSchema);

    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");

    const items: Array<{ from: string; date: string; text: string }> = [];
    if (body.includeThread && detail.threadRootId) {
      const thread = await listThread(c.env.DB, detail.threadRootId);
      for (const msg of thread.slice(-8)) {
        const row = await getMessageRow(c.env.DB, msg.id);
        const text = await readMessagePlainText(
          c.env.MAIL_BUCKET,
          row?.parsed_r2_key ?? null,
          msg.preview,
        );
        if (text) {
          items.push({
            from: msg.headerFrom || msg.envelopeFrom || msg.aliasAddress,
            date: msg.receivedAt,
            text,
          });
        }
      }
    }

    if (items.length === 0) {
      const singleText = await readMessagePlainText(
        c.env.MAIL_BUCKET,
        detail.parsedR2Key,
        detail.preview,
      );
      if (!singleText) {
        throw new AppError(400, "NOTHING_TO_SUMMARIZE", "This message has no readable text.");
      }
      items.push({
        from: detail.headerFrom || detail.envelopeFrom || detail.aliasAddress,
        date: detail.receivedAt,
        text: singleText,
      });
    }

    const outcome = await summarizeMessageContent(c.env, cfg, {
      subject: detail.subject,
      items,
      lang: body.lang,
    });
    await incrementWorkspaceAiUsage(c.env.DB, ws.id, 1);
    return c.json(outcome);
  })

  /** Draft 3 contextual Smart Replies (`concise`, `professional`, `friendly`) via parallel FPT AI Factory + Workers AI. */
  .post("/api/messages/:id/smart-reply", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const body = await readOptionalJson(c, SmartReplyRequestSchema);

    const actor = actorOf(c);
    const ws = await ensureWorkspaceForActor(c.env.DB, actor);
    await assertDailyQuota(c.env, ws.id, actor, "ai_requests", 1);
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id, {
      allowHostFallback: isDataPlaneOwner(c.env, actor),
    });
    const detail = await getMessageDetail(c.env.DB, id);
    if (!detail) throw notFound("Message not found");

    const plainText = await readMessagePlainText(
      c.env.MAIL_BUCKET,
      detail.parsedR2Key,
      detail.preview,
    );
    if (!plainText) {
      throw new AppError(400, "NOTHING_TO_REPLY", "This message has no readable text.");
    }

    const outcome = await generateSmartReplyOptions(c.env, cfg, {
      subject: detail.subject,
      sender: detail.replyTo || detail.headerFrom || detail.envelopeFrom,
      recipientAlias: detail.aliasAddress,
      body: plainText,
      lang: body.lang,
      instruction: body.instruction,
    });
    await incrementWorkspaceAiUsage(c.env.DB, ws.id, 1);
    return c.json(outcome);
  });
