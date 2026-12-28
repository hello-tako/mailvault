import { z } from "zod";
import type { LedgerPeriod } from "@mailvault/shared";
import type { Env } from "../env";
import { getSetting, setSetting } from "../db/settings";
import { log } from "../lib/logging";
import { stripHtmlToText } from "../mail/preview";
import { applyAiReading } from "./store";
import { toMinor } from "./extract";

/**
 * Workers AI fallback for the ledger: only for messages the rules recognised as money mail
 * but could not price. Small model, short prompt, short answer, a few per hour and a hard
 * daily cap, so it stays a rounding error on the free 10k-neuron allowance.
 */
export const LEDGER_AI_MODEL = "@cf/meta/llama-3.2-3b-instruct";
export const LEDGER_AI_PER_RUN = 4;
export const LEDGER_AI_DAILY_CAP = 40;
const MAX_ATTEMPTS = 2;

const Reading = z.object({
  amount: z.union([z.number(), z.string()]).nullable().optional(),
  currency: z.string().nullable().optional(),
  merchant: z.string().nullable().optional(),
  period: z.string().nullable().optional(),
});

const CURRENCIES = new Set(["USD", "EUR", "GBP", "JPY", "VND", "SGD", "AUD", "CAD", "KRW", "IDR", "THB", "CNY", "TWD", "HKD"]);

/** Parse the model's JSON answer. Anything off-shape reads as "no amount". */
export function parseAiReading(
  raw: string,
): { amountMinor: number; currency: string; merchant: string | null; period: LedgerPeriod | null } | null {
  const json = /\{[\s\S]*\}/.exec(raw)?.[0];
  if (!json) return null;
  let parsed: z.infer<typeof Reading>;
  try {
    parsed = Reading.parse(JSON.parse(json));
  } catch {
    return null;
  }
  const currency = (parsed.currency ?? "").trim().toUpperCase().replace("YEN", "JPY").replace("Đ", "VND");
  if (!CURRENCIES.has(currency)) return null;
  const amount =
    typeof parsed.amount === "number" ? parsed.amount : Number(String(parsed.amount ?? "").replace(/[^\d.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e10) return null;
  const p = (parsed.period ?? "").toLowerCase();
  const period: LedgerPeriod | null = p.startsWith("month") ? "monthly" : p.startsWith("year") || p.startsWith("annual") ? "yearly" : p.startsWith("week") ? "weekly" : null;
  const merchant = parsed.merchant?.trim().slice(0, 60) || null;
  return { amountMinor: toMinor(amount, currency), currency, merchant, period };
}

const SYSTEM =
  "You read one email (Vietnamese, Japanese or English) and return ONLY a JSON object " +
  '{"amount": number|null, "currency": "ISO 4217 code"|null, "merchant": string|null, "period": "monthly"|"yearly"|"weekly"|null}. ' +
  "amount is the total actually charged or due (not a discount, not a points balance). " +
  "Use null when the email does not state a charge. No prose.";

async function messageText(env: Env, messageId: string): Promise<{ subject: string; text: string } | null> {
  const row = await env.DB.prepare(`SELECT subject, parsed_r2_key, preview FROM messages WHERE id = ?1`)
    .bind(messageId)
    .first<{ subject: string | null; parsed_r2_key: string | null; preview: string | null }>();
  if (!row) return null;
  let text = row.preview ?? "";
  if (row.parsed_r2_key) {
    const obj = await env.MAIL_BUCKET.get(row.parsed_r2_key);
    if (obj) {
      const parsed = await obj.json<{ text?: string | null; html?: string | null }>().catch(() => null);
      if (parsed) text = parsed.text?.trim() ? parsed.text : stripHtmlToText(parsed.html ?? "");
    }
  }
  return { subject: row.subject ?? "", text: text.replace(/\s+/g, " ").slice(0, 2400) };
}

export interface AiSweepResult {
  read: number;
  priced: number;
  skipped?: "no-binding" | "disabled" | "daily-cap";
}

export async function sweepLedgerCandidates(env: Env, now = new Date()): Promise<AiSweepResult> {
  if (!env.AI) return { read: 0, priced: 0, skipped: "no-binding" };
  if ((await getSetting(env.DB, "ledgerAi")) === "off") return { read: 0, priced: 0, skipped: "disabled" };
  const day = now.toISOString().slice(0, 10);
  const usage = (await getSetting(env.DB, "ledgerAiUsage")) ?? "";
  const usedToday = usage.startsWith(`${day}:`) ? Number(usage.split(":")[1]) || 0 : 0;
  const budget = Math.min(LEDGER_AI_PER_RUN, LEDGER_AI_DAILY_CAP - usedToday);
  if (budget <= 0) return { read: 0, priced: 0, skipped: "daily-cap" };

  const { results } = await env.DB.prepare(
    `SELECT message_id, attempts FROM ledger_candidates ORDER BY enqueued_at ASC LIMIT ?1`,
  )
    .bind(budget)
    .all<{ message_id: string; attempts: number }>();
  let read = 0;
  let priced = 0;
  for (const c of results ?? []) {
    const msg = await messageText(env, c.message_id);
    let done = !msg;
    if (msg) {
      read += 1;
      try {
        const out = (await env.AI.run(LEDGER_AI_MODEL as Parameters<Ai["run"]>[0], {
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: `Subject: ${msg.subject}\n\n${msg.text}` },
          ],
          max_tokens: 120,
          temperature: 0,
        } as Parameters<Ai["run"]>[1])) as { response?: unknown };
        const text = typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? "");
        const reading = parseAiReading(text);
        if (reading && (await applyAiReading(env.DB, c.message_id, reading))) priced += 1;
        done = true;
      } catch (err) {
        log.warn("ledger_ai_failed", { messageId: c.message_id, error: err instanceof Error ? err.message : "error" });
        done = Number(c.attempts) + 1 >= MAX_ATTEMPTS;
      }
    }
    if (done) {
      await env.DB.prepare(`DELETE FROM ledger_candidates WHERE message_id = ?1`).bind(c.message_id).run();
    } else {
      await env.DB.prepare(`UPDATE ledger_candidates SET attempts = attempts + 1 WHERE message_id = ?1`)
        .bind(c.message_id)
        .run();
    }
  }
  if (read > 0) await setSetting(env.DB, "ledgerAiUsage", `${day}:${usedToday + read}`);
  return { read, priced };
}
