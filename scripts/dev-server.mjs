import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer as createViteServer } from "../apps/web/node_modules/vite/dist/node/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = path.join(ROOT, "apps/web");
const WORKER_ROOT = path.join(ROOT, "apps/worker");
const MIGRATIONS_DIR = path.join(WORKER_ROOT, "migrations");
const SEED_SQL_PATH = path.join(WORKER_ROOT, "scripts/seed.sql");
const BODY_FIXTURE_PATH = path.join(WORKER_ROOT, "test/fixtures/parsed-body-stress.json");
const DIST_DIR = path.join(WEB_ROOT, "dist");

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === "production";

function normalizeSqlValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return v;
}

function returnsRowsSql(sql) {
  const trimmed = sql.trim().toUpperCase();
  return (
    trimmed.startsWith("SELECT") ||
    trimmed.startsWith("PRAGMA") ||
    trimmed.startsWith("WITH") ||
    /\bRETURNING\b/i.test(sql)
  );
}

/**
 * Lightweight Cloudflare D1 adapter backed by Node 22 built-in `node:sqlite` (`DatabaseSync`)
 * with full FTS5, transactions, positional `?1` parameters, and D1 metadata envelopes.
 */
function createSqliteD1(sqlitePath) {
  const db = new DatabaseSync(sqlitePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  function makeStatement(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...values) {
        return makeStatement(sql, values.map(normalizeSqlValue));
      },
      async first(colName) {
        const stmt = db.prepare(sql);
        const row = stmt.get(...params);
        if (row === undefined) return null;
        if (colName !== undefined) return row[colName] ?? null;
        return { ...row };
      },
      async all() {
        const start = performance.now();
        const stmt = db.prepare(sql);
        const results = stmt.all(...params).map((r) => ({ ...r }));
        const duration = performance.now() - start;
        return {
          success: true,
          results,
          meta: {
            duration,
            changes: 0,
            last_row_id: 0,
            changed_db: false,
            size_after: 0,
            rows_read: results.length,
            rows_written: 0,
          },
        };
      },
      async run() {
        const start = performance.now();
        const stmt = db.prepare(sql);
        if (returnsRowsSql(sql)) {
          const results = stmt.all(...params).map((r) => ({ ...r }));
          return {
            success: true,
            results,
            meta: {
              duration: performance.now() - start,
              changes: results.length,
              last_row_id: 0,
              changed_db: results.length > 0,
              size_after: 0,
              rows_read: results.length,
              rows_written: results.length,
            },
          };
        }
        const info = stmt.run(...params);
        const changes = Number(info.changes ?? 0);
        return {
          success: true,
          results: [],
          meta: {
            duration: performance.now() - start,
            changes,
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: changes > 0,
            size_after: 0,
            rows_read: 0,
            rows_written: changes,
          },
        };
      },
      _execSync() {
        const start = performance.now();
        const stmt = db.prepare(sql);
        if (returnsRowsSql(sql)) {
          const results = stmt.all(...params);
          return {
            success: true,
            results,
            meta: {
              duration: performance.now() - start,
              changes: 0,
              last_row_id: 0,
              changed_db: false,
              size_after: 0,
              rows_read: results.length,
              rows_written: 0,
            },
          };
        }
        const info = stmt.run(...params);
        const changes = Number(info.changes ?? 0);
        return {
          success: true,
          results: [],
          meta: {
            duration: performance.now() - start,
            changes,
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: changes > 0,
            size_after: 0,
            rows_read: 0,
            rows_written: changes,
          },
        };
      },
      async raw() {
        const stmt = db.prepare(sql);
        return stmt.all(...params).map((row) => Object.values(row));
      },
    };
  }

  return {
    _rawDb: db,
    prepare(sql) {
      return makeStatement(sql, []);
    },
    async batch(statements) {
      const out = [];
      db.exec("BEGIN");
      try {
        for (const s of statements) {
          out.push(s._execSync());
        }
        db.exec("COMMIT");
        return out;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* ignore rollback failure */
        }
        throw err;
      }
    },
    async exec(sql) {
      const start = performance.now();
      db.exec(sql);
      return { count: 1, duration: performance.now() - start };
    },
  };
}

