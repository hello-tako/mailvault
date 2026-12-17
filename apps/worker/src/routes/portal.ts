import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { getAliasById } from "../db/aliases";
import { findGrantByToken, portalCandidates, touchGrant } from "../db/portal";
import { isDevelopment } from "../env";
import { log } from "../lib/logging";
import { AppError, rateLimited } from "../lib/errors";
import { PORTAL_WINDOW_MINUTES, pickPortalCode } from "../portal/code";
import { portalPage } from "../portal/page";

/**
 * The customer code portal.
 *
 * Mounted outside `/api/*`, so it never passes the Access gate that protects the mailbox — and
 * it must never be given a path that starts with `/api`, because that gate is what keeps a
 * stranger out of somebody else's mail. The token in the URL is the whole credential: 192 bits,
 * stored only as a hash, scoped to one alias, dead after its expiry or its view cap.
 *
 * What it can say: the newest verified code for that alias, how old it is, and the address it
 * arrived at. What it can never say: a subject, a body, an attachment, a link, a list of
 * messages, or anything about a different address.
 */

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,64}$/;

/** Best-effort per-isolate throttle. Bounded so distributed IPs never exhaust isolate heap. */
const WINDOW_MS = 60_000;
const MAX_PAGE_VIEWS_PER_IP = 240;
const MAX_BAD_TOKENS_PER_IP = 40;
const MAX_CODE_POLLS_PER_IP = 240;
const MAX_TRACKED_IPS = 4096;
const hits = new Map<string, { window: number; pages: number; bad: number; polls: number }>();

function pruneHits(now: number): void {
  if (hits.size <= MAX_TRACKED_IPS) return;
  for (const [key, entry] of hits) {
    if (now - entry.window > WINDOW_MS) hits.delete(key);
  }
  while (hits.size > MAX_TRACKED_IPS) {
    const oldest = hits.keys().next().value;
    if (oldest === undefined) break;
    hits.delete(oldest);
  }
}

function count(ip: string, kind: "pages" | "bad" | "polls", max: number): void {
  const now = Date.now();
  pruneHits(now);
  const entry = hits.get(ip) ?? { window: now, pages: 0, bad: 0, polls: 0 };
  if (now - entry.window > WINDOW_MS) {
    entry.window = now;
    entry.pages = 0;
    entry.bad = 0;
    entry.polls = 0;
  }
  entry[kind] += 1;
  hits.set(ip, entry);
  if (entry[kind] > max) throw rateLimited();
}

const VIEW_SESSION_TTL_MS = 30 * 60_000;
let devEphemeralSecret: string | null = null;

async function deriveTicketHmacKey(env: AppEnv["Bindings"]): Promise<CryptoKey> {
  const rawSecret =
    env.PORTAL_TICKET_SECRET?.trim() ||
    env.ENCRYPTION_MASTER_KEY?.trim() ||
    env.VAPID_PRIVATE_KEY?.trim() ||
    "";
  let secret = rawSecret;
  if (!secret) {
    if (!isDevelopment(env)) {
      throw new AppError(503, "PORTAL_UNCONFIGURED", "Portal view-ticket secret is not configured.");
    }
    if (!devEphemeralSecret) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      devEphemeralSecret = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    secret = devEphemeralSecret;
  }
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("mailvault-portal-ticket-v1"),
      info: new TextEncoder().encode("portal:view-ticket"),
    },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

