/**
 * One JSON object per line on stdout (journald keeps it). Auth failures also print a fixed
 * plain prefix — "MVGW_AUTH_FAIL ip=… proto=…" — that the fail2ban filter matches. No password,
 * message content or subject is ever logged.
 */
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold: Level = "info";

export function setLogLevel(level: Level): void {
  threshold = level;
}

function emit(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  if (ORDER[level] < ORDER[threshold]) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...fields });
  if (level === "error" || level === "warn") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const log = {
  debug: (e: string, f?: Record<string, unknown>) => emit("debug", e, f),
  info: (e: string, f?: Record<string, unknown>) => emit("info", e, f),
  warn: (e: string, f?: Record<string, unknown>) => emit("warn", e, f),
  error: (e: string, f?: Record<string, unknown>) => emit("error", e, f),
};

/** The line fail2ban reads. Keep the format stable: deploy/fail2ban/filter.d/mail-gateway.conf. */
export function logAuthFailure(ip: string, proto: "imap" | "smtp", reason: string): void {
  process.stderr.write(`MVGW_AUTH_FAIL ip=${ip} proto=${proto} reason=${reason}\n`);
}