/** In-memory Cloudflare R2 bucket adapter for local preview & testing. */
function createMemoryR2() {
  const store = new Map();

  function toBytes(value) {
    if (value === null || value === undefined) return new Uint8Array(0);
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError("Unsupported R2 put body");
  }

  async function readBody(value) {
    if (value && typeof value.getReader === "function") {
      const reader = value.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const u8 = toBytes(chunk);
        chunks.push(u8);
        total += u8.byteLength;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    }
    return toBytes(value);
  }

  function makeObject(key, entry) {
    const bytes = entry.bytes;
    return {
      key,
      size: bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: entry.uploaded,
      httpMetadata: entry.httpMetadata ?? {},
      customMetadata: entry.customMetadata ?? {},
      get body() {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async json() {
        return JSON.parse(new TextDecoder().decode(bytes));
      },
      writeHttpMetadata(headers) {
        if (entry.httpMetadata?.contentType) {
          headers.set("content-type", entry.httpMetadata.contentType);
        }
      },
    };
  }

  return {
    async get(key) {
      const entry = store.get(key);
      return entry ? makeObject(key, entry) : null;
    },
    async head(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata ?? {},
        customMetadata: entry.customMetadata ?? {},
      };
    },
    async put(key, value, options = {}) {
      const bytes = await readBody(value);
      const entry = {
        bytes,
        etag: `${bytes.byteLength}-${Date.now().toString(36)}`,
        uploaded: new Date(),
        httpMetadata: options.httpMetadata ?? {},
        customMetadata: options.customMetadata ?? {},
      };
      store.set(key, entry);
      return makeObject(key, entry);
    },
    async delete(keys) {
      if (Array.isArray(keys)) {
        for (const k of keys) store.delete(k);
      } else {
        store.delete(keys);
      }
    },
    async list(options = {}) {
      const prefix = options.prefix ?? "";
      const limit = options.limit ?? 1000;
      const objects = [];
      for (const [key, entry] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        objects.push({
          key,
          size: entry.bytes.byteLength,
          etag: entry.etag,
          uploaded: entry.uploaded,
          httpMetadata: entry.httpMetadata ?? {},
          customMetadata: entry.customMetadata ?? {},
        });
        if (objects.length >= limit) break;
      }
      return { objects, truncated: false, delimitedPrefixes: [] };
    },
  };
}

function bootstrapDatabase(d1, r2) {
  const rawDb = d1._rawDb;
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS _mv_local_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    rawDb
      .prepare("SELECT name FROM _mv_local_migrations")
      .all()
      .map((row) => row.name),
  );

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    rawDb.exec(sql);
    rawDb
      .prepare("INSERT INTO _mv_local_migrations (name, applied_at) VALUES (?, ?)")
      .run(file, new Date().toISOString());
  }

  const msgCount = rawDb.prepare("SELECT COUNT(*) AS n FROM messages").get()?.n ?? 0;
  if (msgCount === 0 && fs.existsSync(SEED_SQL_PATH)) {
    const seedSql = fs.readFileSync(SEED_SQL_PATH, "utf8");
    rawDb.exec(seedSql);
  }

  if (fs.existsSync(BODY_FIXTURE_PATH)) {
    const fixture = fs.readFileSync(BODY_FIXTURE_PATH, "utf8");
    void r2.put("parsed/seed-body-stress.json", fixture, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
  }
}

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function createStaticAssetsFetcher() {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!rel) rel = "index.html";
      const safePath = path.resolve(DIST_DIR, rel);
      let target = safePath.startsWith(DIST_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()
        ? safePath
        : path.join(DIST_DIR, "index.html");
      if (!fs.existsSync(target)) {
        return new Response("Not Found", { status: 404 });
      }
      const ext = path.extname(target).toLowerCase();
      const body = fs.readFileSync(target);
      return new Response(body, {
        status: 200,
        headers: { "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream" },
      });
    },
  };
}

