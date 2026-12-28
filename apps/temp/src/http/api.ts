import type { Env } from "../env";
import { HttpError, errorJson, json, pickLang } from "../errors";
import { addressMaxAgeMs, hardCapSec, isForbiddenPoolDomain, isReservedDomain, isValidDomain, mailvaultUrl, nextUtcMidnight, originAllowed, secret, ttlOptions, utcDay } from "../config";
import { isDev } from "../env";
import { b64urlDecode, b64urlEncode, hex, randomInt, sha256, timingSafeEqual } from "../crypto";
import { type ParsedToken, bearerFrom, mintToken, parseToken, replaceFrom, tokenHash } from "../token";
import { generateAddress, verifyAddress } from "../ingest/address";
import { WS_CLOSE, type Mode, type ServerFrame } from "../inbox/protocol";
import { signClaimTicket } from "../claim";
import { dailyCapHit, ipHash, rateLimit, verifyTurnstile } from "../guard/guards";
import { getBans, getControl, getDomains, meter, pendingCounters, uniqueDomains } from "../state";
import { networkOf } from "../guard/network";
import { isRawP256, importSealPublic } from "../seal";
import { parseSiteQuery } from "../ingest/site";
import { lookupAcceptance, noteRejected } from "../acceptance";
import { RESET_LABEL } from "../budget/mode";

type Ctx = { env: Env; req: Request; url: URL; exec: ExecutionContext; lang: "vi" | "en" | "ja" };

const ip = (req: Request) => req.headers.get("cf-connecting-ip");

/**
 * Browser origin check (strict allowlist, config.ts). A request that carries an Origin must
 * come from the MailVault landing; a request without one (curl with a bearer token) is only
 * accepted where `allowMissing` says so, and never for inbox creation (T1: no keyless API).
 */
function originOk(c: Ctx, allowMissing = true): boolean {
  const o = c.req.headers.get("origin");
  if (!o) return allowMissing;
  return originAllowed(c.env, o);
}

