import { Hono } from "hono";
import { z } from "zod";
import { AliasStatus, type LedgerOverview } from "@mailvault/shared";
import type { AppEnv } from "../app-env";
import { getAliasById, setAliasStatus } from "../db/aliases";
import { notFound } from "../lib/errors";
import { localDay } from "../lib/quiet-hours";
import {
  composeBriefing,
  getBriefingSettings,
  getDigest,
  markDigestSeen,
  saveBriefingSettings,
  saveDigest,
} from "../ledger/briefing";
import {
  correctEntry,
  countPendingAi,
  dismissEntry,
  getSubscription,
  listEntries,
  listSubscriptions,
  monthlySeries,
  monthWindow,
  setSubscriptionStatus,
  spendByMerchant,
  takeNotice,
  totalsByCurrency,
} from "../ledger/store";
import { asApiError, parseQuery, readJson } from "./_helpers";

const Tz = z.coerce.number().int().min(-840).max(840);

const OverviewQuery = z.object({
  month: z
    .string()
    .regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
    .optional(),
  tz: Tz.optional(),
});

const IdParam = z.object({ id: z.string().min(1).max(64) });

const EntryPatch = z
  .object({
    dismiss: z.literal(true).optional(),
    amountMinor: z.number().int().min(0).max(1e12).nullable().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable()
      .optional(),
    merchant: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const SubPatch = z.object({ status: z.enum(["trial", "active", "cancelled"]) }).strict();
const CancelBody = z.object({ burnAlias: z.boolean().default(false), tz: Tz.optional() }).strict();

const SettingsBody = z
  .object({
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    tzOffsetMin: Tz,
    lang: z.enum(["vi", "ja", "en"]),
    push: z.boolean(),
    email: z.boolean(),
  })
  .strict();

function today(tz: number): string {
  return localDay(new Date(), tz);
}

/** Receipts & subscriptions ledger + daily briefing (M4). Owner mailbox only. */
export const ledgerRoute = new Hono<AppEnv>()
  .get("/api/ledger", async (c) => {
    try {
      const q = parseQuery(c, OverviewQuery);
      const settings = await getBriefingSettings(c.env.DB);
      const tz = q.tz ?? settings.tzOffsetMin;
      const month = q.month ?? today(tz).slice(0, 7);
      const w = monthWindow(month, tz);
      const [merchants, entries, subscriptions, series, pendingAi] = await Promise.all([
        spendByMerchant(c.env.DB, w.fromIso, w.toIso),
        listEntries(c.env.DB, { fromIso: w.fromIso, toIso: w.toIso, limit: 200 }),
        listSubscriptions(c.env.DB, today(tz)),
        monthlySeries(c.env.DB, month, tz, 6),
        countPendingAi(c.env.DB),
      ]);
      const body: LedgerOverview = {
        month,
        totals: totalsByCurrency(merchants),
        merchants,
        series,
        entries,
        subscriptions,
        pendingAi,
      };
      return c.json(body);
    } catch (err) {
      throw asApiError(err);
    }
  })
  .patch("/api/ledger/entries/:id", async (c) => {
    try {
      const { id } = IdParam.parse({ id: c.req.param("id") });
      const body = await readJson(c, EntryPatch);
      const ok = body.dismiss
        ? await dismissEntry(c.env.DB, id)
        : await correctEntry(c.env.DB, id, {
            ...(body.amountMinor !== undefined ? { amountMinor: body.amountMinor } : {}),
            ...(body.currency !== undefined ? { currency: body.currency } : {}),
            ...(body.merchant !== undefined ? { merchant: body.merchant } : {}),
          });
      if (!ok) throw notFound("Ledger entry not found");
      return c.json({ ok: true });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .patch("/api/ledger/subscriptions/:id", async (c) => {
    try {
      const { id } = IdParam.parse({ id: c.req.param("id") });
      const body = await readJson(c, SubPatch);
      if (!(await setSubscriptionStatus(c.env.DB, id, body.status))) throw notFound("Subscription not found");
      const settings = await getBriefingSettings(c.env.DB);
      return c.json(await getSubscription(c.env.DB, id, today(settings.tzOffsetMin)));
    } catch (err) {
      throw asApiError(err);
    }
  })
  /**
   * "Cancelled it — burn the alias." Marks the subscription cancelled and, when asked, turns
   * the alias off so a merchant that keeps mailing (or keeps the address on a list) bounces.
   * Disabling is reversible from the alias page; deleting is not offered here.
   */
  .post("/api/ledger/subscriptions/:id/cancel", async (c) => {
    try {
      const { id } = IdParam.parse({ id: c.req.param("id") });
      const body = await readJson(c, CancelBody);
      const settings = await getBriefingSettings(c.env.DB);
      const day = today(body.tz ?? settings.tzOffsetMin);
      const before = await getSubscription(c.env.DB, id, day);
      if (!before) throw notFound("Subscription not found");
      await setSubscriptionStatus(c.env.DB, id, "cancelled");
      let aliasBurned = false;
      let sharedWith = 0;
      if (before.aliasId) {
        const others = await c.env.DB.prepare(
          `SELECT COUNT(*) AS n FROM ledger_subscriptions WHERE alias_id = ?1 AND id != ?2 AND status != 'cancelled'`,
        )
          .bind(before.aliasId, id)
          .first<{ n: number }>();
        sharedWith = Number(others?.n ?? 0);
        if (body.burnAlias && (await getAliasById(c.env.DB, before.aliasId))) {
          await setAliasStatus(c.env.DB, before.aliasId, AliasStatus.Disabled);
          aliasBurned = true;
        }
      }
      return c.json({ subscription: await getSubscription(c.env.DB, id, day), aliasBurned, sharedWith });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .get("/api/briefing", async (c) => {
    try {
      const settings = await getBriefingSettings(c.env.DB);
      const day = today(settings.tzOffsetMin);
      return c.json({ settings, digest: await getDigest(c.env.DB, day) });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .post("/api/briefing/generate", async (c) => {
    try {
      const settings = await getBriefingSettings(c.env.DB);
      const digest = await composeBriefing(c.env.DB, settings);
      await saveDigest(c.env.DB, digest);
      return c.json({ settings, digest });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .post("/api/briefing/seen", async (c) => {
    try {
      const settings = await getBriefingSettings(c.env.DB);
      await markDigestSeen(c.env.DB, today(settings.tzOffsetMin));
      return c.json({ ok: true });
    } catch (err) {
      throw asApiError(err);
    }
  })
  .get("/api/briefing/settings", async (c) => {
    try {
      return c.json(await getBriefingSettings(c.env.DB));
    } catch (err) {
      throw asApiError(err);
    }
  })
  .put("/api/briefing/settings", async (c) => {
    try {
      const body = await readJson(c, SettingsBody);
      await saveBriefingSettings(c.env.DB, body);
      return c.json(await getBriefingSettings(c.env.DB));
    } catch (err) {
      throw asApiError(err);
    }
  })
  /**
   * What the last payload-free push was about. The service worker calls this after a push;
   * an empty answer means "new mail", as before.
   */
  .post("/api/notices/take", async (c) => {
    try {
      return c.json({ notice: await takeNotice(c.env.DB, 15) });
    } catch (err) {
      throw asApiError(err);
    }
  });
