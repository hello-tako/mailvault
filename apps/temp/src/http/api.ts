import type { Env } from "../env";
import { HttpError, errorJson, json, pickLang } from "../errors";
import { hardCapSec, isForbiddenPoolDomain, isValidDomain, mailvaultUrl, nextUtcMidnight, secret, siteOrigin, ttlOptions, utcDay } from "../config";
import { b64urlEncode, hex, hmac, randomInt, sha256, timingSafeEqual } from "../crypto";
import { bearerFrom, mintToken, parseToken, tokenHash } from "../token";
import { generateAddress } from "../ingest/address";
import { WS_CLOSE, type Mode, type ServerFrame } from "../inbox/protocol";
import { dailyCapHit, ipHash, rateLimit, verifyTurnstile } from "../guard/guards";
import { getBans, getControl, getDomains, meter, uniqueDomains } from "../state";
import { RESET_LABEL } from "../budget/mode";

type Ctx = { env: Env; req: Request; url: URL; exec: ExecutionContext; lang: "vi" | "en" | "ja" };

const ip = (req: Request) => req.headers.get("cf-connecting-ip");

function originOk(c: Ctx): boolean {
  const o = c.req.headers.get("origin");
  if (!o) return true; // non-browser clients; Turnstile/bearer still apply
  return o === siteOrigin(c.env, c.req) || o === c.url.origin;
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
async function createInbox(c: Ctx, turnstile: string | null, ttlParam: string | null, domainParam: string | null, replace: string | null): Promise<{ created: Created; mode: Mode }> {
  const { env } = c;
  const control = await getControl(env);
  if (control.killSwitch || control.mode === "RED" || control.mode === "BLACK") {
    throw new HttpError("busy", { resetAt: nextUtcMidnight() });
  }
  if (!(await verifyTurnstile(env, turnstile, ip(c.req)))) throw new HttpError("turnstile_failed");
  const iph = await ipHash(env, ip(c.req));
  if ((await getBans(env)).has(iph)) throw new HttpError("forbidden");
  if (!(await rateLimit(env.TEMP_CREATE, `c:${iph}`))) throw new HttpError("rate_limited", { retryAfter: 60 });
  const cap = await dailyCapHit(iph);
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
    const old = parseToken(replace);
    if (old) {
      meter({ doReq: 1 });
      await stubFor(env, old.address).purge(old.secret);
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
    });
    meter({ doReq: 1 });
    if (res.ok) {
      meter({ rowsWritten: res.rowsWritten, inboxes: 1 });
      c.exec.waitUntil(cap.bump());
      env.TEMP_EVENTS?.writeDataPoint({ blobs: ["inbox_created", c.lang, String(ttl), domain, control.mode], doubles: [1], indexes: ["inbox_created"] });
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
  if (!originOk(c)) return wsError("forbidden", WS_CLOSE.forbidden);
  const bearer = bearerFrom(c.req);
  if (bearer) {
    const t = parseToken(bearer);
    if (!t) return wsError("unauthorized", WS_CLOSE.unauthorized);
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
    const { created, mode } = await createInbox(c, c.url.searchParams.get("cf"), c.url.searchParams.get("ttl"), c.url.searchParams.get("domain"), c.url.searchParams.get("replace"));
    return forwardWs(c, created.address, created.secret, mode, created.domains, created.token);
  } catch (e) {
    if (e instanceof HttpError) {
      const close =
        e.code === "busy" ? WS_CLOSE.busy : e.code === "rate_limited" ? WS_CLOSE.rateLimited : e.code === "turnstile_failed" || e.code === "forbidden" ? WS_CLOSE.forbidden : 1011;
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

async function createRest(c: Ctx): Promise<Response> {
  const b = await readJson<{ turnstile?: string; ttl?: number; domain?: string; replace?: string }>(c.req);
  const { created, mode } = await createInbox(c, b.turnstile ?? null, b.ttl ? String(b.ttl) : null, b.domain ?? null, b.replace ?? null);
  return json({ address: created.address, token: created.token, createdAt: created.createdAt, expiresAt: created.expiresAt, hardCapAt: created.hardCapAt, domains: created.domains, mode }, 201);
}

async function authed(c: Ctx) {
  const t = parseToken(bearerFrom(c.req));
  if (!t) throw new HttpError("unauthorized");
  if (!(await rateLimit(c.env.TEMP_API, `a:${t.address}`))) throw new HttpError("rate_limited", { retryAfter: 60 });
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
  return new Response(r.raw, { headers: { "content-type": "message/rfc822", "cache-control": "private, max-age=7200, immutable" } });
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

/** Claim ticket for MailVault: HMAC(CLAIM_SECRET), 15 min, suggested local-part + locale. */
export async function signClaim(env: Env, words: string, lang: string, now = Date.now()): Promise<string> {
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({ l: words, lc: lang, exp: Math.floor(now / 1000) + 900 })));
  const sig = b64urlEncode(await hmac(secret(env, "CLAIM_SECRET"), `claim.v1.${payload}`));
  return `${payload}.${sig}`;
}

async function claim(c: Ctx): Promise<Response> {
  const { t, stub } = await authed(c);
  const r = await stub.claimInfo(t.secret);
  if (!r.ok) return fail(r, c.lang);
  const words = r.address.split("@")[0]!.split(".").slice(0, 2).join(".");
  const ticket = await signClaim(c.env, words, r.lang ?? c.lang);
  c.env.TEMP_EVENTS?.writeDataPoint({ blobs: ["claim_click", c.lang], doubles: [1], indexes: ["claim_click"] });
  return json({ url: `${mailvaultUrl(c.env)}/register?src=temp&claim=${encodeURIComponent(ticket)}` });
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[a-z]{2,63}$/i;

/** Proof-of-work for waitlist posts made while Turnstile can't run (busy / 429 retry). */
export async function powOk(email: string, nonce: string | undefined): Promise<boolean> {
  if (!nonce || nonce.length > 32) return false;
  return hex(await sha256(`${email}|${nonce}`)).startsWith("0000");
}

async function waitlist(c: Ctx): Promise<Response> {
  const b = await readJson<{ email?: string; lang?: string; source?: string; marketing?: boolean; turnstile?: string; pow?: string }>(c.req);
  const email = (b.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return errorJson("bad_email", c.lang);
  const okHuman = (await powOk(email, b.pow)) || (await verifyTurnstile(c.env, b.turnstile ?? null, ip(c.req)));
  if (!okHuman) return errorJson("turnstile_failed", c.lang);
  const iph = await ipHash(c.env, ip(c.req));
  if (!(await rateLimit(c.env.TEMP_API, `w:${iph}`))) return errorJson("rate_limited", c.lang, { retryAfter: 60 });
  const source = ["busy", "expiring", "expired", "landing"].includes(b.source || "") ? b.source! : "busy";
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
    const row = await c.env.TEMP_DB.prepare("SELECT rows_written, worker_req FROM budget_day WHERE day = ?").bind(utcDay()).first<{ rows_written: number | null; worker_req: number | null }>();
    if (row) ratio = Math.round(Math.max((row.rows_written ?? 0) / 100_000, (row.worker_req ?? 0) / 100_000) * 100) / 100;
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
  const url = new URL(req.url);
  const c: Ctx = { env, req, url, exec, lang: pickLang(url.searchParams.get("lang") || req.headers.get("x-mv-lang")) };
  meter({ workerReq: 1 });
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (p.startsWith("/admin/")) return await admin(c, p);
    if (req.method !== "GET" && req.method !== "HEAD" && !originOk(c)) return errorJson("forbidden", c.lang);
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