/** CORS headers for an allowed origin (credentials are never used: auth is a bearer token). */
export function corsHeaders(env: Env, req: Request): Record<string, string> {
  const o = req.headers.get("origin");
  if (!o || !originAllowed(env, o)) return { vary: "Origin" };
  return {
    "access-control-allow-origin": o,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, if-none-match, x-mv-lang",
    "access-control-expose-headers": "etag, retry-after, x-mvt-sealed",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

/** WebSocket that carries one error frame then closes: JS can read the close code. */
function wsError(code: string, closeCode: number, extra: { resetAt?: number; retryAfter?: number } = {}): Response {
  const pair = new WebSocketPair();
  const server = pair[1];
  server.accept();
  server.send(JSON.stringify({ t: "error", code, ...extra } satisfies ServerFrame));
  server.close(closeCode, code);
  return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": "mvtemp.v1" } });
}

/**
 * Bearer gate (REVIEW.md H1). A token only names its inbox; before this check, any
 * well-formed token for an invented address woke (and billed) a fresh Durable Object, so a
 * script could burn the 100k/day DO request quota without passing Turnstile. The address
 * HMAC + hour slot is verified here with zero subrequests, before any Durable Object is
 * touched. What is left (replaying one valid token) is rate limited per inbox address: each
 * valid token cost a Turnstile solve, and a per-IP key would trip on mobile CGNAT.
 */
async function tokenGate(c: Ctx, raw: string | null): Promise<{ ok: true; t: ParsedToken } | { ok: false; code: "unauthorized" | "inbox_expired" | "rate_limited" }> {
  const t = parseToken(raw);
  if (!t) return { ok: false, code: "unauthorized" };
  const v = await verifyAddress(secret(c.env, "ADDR_KEY"), t.address, addressMaxAgeMs(c.env));
  if (!v.ok) return { ok: false, code: v.reason === "expired" ? "inbox_expired" : "unauthorized" };
  if (v.address !== t.address) return { ok: false, code: "unauthorized" };
  if (!(await rateLimit(c.env.TEMP_API, `t:${t.address}`))) return { ok: false, code: "rate_limited" };
  return { ok: true, t };
}

function stubFor(env: Env, address: string) {
  return env.TEMP_INBOX.get(env.TEMP_INBOX.idFromName(address));
}

interface Created {
  address: string;
  token: string;
  secret: Uint8Array;
  createdAt: number;
  expiresAt: number;
  hardCapAt: number;
  domains: string[];
}

/** Shared create gate (WS connect + POST /inboxes): mode, Turnstile, rate limits, bans. */
async function createInbox(c: Ctx, turnstile: string | null, ttlParam: string | null, domainParam: string | null, replace: string | null, sealParam: string | null = null): Promise<{ created: Created; mode: Mode }> {
  const { env } = c;
  const control = await getControl(env);
  if (control.killSwitch || control.mode === "RED" || control.mode === "BLACK") {
    throw new HttpError("busy", { resetAt: nextUtcMidnight() });
  }
  // People-only layer (T1), before Turnstile so hosting networks cost no siteverify call.
  const net = networkOf(c.req);
  if (net.datacenter && control.mode !== "GREEN") throw new HttpError("network_blocked");
  if (net.asn !== null && !(await rateLimit(net.datacenter ? env.TEMP_DC : env.TEMP_ASN, `asn:${net.asn}`))) {
    throw new HttpError(net.datacenter ? "network_blocked" : "rate_limited", { retryAfter: 60 });
  }
  if (net.prefix && !(await rateLimit(env.TEMP_NET, `net:${hex(await sha256(net.prefix)).slice(0, 20)}`))) throw new HttpError("rate_limited", { retryAfter: 60 });
  // Sealed Inbox (T3): the browser's public key, validated here so the DO can trust it.
  let sealPub: Uint8Array | null = null;
  if (sealParam) {
    try {
      sealPub = b64urlDecode(sealParam);
      if (!isRawP256(sealPub)) throw new Error("len");
      await importSealPublic(sealPub);
    } catch {
      throw new HttpError("bad_request");
    }
  }
  if (!(await verifyTurnstile(env, turnstile, ip(c.req)))) throw new HttpError("turnstile_failed");
  const iph = await ipHash(env, ip(c.req));
  if ((await getBans(env)).has(iph)) throw new HttpError("forbidden");
  if (!(await rateLimit(env.TEMP_CREATE, `c:${iph}`))) throw new HttpError("rate_limited", { retryAfter: 60 });
  // DAILY_CREATE_CAP only raises the cap for local dev / e2e, where the Cache API persists
  const devCap = isDev(env) ? Number.parseInt(env.DAILY_CREATE_CAP || "", 10) : Number.NaN;
  const cap = await dailyCapHit(iph, Date.now(), Number.isFinite(devCap) && devCap > 0 ? devCap : undefined);
  if (cap.hit) throw new HttpError("rate_limited", { retryAfter: Math.ceil((nextUtcMidnight() - Date.now()) / 1000) });

  const opts = ttlOptions(env);
  let ttl = Number.parseInt(ttlParam || "", 10);
  if (!opts.includes(ttl)) ttl = opts.includes(600) ? 600 : opts[0]!;
  if (control.mode === "AMBER") ttl = Math.min(ttl, opts.includes(600) ? 600 : Math.min(...opts));

  const pool = await getDomains(env);
  if (!pool.active.length) throw new HttpError("busy", { resetAt: nextUtcMidnight() });
  const wanted = domainParam?.toLowerCase();
  const domain = wanted && pool.active.includes(wanted) ? wanted : pool.active[randomInt(pool.active.length)]!;

  if (replace) {
    const old = await tokenGate(c, replace);
    if (old.ok) {
      meter({ doReq: 1 });
      await stubFor(env, old.t.address).purge(old.t.secret);
    }
  }

  const key = secret(env, "ADDR_KEY");
  for (let attempt = 0; attempt < 3; attempt++) {
    const gen = await generateAddress(key, domain);
    const { token, secret: sec } = mintToken(gen.address);
    const res = await stubFor(env, gen.address).init({
      address: gen.address,
      domain,
      tokenHash: await tokenHash(sec),
      ttlSec: ttl,
      hardCapSec: Math.max(ttl, hardCapSec(env)),
      lang: c.lang,
      creator: iph,
      sealPub,
    });
    meter({ doReq: 1 });
    if (res.ok) {
      meter({ rowsWritten: res.rowsWritten, purgeReserve: res.purgeRows, inboxes: 1 });
      c.exec.waitUntil(cap.bump());
      env.TEMP_EVENTS?.writeDataPoint({ blobs: ["inbox_created", c.lang, String(ttl), domain, control.mode, sealPub ? "sealed" : "plain", String(net.asn ?? "")], doubles: [1], indexes: ["inbox_created"] });
      return {
        created: { address: gen.address, token, secret: sec, createdAt: res.createdAt, expiresAt: res.expiresAt, hardCapAt: res.hardCapAt, domains: uniqueDomains(pool.active) },
        mode: control.mode,
      };
    }
  }
  throw new HttpError("internal");
}

function forwardWs(c: Ctx, address: string, sec: Uint8Array, mode: Mode, domains: string[], token?: string): Promise<Response> {
  const headers = new Headers(c.req.headers);
  headers.set("x-mvt-secret", b64urlEncode(sec));
  headers.set("x-mvt-mode", mode);
  headers.set("x-mvt-domains", domains.join(","));
  if (token) headers.set("x-mvt-token", token);
  else headers.delete("x-mvt-token");
  meter({ doReq: 1 });
  return stubFor(c.env, address).fetch(new Request("https://do/ws", { headers }));
}

async function connect(c: Ctx): Promise<Response> {
  if (c.req.headers.get("upgrade")?.toLowerCase() !== "websocket") return errorJson("bad_request", c.lang);
  const bearer = bearerFrom(c.req);
  // creating needs the landing's Origin (browsers always send one on a WebSocket)
  if (!originOk(c, !!bearer)) return wsError("forbidden", WS_CLOSE.forbidden);
  if (bearer) {
    const g = await tokenGate(c, bearer);
    if (!g.ok) {
      const close = g.code === "inbox_expired" ? WS_CLOSE.expired : g.code === "rate_limited" ? WS_CLOSE.rateLimited : WS_CLOSE.unauthorized;
      return wsError(g.code, close, g.code === "rate_limited" ? { retryAfter: 60 } : {});
    }
    const t = g.t;
    const control = await getControl(c.env);
    if (control.killSwitch === "off") return wsError("busy", WS_CLOSE.busy, { resetAt: nextUtcMidnight() });
    const pool = await getDomains(c.env);
    return forwardWs(c, t.address, t.secret, control.mode, uniqueDomains(pool.active));
  }
  if (c.url.searchParams.get("auto") === "1") {
    // AMBER = "tap to create" (DESIGN.md §11): page-load auto-create is refused before
    // Turnstile, with no Durable Object touched.
    const control = await getControl(c.env);
    if (control.mode === "AMBER") return wsError("click_to_create", 4428);
  }
  try {
    // The old token travels in the `replace.<token>` subprotocol, never in the URL, so it
    // cannot end up in request logs (REVIEW.md M2).
    const { created, mode } = await createInbox(c, c.url.searchParams.get("cf"), c.url.searchParams.get("ttl"), c.url.searchParams.get("domain"), replaceFrom(c.req), c.url.searchParams.get("seal"));
    return forwardWs(c, created.address, created.secret, mode, created.domains, created.token);
  } catch (e) {
    if (e instanceof HttpError) {
      const close =
        e.code === "busy" ? WS_CLOSE.busy : e.code === "rate_limited" ? WS_CLOSE.rateLimited : e.code === "turnstile_failed" || e.code === "forbidden" || e.code === "network_blocked" ? WS_CLOSE.forbidden : e.code === "bad_request" ? WS_CLOSE.unauthorized : 1011;
      return wsError(e.code, close, e.extra);
    }
    throw e;
  }
}

async function readJson<T>(req: Request, max = 4096): Promise<T> {
  const text = await req.text();
  if (text.length > max) throw new HttpError("too_large");
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new HttpError("bad_request");
  }
}

/**
 * REST create exists for local tests and screenshots only. Production has exactly one way to
 * create an inbox: the landing card's WebSocket, with Turnstile and the landing's Origin (T1:
 * no keyless public API; agents get identity-bound inboxes in MailVault instead).
 */
async function createRest(c: Ctx): Promise<Response> {
  if (!isDev(c.env)) return errorJson("not_found", c.lang);
  const b = await readJson<{ turnstile?: string; ttl?: number; domain?: string; replace?: string; seal?: string }>(c.req);
  const { created, mode } = await createInbox(c, b.turnstile ?? null, b.ttl ? String(b.ttl) : null, b.domain ?? null, b.replace ?? null, b.seal ?? null);
  return json({ address: created.address, token: created.token, createdAt: created.createdAt, expiresAt: created.expiresAt, hardCapAt: created.hardCapAt, domains: created.domains, mode }, 201);
}

async function authed(c: Ctx) {
  const g = await tokenGate(c, bearerFrom(c.req));
  if (!g.ok) throw new HttpError(g.code, g.code === "rate_limited" ? { retryAfter: 60 } : {});
  const t = g.t;
  meter({ doReq: 1 });
  return { t, stub: stubFor(c.env, t.address) };
}

function fail(r: { ok: false; code: Parameters<typeof errorJson>[0] }, lang: string) {
  return errorJson(r.code, lang);
}

async function getInbox(c: Ctx): Promise<Response> {
  const { t, stub } = await authed(c);
  const control = await getControl(c.env);
  const r = await stub.list(t.secret, control.mode);
  if (!r.ok) return fail(r, c.lang);
  if (c.req.headers.get("if-none-match") === r.etag) return new Response(null, { status: 304, headers: { etag: r.etag } });
  const { ok: _ok, etag, ...body } = r;
  return json({ ...body, mode: control.mode }, 200, { etag });
}

async function getRaw(c: Ctx, id: number): Promise<Response> {
  const { t, stub } = await authed(c);
  const r = await stub.raw(t.secret, id);
  if (!r.ok) return fail(r, c.lang);
  return new Response(r.raw, {
    headers: {
      "content-type": r.sealed ? "application/octet-stream" : "message/rfc822",
      "x-mvt-sealed": r.sealed ? "1" : "0",
      "cache-control": "private, max-age=7200, immutable",
      // never rendered by the browser at the API origin (REVIEW.md L2)
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}

async function extend(c: Ctx): Promise<Response> {
  const control = await getControl(c.env);
  if (control.mode === "BLACK" || control.killSwitch) throw new HttpError("readonly");
  const { t, stub } = await authed(c);
  const r = await stub.extend(t.secret, control.mode);
  if (!r.ok) return fail(r, c.lang);
  meter({ rowsWritten: r.rowsWritten });
  c.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["extend", c.lang], doubles: [1], indexes: ["extend"] });
  return json({ expiresAt: r.expiresAt, extendsLeft: r.extendsLeft });
}

async function del(c: Ctx): Promise<Response> {
  const { t, stub } = await authed(c);
  const r = await stub.purge(t.secret);
  if (!r.ok) return fail(r, c.lang);
  return new Response(null, { status: 204 });
}

/** Claim ticket for MailVault: HMAC(CLAIM_SECRET), 15 min, suggested local-part + locale (src/claim.ts). */
export function signClaim(env: Env, words: string, lang: string, now = Date.now()): Promise<string> {
  return signClaimTicket(secret(env, "CLAIM_SECRET"), words, lang, now);
}

async function claim(c: Ctx): Promise<Response> {
  const { t, stub } = await authed(c);
  const r = await stub.claimInfo(t.secret);
  if (!r.ok) return fail(r, c.lang);
  const words = r.address.split("@")[0]!.split(".").slice(0, 2).join(".");
  const ticket = await signClaim(c.env, words, r.lang ?? c.lang);
  const why = c.url.searchParams.get("w") === "blocked" ? "blocked" : "keep";
  c.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["claim_click", c.lang, why], doubles: [1], indexes: ["claim_click"] });
  // The card lives on the MailVault landing, so `path` is same-origin there; `url` is absolute.
  const path = `/register?src=temp&w=${why}&claim=${encodeURIComponent(ticket)}`;
  return json({ path, url: `${mailvaultUrl(c.env)}${path}` });
}

