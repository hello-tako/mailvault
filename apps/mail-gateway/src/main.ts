/**
 * MailVault IMAP/SMTP gateway entry point.
 *
 *   GW_MODE=disabled  listeners up (TLS verifiable), IMAP answers BYE and SMTP 421, health says so.
 *   GW_MODE=live      full service against GW_API_BASE.
 *
 * SIGHUP reloads the TLS certificate (renewals); SIGTERM closes gracefully.
 */
import { readFileSync } from "node:fs";
import type { Server as HttpsServer } from "node:https";
import { createSecureContext, type SecureContext } from "node:tls";
import { WorkerApi } from "./api.js";
import { RawCache } from "./cache.js";
import { loadConfig, type Config } from "./config.js";
import { Guard } from "./guard.js";
import { certInfo, startHealthServer, startPublicHealthServer, type HealthSource } from "./health.js";
import { ImapServers } from "./imap/server.js";
import { log, setLogLevel } from "./log.js";
import { ChangeWatcher } from "./notifier.js";
import { SmtpServers } from "./smtp/server.js";
import { Importer } from "./importer/loop.js";
import { openSource } from "./importer/source.js";

export interface Gateway {
  cfg: Config;
  imap: ImapServers;
  smtp: SmtpServers;
  watcher: ChangeWatcher;
  stop(): Promise<void>;
}

function readTls(cfg: Config): { key: Buffer; cert: Buffer } | null {
  try {
    return { key: readFileSync(cfg.tlsKey), cert: readFileSync(cfg.tlsCert) };
  } catch {
    return null;
  }
}

