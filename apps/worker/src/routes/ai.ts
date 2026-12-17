import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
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
import { AppError, forbidden, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { actorOf, readJson } from "./_helpers";

const IdParam = z.object({ id: z.string().min(1) });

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
    const status = await updateWorkspaceAiConfig(c.env, ws.id, body);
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
      if (!c.env.AI) {
        return {
          ok: false,
          configured: false,
          model: WORKERS_AI_CHAT_MODEL,
          latencyMs: 0,
          detail: "Workers AI binding is not attached.",
        };
      }
      try {
        const res = (await c.env.AI.run(WORKERS_AI_CHAT_MODEL, {
          messages: [
            { role: "system", content: "Reply with the single word OK." },
            { role: "user", content: "ping" },
          ],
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
    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const { decision } = await analyzeAndPersistMessageDecision(c.env, id, ws.id);
    return c.json({ messageId: id, decision });
  })

  /** Summarize a single message or full conversation thread via parallel FPT AI Factory + Workers AI. */
  .post("/api/messages/:id/summarize", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const rawText = await c.req.text();
    const body = SummarizeRequestSchema.parse(rawText.trim() ? JSON.parse(rawText) : {});

    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id);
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
    return c.json(outcome);
  })

  /** Draft 3 contextual Smart Replies (`concise`, `professional`, `friendly`) via parallel FPT AI Factory + Workers AI. */
  .post("/api/messages/:id/smart-reply", async (c) => {
    const { id } = IdParam.parse({ id: c.req.param("id") });
    const rawText = await c.req.text();
    const body = SmartReplyRequestSchema.parse(rawText.trim() ? JSON.parse(rawText) : {});

    const ws = await ensureWorkspaceForActor(c.env.DB, actorOf(c));
    const cfg = await resolveWorkspaceAiConfig(c.env, ws.id);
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
    return c.json(outcome);
  });