/**
 * Acceptance Map lookup (T2): "where are you signing up?" → which pool domain recently got
 * mail from that site. Behind an inbox token (so behind Turnstile), rate limited per inbox,
 * aggregate counts only, active pool domains only. Not a public API by design.
 */
async function acceptance(c: Ctx): Promise<Response> {
  const g = await tokenGate(c, bearerFrom(c.req));
  if (!g.ok) throw new HttpError(g.code, g.code === "rate_limited" ? { retryAfter: 60 } : {});
  const q = parseSiteQuery(c.url.searchParams.get("q"));
  if (!q) return json({ q: null, sites: [] });
  const pool = await getDomains(c.env);
  const sites = await lookupAcceptance(c.env, q, uniqueDomains(pool.active), Date.now(), isDev(c.env) ? 0 : 60_000);
  return json({ q: q.site ?? q.label, sites }, 200, { "cache-control": "private, max-age=60" });
}

/** "This site refused my address" (T5 + T2): one negative signal for (site, this inbox's domain). */
const rejectedSeen = new Set<string>();
async function rejected(c: Ctx): Promise<Response> {
  const g = await tokenGate(c, bearerFrom(c.req));
  if (!g.ok) throw new HttpError(g.code, g.code === "rate_limited" ? { retryAfter: 60 } : {});
  const b = await readJson<{ site?: string }>(c.req, 512);
  const q = parseSiteQuery(b.site);
  if (!q?.site) return errorJson("bad_request", c.lang);
  const domain = g.t.address.split("@")[1]!;
  const k = `${g.t.address}|${q.site}`;
  if (!rejectedSeen.has(k)) {
    if (rejectedSeen.size > 5000) rejectedSeen.clear();
    rejectedSeen.add(k);
    noteRejected(q.site, domain);
    meter({}); // counts toward the flush trigger; the write itself is metered at flush
  }
  return json({ ok: true, site: q.site }, 202);
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[a-z]{2,63}$/i;

/**
 * Proof-of-work for waitlist posts made while Turnstile can't run (busy / 429 retry).
 * Bound to the UTC day (REVIEW.md M4) so solutions cannot be precomputed or replayed later;
 * yesterday's day is accepted too, for a form filled around midnight or the localStorage
 * retry after `resetAt`.
 */
export const POW_PREFIX = "0000";
export async function powOk(email: string, nonce: string | undefined, now = Date.now()): Promise<boolean> {
  if (!nonce || nonce.length > 32) return false;
  for (const day of [utcDay(now), utcDay(now - 86_400_000)]) {
    if (hex(await sha256(`${day}|${email}|${nonce}`)).startsWith(POW_PREFIX)) return true;
  }
  return false;
}

/**
 * Daily waitlist ceiling (REVIEW.md M4): a 16-bit proof-of-work is cheap for a script, and
 * every insert is a D1 row write on a 100k/day plan. Read from today's metered counter at
 * most once a minute per isolate, plus this isolate's unflushed count.
 */
export const WAITLIST_DAY_CAP = 3000;
let wlSeen: { day: string; n: number; at: number } | null = null;
async function waitlistToday(env: Env, now = Date.now()): Promise<number> {
  const day = utcDay(now);
  if (!wlSeen || wlSeen.day !== day || now - wlSeen.at > (isDev(env) ? 0 : 60_000)) {
    let n = 0;
    try {
      const row = await env.TEMP_DB.prepare("SELECT waitlist FROM budget_day WHERE day = ?").bind(day).first<{ waitlist: number | null }>();
      n = row?.waitlist ?? 0;
    } catch {
      /* keep 0 */
    }
    wlSeen = { day, n, at: now };
  }
  return wlSeen.n + pendingCounters().waitlist;
}

async function waitlist(c: Ctx): Promise<Response> {
  const b = await readJson<{ email?: string; lang?: string; source?: string; marketing?: boolean; turnstile?: string; pow?: string }>(c.req);
  const email = (b.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return errorJson("bad_email", c.lang);
  const okHuman = (await powOk(email, b.pow)) || (await verifyTurnstile(c.env, b.turnstile ?? null, ip(c.req)));
  if (!okHuman) return errorJson("turnstile_failed", c.lang);
  const iph = await ipHash(c.env, ip(c.req));
  if (!(await rateLimit(c.env.TEMP_API, `w:${iph}`))) return errorJson("rate_limited", c.lang, { retryAfter: 60 });
  if ((await waitlistToday(c.env)) >= WAITLIST_DAY_CAP) return errorJson("busy", c.lang, { resetAt: nextUtcMidnight() });
  const source = ["busy", "expiring", "expired", "landing"].includes(b.source || "") ? b.source! : "busy";
  meter({ waitlist: 1, d1Writes: 2 }); // row + its email PRIMARY KEY entry
  await c.env.TEMP_DB.prepare("INSERT INTO waitlist (email, lang, source, marketing, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING")
    .bind(email, pickLang(b.lang), source, b.marketing === true ? 1 : 0, new Date().toISOString())
    .run();
  c.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["waitlist_submit", c.lang, source], doubles: [1], indexes: ["waitlist_submit"] });
  return json({ ok: true }, 202);
}