export async function startGateway(cfg: Config = loadConfig()): Promise<Gateway> {
  setLogLevel(cfg.logLevel);
  const started = Date.now();
  const api = new WorkerApi(cfg.apiBase || "http://127.0.0.1:1", cfg.sharedSecret || "disabled".repeat(8));
  const watcher = new ChangeWatcher(api, cfg.pollIntervalMs);
  const guard = new Guard(cfg.maxConnectionsPerIp, cfg.maxConnectionsTotal, cfg.authFailuresBeforeBlock, cfg.blockMinutes * 60_000);
  const cache = new RawCache(cfg.rawCacheMb * 1024 * 1024);
  let material = readTls(cfg);
  let secureContext: SecureContext | null = material ? createSecureContext({ ...material, minVersion: "TLSv1.2" }) : null;
  let apiHealth: { ok: boolean; at: string | null; error: string | null; purge?: boolean } = { ok: false, at: null, error: null };

  const imap = new ImapServers({ cfg, api, watcher, guard, cache, secureContext: () => secureContext });
  const smtp = new SmtpServers({ cfg, api, guard });

  const listeners: Record<string, string> = {};
  const tryListen = async (name: string, port: number, fn: () => Promise<void>) => {
    if (!port) return;
    try {
      await fn();
      listeners[name] = `:${port}`;
    } catch (err) {
      listeners[name] = `error: ${err instanceof Error ? err.message : String(err)}`;
      log.error("listen_failed", { proto: name, port, error: listeners[name] });
    }
  };

  if (material) {
    const m = material;
    await tryListen("imaps", cfg.imapsPort, () => imap.listenTls(cfg.imapsPort, cfg.bindHost, m));
    await tryListen("smtps", cfg.smtpsPort, () => smtp.listen(cfg.smtpsPort, cfg.bindHost, true, m));
    await tryListen("submission", cfg.submissionPort, () => smtp.listen(cfg.submissionPort, cfg.bindHost, false, m));
  } else {
    log.warn("tls_missing", { cert: cfg.tlsCert });
    listeners.imaps = listeners.smtps = listeners.submission = "waiting for TLS certificate";
  }
  await tryListen("imap", cfg.imapPort, () => imap.listenPlain(cfg.imapPort, cfg.bindHost));

  if (cfg.mode === "live") watcher.start();

  // Gmail-exit importer: pulls old mail from the user's previous IMAP mailbox into MailVault.
  // Off unless GW_IMPORT=on; reads the source only, writes only through the signed Worker API.
  const importer =
    cfg.mode === "live" && cfg.importEnabled
      ? new Importer({
          claim: (w, n) => api.importClaim(w, n),
          api: api.importApi(),
          open: (job) => openSource(job),
          worker: cfg.workerId,
          concurrency: cfg.importConcurrency,
          pollMs: cfg.importPollMs,
          maxPerSecond: cfg.importMaxPerSecond,
          maxMessageBytes: cfg.importMaxMessageBytes,
        })
      : null;
  importer?.start();

  const checkApi = async () => {
    if (cfg.mode !== "live") return;
    try {
      const h = await api.health();
      apiHealth = { ok: h.ok, at: new Date().toISOString(), error: null, purge: h.purge };
    } catch (err) {
      apiHealth = { ok: false, at: new Date().toISOString(), error: err instanceof Error ? err.message : String(err) };
    }
  };
  await checkApi();
  const apiTimer = setInterval(() => void checkApi(), 60_000);
  apiTimer.unref();

  const source: HealthSource = {
    snapshot: () => {
      const cert = certInfo(material?.cert ?? null);
      const degraded = cfg.mode === "live" && (!apiHealth.ok || !material);
      return {
        status: cfg.mode !== "live" ? "disabled" : degraded ? "degraded" : "ok",
        mode: cfg.mode,
        version: cfg.version,
        uptimeSeconds: Math.floor((Date.now() - started) / 1000),
        hostnames: `${cfg.hostname}, ${cfg.smtpHostname}`,
        listeners,
        tls: cert ?? "missing",
        workerApi: cfg.mode === "live" ? { base: cfg.apiBase, ...apiHealth } : "not configured (disabled mode)",
        push: cfg.mode === "live" ? { websocket: watcher.wsConnected, lastPollOk: watcher.lastOkAt ? new Date(watcher.lastOkAt).toISOString() : null, seq: watcher.seq } : "off",
        sessions: imap.sessions.size,
        guard: guard.stats(),
        cache: cache.stats(),
        importer: importer ? importer.stats() : "off",
      };
    },
  };
  const setup = { imapHost: cfg.hostname, smtpHost: cfg.smtpHostname };
  const health = await startHealthServer(cfg.healthHost, cfg.healthPort, source, setup);
  let publicHealth: HttpsServer | null = null;
  if (cfg.publicHttpsPort && material) {
    const m = material;
    await tryListen("https", cfg.publicHttpsPort, async () => {
      publicHealth = await startPublicHealthServer(cfg.bindHost, cfg.publicHttpsPort, m, source, setup);
    });
  }

  const reload = () => {
    const next = readTls(cfg);
    if (!next) {
      log.warn("tls_reload_failed", { cert: cfg.tlsCert });
      return;
    }
    const hadNone = !material;
    material = next;
    secureContext = createSecureContext({ ...next, minVersion: "TLSv1.2" });
    if (hadNone) {
      log.warn("tls_now_available_restart_needed");
      // First certificate after boot: simplest correct path is a restart (systemd brings us back).
      process.exit(0);
    }
    imap.reloadTls(next);
    smtp.reloadTls(next);
    (publicHealth as HttpsServer | null)?.setSecureContext({ ...next, minVersion: "TLSv1.2" });
    log.info("tls_reloaded", { notAfter: certInfo(next.cert)?.notAfter });
  };

  return {
    cfg,
    imap,
    smtp,
    watcher,
    stop: async () => {
      clearInterval(apiTimer);
      watcher.stop();
      await importer?.stop();
      const ph = publicHealth as HttpsServer | null;
      await Promise.all([
        imap.close(),
        smtp.close(),
        new Promise<void>((r) => health.close(() => r())),
        ph ? new Promise<void>((r) => ph.close(() => r())) : Promise.resolve(),
      ]);
    },
    // exposed for the signal handler below
    ...({ reload } as object),
  } as Gateway & { reload: () => void };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  startGateway()
    .then((gw) => {
      log.info("gateway_started", { mode: gw.cfg.mode, version: gw.cfg.version });
      process.on("SIGHUP", () => (gw as Gateway & { reload: () => void }).reload());
      const stop = () => {
        log.info("gateway_stopping");
        void gw.stop().finally(() => process.exit(0));
        setTimeout(() => process.exit(0), 10_000).unref();
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    })
    .catch((err) => {
      log.error("gateway_start_failed", { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
}
