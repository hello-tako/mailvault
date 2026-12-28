import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const ADDR_KEY = "test-addr-key-0123456789abcdef";
export const ADMIN = "test-admin-token-0123456789abcdef";
export const ORIGIN = "http://temp.test";

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const out = await build({
    entryPoints: [ROOT + "src/index.ts"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    external: ["cloudflare:*"],
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    logLevel: "silent",
  });
  bundled = out.outputFiles[0]!.text;
  return bundled;
}

export async function startMf(vars: Record<string, string> = {}, opts: { mailLimit?: number; asnLimit?: number; dcLimit?: number; netLimit?: number } = {}): Promise<Miniflare> {
  const mf = new Miniflare({
    unsafeTriggerHandlers: true,
    modules: true,
    script: await bundle(),
    compatibilityDate: "2026-07-01",
    durableObjects: { TEMP_INBOX: { className: "TempInbox", useSQLite: true } },
    d1Databases: { TEMP_DB: "temp-test-db" },
    ratelimits: {
      TEMP_CREATE: { namespace_id: "1", simple: { limit: 50, period: 60 } },
      TEMP_API: { namespace_id: "2", simple: { limit: 500, period: 60 } },
      TEMP_MAIL: { namespace_id: "3", simple: { limit: opts.mailLimit ?? 12, period: 60 } },
      TEMP_ASN: { namespace_id: "4", simple: { limit: opts.asnLimit ?? 500, period: 60 } },
      TEMP_DC: { namespace_id: "5", simple: { limit: opts.dcLimit ?? 3, period: 60 } },
      TEMP_NET: { namespace_id: "6", simple: { limit: opts.netLimit ?? 500, period: 60 } },
    },
    bindings: {
      ENVIRONMENT: "test",
      POOL_DOMAINS: "sunbox.example,mailpop.test",
      SITE_ORIGIN: ORIGIN,
      TTL_OPTIONS: "3,600,3600",
      HARD_CAP_SEC: "7200",
      ADDR_KEY,
      ADMIN_TOKEN: ADMIN,
      ALLOWED_ORIGINS: ORIGIN,
      MAILVAULT_URL: "https://mailvault.example",
      ...vars,
    },
  });
  const db = await mf.getD1Database("TEMP_DB");
  for (const f of readdirSync(ROOT + "migrations").filter((x) => x.endsWith(".sql")).sort()) {
    const sql = readFileSync(ROOT + "migrations/" + f, "utf8")
      .replace(/--[^\n]*\n/g, "\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of sql) await db.prepare(s).run();
  }
  return mf;
}

export type Frame = Record<string, unknown> & { t: string };

/** Opens the inbox WebSocket (create when no token, resume with bearer subprotocol). */
export async function openWs(mf: Miniflare, query = "cf=dev", token?: string, extraProto?: string) {
  const headers: Record<string, string> = { upgrade: "websocket", origin: ORIGIN };
  headers["sec-websocket-protocol"] = (token ? `mvtemp.v1, bearer.${token}` : "mvtemp.v1") + (extraProto ? `, ${extraProto}` : "");
  const res = await mf.dispatchFetch(`${ORIGIN}/api/v1/inbox/connect?${query}`, { headers });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket, status ${res.status}: ${await res.text()}`);
  const frames: Frame[] = [];
  const waiters: ((f: Frame) => void)[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener("message", (e) => {
    const data = typeof e.data === "string" ? e.data : "";
    if (data === "pong") {
      frames.push({ t: "pong" });
    } else {
      frames.push(JSON.parse(data) as Frame);
    }
    for (const w of waiters.splice(0)) w(frames[frames.length - 1]!);
  });
  ws.addEventListener("close", (e) => {
    closed = { code: e.code, reason: e.reason };
    for (const w of waiters.splice(0)) w({ t: "__closed" });
  });
  ws.accept();
  const next = async (t: string, timeout = 5000): Promise<Frame> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const f = frames.find((x) => x.t === t);
      if (f) {
        frames.splice(frames.indexOf(f), 1);
        return f;
      }
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${t}; got ${JSON.stringify(frames)} closed=${JSON.stringify(closed)}`);
      await new Promise<void>((r) => {
        const timer = setTimeout(r, 100);
        waiters.push(() => {
          clearTimeout(timer);
          r();
        });
      });
    }
  };
  const waitClose = async (timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (!closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return closed as { code: number; reason: string } | null;
  };
  return { ws, next, frames, closed: () => closed, waitClose };
}

export function sendEmail(mf: Miniflare, to: string, raw: string, from = "sender@example.com") {
  return mf.dispatchFetch(`${ORIGIN}/cdn-cgi/handler/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, {
    method: "POST",
    body: raw,
  });
}

export function eml(opts: { from?: string; subject?: string; body?: string; headers?: string; to?: string }): string {
  return [
    `From: ${opts.from ?? "Notion <notify@mail.notion.so>"}`,
    `To: ${opts.to ?? "x@sunbox.example"}`,
    `Subject: ${opts.subject ?? "Your login code"}`,
    "Date: Mon, 28 Dec 2026 10:43:00 +0900",
    "Message-ID: <t-" + Math.random().toString(36).slice(2) + "@example.com>",
    opts.headers ?? "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=mail.notion.so; dkim=pass header.d=notion.so; dmarc=pass",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.body ?? "Use the code below to continue.\r\n\r\nYour verification code is 482913\r\n\r\nhttps://www.notion.so/loginwithemail?token=abc",
    "",
  ].join("\r\n");
}

export async function api(mf: Miniflare, path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN, ...(init.headers ?? {}) };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return mf.dispatchFetch(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}