async function report(c: Ctx): Promise<Response> {
  const b = await readJson<{ address?: string; reason?: string; details?: string; turnstile?: string }>(c.req);
  if (!["phishing", "abuse", "illegal", "other"].includes(b.reason || "")) return errorJson("bad_request", c.lang);
  if (!(await verifyTurnstile(c.env, b.turnstile ?? null, ip(c.req)))) return errorJson("turnstile_failed", c.lang);
  meter({ d1Writes: 2 });
  await c.env.TEMP_DB.prepare("INSERT INTO reports (id, address, reason, details, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), (b.address || "").slice(0, 320), b.reason, (b.details || "").slice(0, 2000), new Date().toISOString())
    .run();
  return json({ ok: true }, 202);
}

async function status(c: Ctx): Promise<Response> {
  const control = await getControl(c.env);
  const resetAt = nextUtcMidnight();
  let ratio: number | null = null;
  try {
    const row = await c.env.TEMP_DB.prepare("SELECT rows_written, purge_reserve, worker_req FROM budget_day WHERE day = ?")
      .bind(utcDay())
      .first<{ rows_written: number | null; purge_reserve: number | null; worker_req: number | null }>();
    if (row) ratio = Math.round(Math.max(((row.rows_written ?? 0) + (row.purge_reserve ?? 0)) / 100_000, (row.worker_req ?? 0) / 100_000) * 100) / 100;
  } catch {
    /* optional */
  }
  return json(
    { mode: control.killSwitch ? "BLACK" : control.mode, resetAt, ratio, resetLabel: RESET_LABEL[c.lang] },
    200,
    { "cache-control": "public, max-age=30" },
  );
}

// ---------------------------------------------------------------------------------- admin

async function adminOk(c: Ctx): Promise<boolean> {
  const want = c.env.ADMIN_TOKEN;
  const got = bearerFrom(c.req);
  if (!want || want.length < 24 || !got) return false;
  return timingSafeEqual(await sha256(want), await sha256(got));
}

async function admin(c: Ctx, path: string): Promise<Response> {
  if (!(await adminOk(c))) return errorJson("unauthorized", "en");
  const db = c.env.TEMP_DB;
  const now = new Date().toISOString();
  if (path === "/admin/domains" && c.req.method === "GET") {
    return json((await db.prepare("SELECT * FROM domains ORDER BY added_at").all()).results);
  }
  if (path === "/admin/domains" && c.req.method === "POST") {
    const b = await readJson<{ domain?: string; pool?: string; weight?: number; zone_id?: string }>(c.req);
    const d = (b.domain || "").trim().toLowerCase();
    if (!isValidDomain(d)) return errorJson("bad_request", "en");
    if (isForbiddenPoolDomain(d)) return errorJson("forbidden", "en");
    if (!isDev(c.env) && isReservedDomain(d)) return errorJson("bad_request", "en");
    await db.prepare("INSERT INTO domains (domain, pool, status, weight, zone_id, added_at) VALUES (?, ?, 'probing', ?, ?, ?) ON CONFLICT(domain) DO NOTHING")
      .bind(d, b.pool === "private" ? "private" : "public", Math.max(1, Math.min(1000, b.weight ?? 100)), b.zone_id ?? null, now)
      .run();
    return json({ ok: true, domain: d, status: "probing" }, 201);
  }
  const m = /^\/admin\/domains\/([a-z0-9.-]+)$/.exec(path);
  if (m && c.req.method === "PATCH") {
    const d = m[1]!;
    if (isForbiddenPoolDomain(d)) return errorJson("forbidden", "en");
    const b = await readJson<{ status?: string; weight?: number }>(c.req);
    const st = b.status;
    if (st && !["probing", "active", "cooldown", "retired", "blocked"].includes(st)) return errorJson("bad_request", "en");
    const col = st === "active" ? "activated_at" : st === "cooldown" ? "cooldown_at" : st === "retired" ? "retired_at" : null;
    await db
      .prepare(`UPDATE domains SET status = coalesce(?1, status), weight = coalesce(?2, weight)${col ? `, ${col} = ?3` : ""} WHERE domain = ?4`)
      .bind(st ?? null, b.weight ?? null, now, d)
      .run();
    return json({ ok: true });
  }
  if (path === "/admin/budget" && c.req.method === "GET") {
    const days = (await db.prepare("SELECT * FROM budget_day ORDER BY day DESC LIMIT 14").all()).results;
    const settings = (await db.prepare("SELECT k, v, updated_at FROM settings").all()).results;
    return json({ days, settings });
  }
  if (path === "/admin/settings" && c.req.method === "POST") {
    const b = await readJson<{ mode_override?: string | null; kill_switch?: string | null }>(c.req);
    const stmts: D1PreparedStatement[] = [];
    const upsert = (k: string, v: string | null) =>
      v === null
        ? db.prepare("DELETE FROM settings WHERE k = ?").bind(k)
        : db.prepare("INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at").bind(k, v, now);
    if (b.mode_override !== undefined) {
      if (b.mode_override !== null && !["GREEN", "AMBER", "RED", "BLACK"].includes(b.mode_override)) return errorJson("bad_request", "en");
      stmts.push(upsert("mode_override", b.mode_override));
    }
    if (b.kill_switch !== undefined) {
      if (b.kill_switch !== null && !["off", "readonly"].includes(b.kill_switch)) return errorJson("bad_request", "en");
      stmts.push(upsert("kill_switch", b.kill_switch));
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  }
  if (path === "/admin/waitlist" && c.req.method === "GET") {
    const since = c.url.searchParams.get("since") || "1970-01-01";
    const rows = (await db.prepare("SELECT email, lang, source, marketing, created_at FROM waitlist WHERE created_at > ? ORDER BY created_at LIMIT 1000").bind(since).all()).results;
    return json(rows);
  }
  return errorJson("not_found", "en");
}

// --------------------------------------------------------------------------------- router

export async function handleApi(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const cors = corsHeaders(env, req);
  if (req.method === "OPTIONS") {
    // preflight: no worker work beyond the header check, no meter event
    return new Response(null, { status: cors["access-control-allow-origin"] ? 204 : 403, headers: cors });
  }
  const res = await route(req, env, exec);
  if (res.status === 101 || res.webSocket) return res;
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function route(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const c: Ctx = { env, req, url, exec, lang: pickLang(url.searchParams.get("lang") || req.headers.get("x-mv-lang")) };
  meter({ workerReq: 1 });
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (p.startsWith("/admin/")) return await admin(c, p);
    // Any request that carries a foreign Origin is refused; state-changing requests also need
    // the landing's Origin unless they are bearer-authenticated (waitlist/report need it).
    if (p !== "/api/v1/inbox/connect" && !originOk(c, true)) return errorJson("forbidden", c.lang); // connect answers on the socket
    if (req.method !== "GET" && req.method !== "HEAD" && !bearerFrom(req) && !originOk(c, false)) return errorJson("forbidden", c.lang);
    const control = p === "/api/v1/status" || p === "/api/v1/waitlist" ? null : await getControl(env);
    if (control?.killSwitch === "off" && p !== "/api/v1/inbox/connect") return errorJson("busy", c.lang, { resetAt: nextUtcMidnight() });
    if (control?.mode === "BLACK" && !["/api/v1/inbox", "/api/v1/inbox/connect"].includes(p) && !p.startsWith("/api/v1/inbox/messages/")) {
      return errorJson("busy", c.lang, { resetAt: nextUtcMidnight() });
    }
    switch (`${req.method} ${p}`) {
      case "GET /api/v1/inbox/connect":
        return await connect(c);
      case "POST /api/v1/inboxes":
        return await createRest(c);
      case "GET /api/v1/inbox":
        return await getInbox(c);
      case "POST /api/v1/inbox/extend":
        return await extend(c);
      case "DELETE /api/v1/inbox":
        return await del(c);
      case "POST /api/v1/claim":
        return await claim(c);
      case "GET /api/v1/acceptance":
        return await acceptance(c);
      case "POST /api/v1/rejected":
        return await rejected(c);
      case "POST /api/v1/waitlist":
        return await waitlist(c);
      case "POST /api/v1/report":
        return await report(c);
      case "GET /api/v1/status":
        return await status(c);
    }
    const raw = /^\/api\/v1\/inbox\/messages\/(\d{1,9})\/raw$/.exec(p);
    if (raw && req.method === "GET") return await getRaw(c, Number(raw[1]));
    return errorJson("not_found", c.lang);
  } catch (e) {
    if (e instanceof HttpError) return errorJson(e.code, c.lang, e.extra);
    console.error("api_error", (e as Error).message);
    return errorJson("internal", c.lang);
  }
}