async function readNodeRequestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function isWorkerRoute(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/c/") ||
    pathname === "/privacy" ||
    pathname === "/terms" ||
    pathname === "/.well-known/jmap" ||
    pathname === "/.well-known/mta-sts.txt"
  );
}

async function main() {
  const dataDir = path.join(ROOT, ".wrangler");
  fs.mkdirSync(dataDir, { recursive: true });
  const sqliteFile = process.env.MAILVAULT_LOCAL_DB || path.join(dataDir, "local-preview.sqlite");
  const d1 = createSqliteD1(sqliteFile);
  const r2 = createMemoryR2();
  bootstrapDatabase(d1, r2);

  const vite = IS_PROD
    ? null
    : await createViteServer({
        root: WEB_ROOT,
        configFile: path.join(WEB_ROOT, "vite.config.ts"),
        server: {
          middlewareMode: true,
          hmr: false,
          allowedHosts: true,
        },
        appType: "spa",
      });

  let workerModule = null;
  async function loadWorker() {
    if (vite) {
      const mod = await vite.ssrLoadModule(path.join(WORKER_ROOT, "src/index.ts"));
      return mod.default;
    }
    if (!workerModule) {
      const mod = await import("../apps/worker/dist/index.js");
      workerModule = mod.default;
    }
    return workerModule;
  }

  const assetsFetcher = createStaticAssetsFetcher();

  function buildEnv(reqOrigin) {
    const configuredOrigin = process.env.APP_ORIGIN
      ? `${process.env.APP_ORIGIN},${reqOrigin}`
      : reqOrigin;
    const queue = (queueName) => ({
      async send(body) {
        const w = await loadWorker();
        if (typeof w?.queue === "function") {
          void w.queue(
            {
              queue: queueName,
              messages: [{ id: crypto.randomUUID(), body, attempts: 1, ack() {}, retry() {} }],
            },
            buildEnv(reqOrigin),
            { waitUntil(p) { Promise.resolve(p).catch(() => undefined); }, passThroughOnException() {} },
          );
        }
      },
      async sendBatch(items) {
        for (const it of items) await this.send(it.body);
      },
    });

    return {
      DB: d1,
      MAIL_BUCKET: r2,
      ASSETS: assetsFetcher,
      MAIL_INGEST_QUEUE: queue("mail-ingest"),
      SCHEDULER_Q: queue("mail-send-scheduler"),
      MAILBOX_HUB: {
        idFromName(name) { return { name }; },
        get() {
          return {
            async fetch() {
              return new Response(JSON.stringify({ ok: true, mode: "local" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            },
          };
        },
      },
      EMAIL: {
        async send(payload) {
          return { messageId: `<local-${crypto.randomUUID()}@mailvault.local>`, accepted: payload?.to };
        },
      },
      ENVIRONMENT: process.env.ENVIRONMENT || (IS_PROD ? "production" : "development"),
      DEV_AUTH_BYPASS: process.env.DEV_AUTH_BYPASS ?? (IS_PROD ? "false" : "true"),
      SAAS_PUBLIC_SIGNUP: process.env.SAAS_PUBLIC_SIGNUP ?? "true",
      APP_ORIGIN: configuredOrigin,
      ENCRYPTION_MASTER_KEY:
        process.env.ENCRYPTION_MASTER_KEY ||
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      AUTH_EMAIL_FROM: process.env.AUTH_EMAIL_FROM || "noreply@mailvault.local",
      FPT_AI_API_KEY: process.env.FPT_AI_API_KEY,
      FPT_AI_BASE_URL: process.env.FPT_AI_BASE_URL,
      FPT_AI_MODEL: process.env.FPT_AI_MODEL,
      TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY,
      TYPESAFE_BASE_URL: process.env.TYPESAFE_BASE_URL,
      TYPESAFE_MODEL: process.env.TYPESAFE_MODEL,
      FLEET_RELEASE_PUBLIC_KEY: process.env.FLEET_RELEASE_PUBLIC_KEY,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      CF_ACCOUNT_ID: process.env.CF_ACCOUNT_ID,
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
      CLOUDFLARE_OAUTH_CLIENT_ID: process.env.CLOUDFLARE_OAUTH_CLIENT_ID,
      CLOUDFLARE_OAUTH_CLIENT_SECRET: process.env.CLOUDFLARE_OAUTH_CLIENT_SECRET,
      SEPAY_BANK_CODE: process.env.SEPAY_BANK_CODE || "MB",
      SEPAY_BANK_ACCOUNT: process.env.SEPAY_BANK_ACCOUNT || "0900000001",
      SEPAY_ACCOUNT_NAME: process.env.SEPAY_ACCOUNT_NAME || "MAILVAULT CLOUD",
      SEPAY_WEBHOOK_SECRET: process.env.SEPAY_WEBHOOK_SECRET,
    };
  }

  // Warm-load worker module at startup so first request is instant
  await loadWorker();

  const server = http.createServer(async (req, res) => {
    try {
      const proto =
        req.headers["x-forwarded-proto"]?.toString().split(",")[0]?.trim() || "http";
      const host =
        req.headers["x-forwarded-host"]?.toString().split(",")[0]?.trim() ||
        req.headers.host ||
        `localhost:${PORT}`;
      const fullUrl = `${proto}://${host}${req.url || "/"}`;
      const parsed = new URL(fullUrl);

      if (IS_PROD || isWorkerRoute(parsed.pathname)) {
        const worker = await loadWorker();
        const body = await readNodeRequestBody(req);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        const webReq = new Request(fullUrl, {
          method: req.method,
          headers,
          body,
        });
        const ctx = {
          waitUntil(p) {
            Promise.resolve(p).catch(() => undefined);
          },
          passThroughOnException() {},
        };
        const webRes = await worker.fetch(webReq, buildEnv(parsed.origin), ctx);
        res.statusCode = webRes.status;
        const setCookies =
          typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
        for (const [k, v] of webRes.headers.entries()) {
          if (k.toLowerCase() === "set-cookie") continue;
          res.setHeader(k, v);
        }
        if (setCookies.length > 0) {
          res.setHeader("set-cookie", setCookies);
        }
        const ab = await webRes.arrayBuffer();
        res.end(Buffer.from(ab));
        return;
      }

      // Development SPA & assets via Vite middleware
      vite.middlewares(req, res, (err) => {
        if (err) {
          vite.ssrFixStacktrace(err);
          res.statusCode = 500;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(err.stack || String(err));
          return;
        }
        res.statusCode = 404;
        res.end("Not found");
      });
    } catch (err) {
      if (vite && err instanceof Error) vite.ssrFixStacktrace(err);
      console.error("[mailvault-dev]", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    }
  });

  // Minimal RFC 6455 WebSocket handshake for /api/live so local dev stays connected cleanly.
  server.on("upgrade", (req, socket) => {
    const pathname = (req.url || "").split("?")[0];
    if (pathname !== "/api/live") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key || Array.isArray(key)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    socket.on("data", (buf) => {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x8) {
        // Close frame
        socket.end(Buffer.from([0x88, 0x00]));
      } else if (opcode === 0x9) {
        // Ping -> Pong
        socket.write(Buffer.from([0x8a, 0x00]));
      }
    });
    socket.on("error", () => undefined);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[MailVault] Local full-stack server running at http://0.0.0.0:${PORT} (${IS_PROD ? "production" : "development"}, sqlite: ${sqliteFile})`,
    );
  });
}

main().catch((err) => {
  console.error("[MailVault] Failed to start server:", err);
  process.exit(1);
});
