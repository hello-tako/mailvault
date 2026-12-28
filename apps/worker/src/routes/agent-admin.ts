/**
 * Owner side of the agent & QA inbox — `/api/agent-inbox/*`, behind the normal session/Access
 * gate and CSRF guard like every other owner route. Creates and revokes keys (the token is
 * returned once), manages webhooks, decides send requests, and releases quarantined mail.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { AppError, badRequest, notFound } from "../lib/errors";
import { log } from "../lib/logging";
import { nowIso } from "../lib/util";
import { actorOf, readJson } from "./_helpers";
import {
  AGENT_LIMITS,
  AGENT_SCOPES,
  countActiveKeys,
  createAgentKey,
  listAgentKeys,
  revokeAgentKey,
} from "../agent/keys";
import {
  WEBHOOK_EVENTS,
  WEBHOOK_LIMITS,
  checkWebhookUrl,
  createWebhook,
  deleteWebhook,
  listWebhooks,
  recentDeliveries,
  sendTestEvent,
  setWebhookEnabled,
} from "../agent/webhooks";
import { approveSendRequest, getSendRequest, listSendRequests, rejectSendRequest, type SendRequestStatus } from "../agent/approvals";
import { expireNamespace, getNamespace, listNamespaces } from "../agent/namespaces";
import { onSendRequestDecided } from "../agent/pipeline";

const CreateKey = z.object({
  label: z.string().trim().min(1).max(60),
  scopes: z.array(z.enum(AGENT_SCOPES)).min(1).max(AGENT_SCOPES.length),
  aliasIds: z.array(z.string().min(1).max(64)).min(1).max(AGENT_LIMITS.maxAliasesPerKey),
  ratePerMin: z.number().int().min(1).max(AGENT_LIMITS.maxRatePerMin).optional(),
  dailySendLimit: z.number().int().min(0).max(AGENT_LIMITS.maxDailySends).optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

const CreateHook = z.object({
  label: z.string().trim().min(1).max(60),
  url: z.string().trim().min(8).max(500),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).default(["message.received"]),
  aliasIds: z.array(z.string().min(1).max(64)).max(50).default([]),
});

const StatusQuery = z.enum(["PENDING", "APPROVED", "SENT", "FAILED", "REJECTED", "EXPIRED", "CANCELLED", "ALL"]);

async function assertAliases(db: D1Database, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const unique = [...new Set(ids)];
  const { results } = await db
    .prepare(`SELECT id FROM aliases WHERE id IN (${unique.map((_, i) => `?${i + 1}`).join(", ")})`)
    .bind(...unique)
    .all<{ id: string }>();
  if ((results ?? []).length !== unique.length) throw badRequest("One or more aliases do not exist.");
}

function origin(c: { req: { url: string }; env: AppEnv["Bindings"] }): string {
  return (c.env.APP_ORIGIN || new URL(c.req.url).origin).replace(/\/+$/, "");
}

export const agentAdminRoute = new Hono<AppEnv>()
  .get("/api/agent-inbox/overview", async (c) => {
    const db = c.env.DB;
    const [keys, webhooks, namespaces, pending, recent, quarantine] = await Promise.all([
      listAgentKeys(db),
      listWebhooks(db),
      listNamespaces(db, { activeOnly: true, limit: 20 }),
      listSendRequests(db, { status: "PENDING", limit: 50 }),
      listSendRequests(db, { status: "ALL", limit: 10 }),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM agent_message_safety s JOIN messages m ON m.id = s.message_id
            WHERE s.quarantined = 1 AND s.released_at IS NULL AND m.trashed_at IS NULL`,
        )
        .first<{ n: number }>(),
    ]);
    const base = origin(c);
    return c.json({
      endpoints: { rest: `${base}/api/agent/v1`, mcp: `${base}/api/agent/v1/mcp` },
      keys,
      webhooks,
      namespaces,
      pending,
      recent: recent.filter((r) => r.status !== "PENDING"),
      quarantinedCount: Number(quarantine?.n ?? 0),
      limits: { maxKeys: AGENT_LIMITS.maxKeys, maxWebhooks: WEBHOOK_LIMITS.maxHooks },
    });
  })

  .post("/api/agent-inbox/keys", async (c) => {
    const b = await readJson(c, CreateKey);
    await assertAliases(c.env.DB, b.aliasIds);
    if ((await countActiveKeys(c.env.DB)) >= AGENT_LIMITS.maxKeys) {
      throw new AppError(409, "KEY_LIMIT", `At most ${AGENT_LIMITS.maxKeys} active keys.`);
    }
    const { token, id } = await createAgentKey(c.env.DB, {
      label: b.label,
      scopes: b.scopes,
      aliasIds: b.aliasIds,
      ...(b.ratePerMin ? { ratePerMin: b.ratePerMin } : {}),
      ...(b.dailySendLimit !== undefined ? { dailySendLimit: b.dailySendLimit } : {}),
      expiresAt: b.expiresInDays ? new Date(Date.now() + b.expiresInDays * 86_400_000).toISOString() : null,
      createdBy: actorOf(c)?.email ?? null,
    });
    log.info("agent_key_created", { id, scopes: b.scopes.join(","), aliases: b.aliasIds.length });
    const key = (await listAgentKeys(c.env.DB)).find((k) => k.id === id)!;
    // The only time the token ever leaves the Worker.
    return c.json({ key, token }, 201);
  })

  .delete("/api/agent-inbox/keys/:id", async (c) => {
    if (!(await revokeAgentKey(c.env.DB, c.req.param("id")))) throw notFound("Key not found or already revoked");
    log.info("agent_key_revoked", { id: c.req.param("id") });
    return c.json({ ok: true });
  })

  .post("/api/agent-inbox/webhooks", async (c) => {
    const b = await readJson(c, CreateHook);
    const urlProblem = checkWebhookUrl(b.url, c.env);
    if (urlProblem) throw badRequest(urlProblem);
    await assertAliases(c.env.DB, b.aliasIds);
    if ((await listWebhooks(c.env.DB)).length >= WEBHOOK_LIMITS.maxHooks) {
      throw new AppError(409, "WEBHOOK_LIMIT", `At most ${WEBHOOK_LIMITS.maxHooks} webhooks.`);
    }
    const { hook, secret } = await createWebhook(c.env, { ...b, createdBy: actorOf(c)?.email ?? null });
    log.info("agent_webhook_created", { id: hook.id });
    return c.json({ webhook: hook, secret }, 201);
  })

  .patch("/api/agent-inbox/webhooks/:id", async (c) => {
    const b = await readJson(c, z.object({ enabled: z.boolean() }));
    if (!(await setWebhookEnabled(c.env.DB, c.req.param("id"), b.enabled))) throw notFound("Webhook not found");
    return c.json({ ok: true });
  })

  .delete("/api/agent-inbox/webhooks/:id", async (c) => {
    if (!(await deleteWebhook(c.env.DB, c.req.param("id")))) throw notFound("Webhook not found");
    return c.json({ ok: true });
  })

  .post("/api/agent-inbox/webhooks/:id/test", async (c) => {
    const id = c.req.param("id");
    if (!(await listWebhooks(c.env.DB)).some((h) => h.id === id)) throw notFound("Webhook not found");
    const result = await sendTestEvent(c.env, id);
    return c.json({ result, deliveries: await recentDeliveries(c.env.DB, id, 5) });
  })

  .get("/api/agent-inbox/webhooks/:id/deliveries", async (c) =>
    c.json({ items: await recentDeliveries(c.env.DB, c.req.param("id"), 20) }),
  )

  .get("/api/agent-inbox/send-requests", async (c) => {
    const status = StatusQuery.safeParse(c.req.query("status") ?? "PENDING");
    if (!status.success) throw badRequest("Unknown status");
    return c.json({ items: await listSendRequests(c.env.DB, { status: status.data as SendRequestStatus | "ALL" }) });
  })

  .post("/api/agent-inbox/send-requests/:id/approve", async (c) => {
    const id = c.req.param("id");
    const decided = await approveSendRequest(c.env, id, actorOf(c)?.email ?? "owner");
    if (!decided) {
      const cur = await getSendRequest(c.env.DB, id);
      if (!cur) throw notFound("Send request not found");
      throw new AppError(409, "NOT_PENDING", `This request is already ${cur.status.toLowerCase()}.`);
    }
    log.info("agent_send_request_approved", { id, status: decided.status });
    c.executionCtx.waitUntil(onSendRequestDecided(c.env, decided).catch(() => undefined));
    return c.json({ request: decided });
  })

  .post("/api/agent-inbox/send-requests/:id/reject", async (c) => {
    const id = c.req.param("id");
    if (!(await rejectSendRequest(c.env.DB, id, actorOf(c)?.email ?? "owner"))) {
      const cur = await getSendRequest(c.env.DB, id);
      if (!cur) throw notFound("Send request not found");
      throw new AppError(409, "NOT_PENDING", `This request is already ${cur.status.toLowerCase()}.`);
    }
    const decided = (await getSendRequest(c.env.DB, id))!;
    log.info("agent_send_request_rejected", { id });
    c.executionCtx.waitUntil(onSendRequestDecided(c.env, decided).catch(() => undefined));
    return c.json({ request: decided });
  })

  .delete("/api/agent-inbox/namespaces/:id", async (c) => {
    const ns = await getNamespace(c.env.DB, c.req.param("id"));
    if (!ns) throw notFound("Namespace not found");
    return c.json({ ok: true, trashed: await expireNamespace(c.env.DB, ns) });
  })

  .get("/api/agent-inbox/quarantine", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT s.message_id, s.risk, s.score, s.reasons_json, s.computed_at, m.subject, m.header_from, m.envelope_from, m.received_at, a.address AS alias
         FROM agent_message_safety s JOIN messages m ON m.id = s.message_id LEFT JOIN aliases a ON a.id = m.alias_id
        WHERE s.quarantined = 1 AND s.released_at IS NULL AND m.trashed_at IS NULL
        ORDER BY m.received_at DESC LIMIT 50`,
    ).all<Record<string, unknown>>();
    return c.json({
      items: (results ?? []).map((r) => ({
        messageId: r.message_id,
        risk: r.risk,
        score: r.score,
        reasons: JSON.parse(String(r.reasons_json ?? "[]")) as string[],
        subject: r.subject,
        from: r.header_from ?? r.envelope_from,
        alias: r.alias,
        receivedAt: r.received_at,
      })),
    });
  })

  .get("/api/agent-inbox/safety/:messageId", async (c) => {
    const r = await c.env.DB.prepare(
      `SELECT risk, score, quarantined, reasons_json, hidden_chars, released_at FROM agent_message_safety WHERE message_id = ?1`,
    )
      .bind(c.req.param("messageId"))
      .first<{ risk: string; score: number; quarantined: number; reasons_json: string; hidden_chars: number; released_at: string | null }>();
    if (!r) return c.json({ verdict: null });
    return c.json({
      verdict: {
        risk: r.risk,
        score: r.score,
        quarantined: Boolean(r.quarantined) && !r.released_at,
        released: Boolean(r.released_at),
        reasons: JSON.parse(r.reasons_json) as string[],
        hiddenChars: r.hidden_chars,
      },
    });
  })

  .post("/api/agent-inbox/quarantine/:messageId/release", async (c) => {
    const res = await c.env.DB.prepare(
      `UPDATE agent_message_safety SET released_at = ?2, released_by = ?3 WHERE message_id = ?1 AND quarantined = 1 AND released_at IS NULL`,
    )
      .bind(c.req.param("messageId"), nowIso(), actorOf(c)?.email ?? "owner")
      .run();
    if (Number(res.meta.changes ?? 0) === 0) throw notFound("No quarantined message with that id");
    return c.json({ ok: true });
  });
