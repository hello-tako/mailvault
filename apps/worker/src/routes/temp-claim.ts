import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { tempClaimEnabled, verifyTempClaim } from "../lib/temp-claim";

/**
 * POST /api/saas/temp-claim  { ticket }  (public; see PUBLIC_API_PATHS)
 * The sign-up page calls this for `/register?src=temp&claim=…` links from MailVault Temp.
 * Off (`{ enabled: false }`) unless TEMP_CLAIM_SECRET is set to the temp worker's CLAIM_SECRET.
 */
export const tempClaimRoute = new Hono<AppEnv>();

tempClaimRoute.post("/api/saas/temp-claim", async (c) => {
  if (!tempClaimEnabled(c.env.TEMP_CLAIM_SECRET)) return c.json({ enabled: false });
  let ticket: unknown = null;
  try {
    const body = (await c.req.json()) as { ticket?: unknown };
    ticket = body?.ticket;
  } catch {
    /* fall through: malformed */
  }
  const r = await verifyTempClaim(c.env.TEMP_CLAIM_SECRET, typeof ticket === "string" ? ticket : null);
  if (!r.ok) return c.json({ enabled: true, valid: false, reason: r.reason }, 400);
  return c.json({ enabled: true, valid: true, local: r.claim.local, locale: r.claim.locale, expiresAt: r.claim.exp * 1000 });
});
