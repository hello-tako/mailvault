/** Configuration, from the environment (systemd EnvironmentFile=/etc/mail-gateway/gateway.env). */

export type GatewayMode = "live" | "disabled";

export interface Config {
  mode: GatewayMode;
  version: string;
  apiBase: string;
  sharedSecret: string;
  hostname: string;
  smtpHostname: string;
  tlsCert: string;
  tlsKey: string;
  bindHost: string;
  imapsPort: number;
  imapPort: number;
  smtpsPort: number;
  submissionPort: number;
  healthHost: string;
  healthPort: number;
  publicHttpsPort: number;
  pollIntervalMs: number;
  maxConnectionsPerIp: number;
  maxConnectionsTotal: number;
  authFailuresBeforeBlock: number;
  blockMinutes: number;
  rawCacheMb: number;
  maxMessageBytes: number;
  idleTimeoutMs: number;
  preauthTimeoutMs: number;
  logLevel: "debug" | "info" | "warn" | "error";
  trustProxyIps: string[];
  /** Gmail-exit importer: off unless GW_IMPORT=on (and GW_MODE=live). */
  importEnabled: boolean;
  importConcurrency: number;
  importMaxPerSecond: number;
  importPollMs: number;
  importMaxMessageBytes: number;
  workerId: string;
}

function int(name: string, def: number, env: NodeJS.ProcessEnv): number {
  const v = env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.GW_MODE ?? "disabled").toLowerCase() === "live" ? "live" : "disabled";
  const apiBase = (env.GW_API_BASE ?? "").replace(/\/+$/, "");
  const sharedSecret = env.GW_SHARED_SECRET ?? "";
  if (mode === "live") {
    if (!/^https?:\/\//.test(apiBase)) throw new Error("GW_API_BASE must be an http(s) URL in live mode");
    if (sharedSecret.length < 32) throw new Error("GW_SHARED_SECRET must be at least 32 characters in live mode");
    if (apiBase.startsWith("http://") && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(apiBase)) {
      throw new Error("GW_API_BASE must be https unless it is a local worker");
    }
  }
  const level = (env.GW_LOG_LEVEL ?? "info").toLowerCase();
  return {
    mode,
    version: env.GW_VERSION ?? "0.1.0",
    apiBase,
    sharedSecret,
    hostname: env.GW_HOSTNAME ?? "imap.tungjp.store",
    smtpHostname: env.GW_SMTP_HOSTNAME ?? "smtp.tungjp.store",
    tlsCert: env.GW_TLS_CERT ?? "/etc/mail-gateway/tls/fullchain.pem",
    tlsKey: env.GW_TLS_KEY ?? "/etc/mail-gateway/tls/privkey.pem",
    bindHost: env.GW_BIND ?? "::",
    imapsPort: int("GW_IMAPS_PORT", 993, env),
    imapPort: int("GW_IMAP_PORT", 143, env),
    smtpsPort: int("GW_SMTPS_PORT", 465, env),
    submissionPort: int("GW_SUBMISSION_PORT", 587, env),
    healthHost: env.GW_HEALTH_HOST ?? "127.0.0.1",
    healthPort: int("GW_HEALTH_PORT", 8025, env),
    publicHttpsPort: int("GW_PUBLIC_HTTPS_PORT", 0, env),
    pollIntervalMs: Math.max(2000, int("GW_POLL_INTERVAL_MS", 15000, env)),
    maxConnectionsPerIp: int("GW_MAX_CONN_PER_IP", 30, env),
    maxConnectionsTotal: int("GW_MAX_CONN_TOTAL", 2000, env),
    authFailuresBeforeBlock: int("GW_AUTH_FAILS_BEFORE_BLOCK", 10, env),
    blockMinutes: int("GW_BLOCK_MINUTES", 15, env),
    rawCacheMb: int("GW_RAW_CACHE_MB", 256, env),
    maxMessageBytes: int("GW_MAX_MESSAGE_BYTES", 20 * 1024 * 1024, env),
    idleTimeoutMs: int("GW_IDLE_TIMEOUT_MS", 30 * 60_000, env),
    preauthTimeoutMs: int("GW_PREAUTH_TIMEOUT_MS", 60_000, env),
    logLevel: (["debug", "info", "warn", "error"].includes(level) ? level : "info") as Config["logLevel"],
    trustProxyIps: (env.GW_TRUST_PROXY_IPS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    importEnabled: (env.GW_IMPORT ?? "off").toLowerCase() === "on",
    importConcurrency: Math.min(4, Math.max(1, int("GW_IMPORT_CONCURRENCY", 2, env))),
    importMaxPerSecond: Math.min(20, Math.max(1, int("GW_IMPORT_MAX_PER_SECOND", 5, env))),
    importPollMs: Math.max(5_000, int("GW_IMPORT_POLL_MS", 15_000, env)),
    importMaxMessageBytes: int("GW_IMPORT_MAX_MESSAGE_BYTES", 25 * 1024 * 1024, env),
    workerId: (env.GW_WORKER_ID ?? `${(env.HOSTNAME ?? "gw").replace(/[^A-Za-z0-9._-]/g, "")}:${process.pid}`).slice(0, 60),
  };
}