async function signViewTicket(env: AppEnv["Bindings"], grantId: string, expMs: number): Promise<string> {
  const payload = `${grantId}.${expMs}`;
  const key = await deriveTicketHmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${expMs}.${hex}`;
}

async function verifyViewTicket(
  env: AppEnv["Bindings"],
  grantId: string,
  ticket: string | undefined,
): Promise<boolean> {
  if (!ticket) return false;
  const dot = ticket.indexOf(".");
  if (dot <= 0) return false;
  const expMs = Number(ticket.slice(0, dot));
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
  const expected = await signViewTicket(env, grantId, expMs);
  if (expected.length !== ticket.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ ticket.charCodeAt(i);
  }
  return diff === 0;
}

const NO_STORE = {
  "Cache-Control": "no-store, max-age=0",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

/** The page inlines its own script because it has no build step; nothing else is allowed to load. */
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip") ?? headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

async function resolve(
  c: { env: AppEnv["Bindings"] },
  token: string,
  allowAtViewCap = false,
  preloadedGrant?: Awaited<ReturnType<typeof findGrantByToken>>,
) {
  const grant = preloadedGrant !== undefined ? preloadedGrant : await findGrantByToken(c.env.DB, token);
  if (!grant || grant.revokedAt) return { state: "invalid" as const };
  if (Date.parse(grant.expiresAt) <= Date.now()) return { state: "expired" as const, grant };
  if (
    grant.maxViews !== null &&
    (allowAtViewCap ? grant.views > grant.maxViews : grant.views >= grant.maxViews)
  ) {
    return { state: "spent" as const, grant };
  }
  const alias = await getAliasById(c.env.DB, grant.aliasId);
  if (!alias) return { state: "invalid" as const };
  return { state: "open" as const, grant, aliasId: grant.aliasId, alias: alias.address };
}

/**
 * A link nobody issued and a link the owner killed answer the same way, so a lost token cannot
 * be told apart from a withdrawn one. Expiry and exhaustion are different: the customer needs
 * to know to ask for a new link, and the seller already knows which of the two happened.
 */
function statusFor(state: "invalid" | "expired" | "spent"): 403 | 404 | 410 {
  return state === "expired" ? 410 : state === "spent" ? 403 : 404;
}

export const portalRoute = new Hono<AppEnv>()
  .get("/c/:token", async (c) => {
    const token = c.req.param("token") ?? "";
    const ip = clientIp(c.req.raw.headers);
    const lang = c.req.query("lang") ?? "vi";
    if (!TOKEN_SHAPE.test(token)) {
      count(ip, "bad", MAX_BAD_TOKENS_PER_IP);
      return c.html(
        portalPage({ token: "", lang, expiresAt: null, initialState: "invalid" }),
        404,
        { ...NO_STORE, "Content-Security-Policy": PAGE_CSP },
      );
    }
    count(ip, "pages", MAX_PAGE_VIEWS_PER_IP);

    const found = await resolve(c, token);
    if (found.state !== "open") {
      if (found.state === "invalid") count(ip, "bad", MAX_BAD_TOKENS_PER_IP);
      log.warn("portal_page_denied", { state: found.state });
      return c.html(
        portalPage({ token: "", lang, expiresAt: null, initialState: found.state }),
        statusFor(found.state),
        { ...NO_STORE, "Content-Security-Policy": PAGE_CSP },
      );
    }

    // Atomically consume 1 view and mint a viewer session ticket so the customer's page can
    // poll `/code` even when this open just reached `views === maxViews` (e.g. `maxViews: 1`).
    const consumed = await touchGrant(c.env.DB, found.grant.id);
    if (!consumed) {
      return c.html(
        portalPage({ token: "", lang, expiresAt: null, initialState: "spent" }),
        403,
        { ...NO_STORE, "Content-Security-Policy": PAGE_CSP },
      );
    }
    const ticketExp = Math.min(Date.parse(found.grant.expiresAt), Date.now() + VIEW_SESSION_TTL_MS);
    const viewTicket = await signViewTicket(c.env, found.grant.id, ticketExp);
    log.info("portal_page_viewed", { grantId: found.grant.id });
    return c.html(
      portalPage({ token, lang, expiresAt: found.grant.expiresAt, viewTicket }),
      200,
      { ...NO_STORE, "Content-Security-Policy": PAGE_CSP },
    );
  })

  .get("/c/:token/code", async (c) => {
    const token = c.req.param("token") ?? "";
    const ip = clientIp(c.req.raw.headers);
    if (!TOKEN_SHAPE.test(token)) {
      count(ip, "bad", MAX_BAD_TOKENS_PER_IP);
      return c.json({ state: "invalid" }, { status: 404, headers: { ...NO_STORE } });
    }
    count(ip, "polls", MAX_CODE_POLLS_PER_IP);

    const rawGrant = await findGrantByToken(c.env.DB, token);
    if (!rawGrant || rawGrant.revokedAt) {
      count(ip, "bad", MAX_BAD_TOKENS_PER_IP);
      return c.json({ state: "invalid" }, { status: 404, headers: { ...NO_STORE } });
    }
    const hasTicket = await verifyViewTicket(c.env, rawGrant.id, c.req.header("x-portal-view"));
    const found = await resolve(c, token, hasTicket, rawGrant);
    if (found.state !== "open") {
      return c.json({ state: found.state }, { status: statusFor(found.state), headers: { ...NO_STORE } });
    }
    // Direct `/code` callers without a valid viewer ticket must always consume 1 view on
    // view-capped grants so multi-view grants cannot be polled infinitely at `views === 1`.
    if (!hasTicket && found.grant.maxViews !== null) {
      const consumed = await touchGrant(c.env.DB, found.grant.id);
      if (!consumed) {
        return c.json({ state: "spent" }, { status: 403, headers: { ...NO_STORE } });
      }
    }

    const now = new Date();
    const since = new Date(now.getTime() - PORTAL_WINDOW_MINUTES * 60_000).toISOString();
    const candidates = await portalCandidates(c.env.DB, found.aliasId, since);
    const picked = pickPortalCode(candidates, now);

    if (!picked) {
      return c.json({ state: "waiting", alias: found.alias, windowMinutes: PORTAL_WINDOW_MINUTES }, { headers: { ...NO_STORE } });
    }
    // The code itself is never logged; the grant and the age are enough to answer "why was it
    // empty" without putting a live credential into a log line.
    log.info("portal_code_served", { grantId: found.grant.id, ageSeconds: picked.ageSeconds });
    return c.json(
      { state: "code", code: picked.code, kind: picked.kind, ageSeconds: picked.ageSeconds, alias: found.alias },
      { headers: { ...NO_STORE } },
    );
  });
