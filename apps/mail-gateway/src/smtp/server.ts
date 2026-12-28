/**
 * SMTP submission: SMTPS on 465 (implicit TLS) and 587 (STARTTLS, required before AUTH).
 * Built on smtp-server (the nodemailer project's server, widely deployed). Only authenticated
 * submission is accepted — this is never an MX and never relays for anyone but the alias.
 */
import { SMTPServer, type SMTPServerAddress, type SMTPServerAuthentication, type SMTPServerSession } from "smtp-server";
import type { Readable } from "node:stream";
import { ApiError, type Identity, type WorkerApi } from "../api.js";
import type { Config } from "../config.js";
import { normalizeIp, type Guard } from "../guard.js";
import { log, logAuthFailure } from "../log.js";

interface Deps {
  cfg: Config;
  api: WorkerApi;
  guard: Guard;
}

type SmtpError = Error & { responseCode?: number };
function smtpError(code: number, message: string): SmtpError {
  const err = new Error(message) as SmtpError;
  err.responseCode = code;
  return err;
}

/** Per-identity send budget on the gateway (the Worker also enforces its daily cap). */
class SendBudget {
  private sent = new Map<string, number[]>();
  constructor(private readonly perHour: number) {}
  take(key: string): boolean {
    const now = Date.now();
    const list = (this.sent.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (list.length >= this.perHour) {
      this.sent.set(key, list);
      return false;
    }
    list.push(now);
    this.sent.set(key, list);
    return true;
  }
}

export class SmtpServers {
  private servers: SMTPServer[] = [];
  private budget = new SendBudget(60);

  constructor(private readonly deps: Deps) {}

  private build(secure: boolean, material: { key: Buffer; cert: Buffer }): SMTPServer {
    const { cfg, api, guard } = this.deps;
    const live = cfg.mode === "live";
    const budget = this.budget;
    const server = new SMTPServer({
      secure,
      key: material.key,
      cert: material.cert,
      minVersion: "TLSv1.2",
      name: cfg.smtpHostname,
      banner: "MailVault submission",
      size: cfg.maxMessageBytes,
      authMethods: ["PLAIN", "LOGIN"],
      authOptional: false,
      allowInsecureAuth: false,
      disabledCommands: [],
      hideSTARTTLS: secure,
      logger: false,
      socketTimeout: 5 * 60_000,
      closeTimeout: 30_000,
      maxClients: cfg.maxConnectionsTotal,
      onConnect(session: SMTPServerSession, cb: (err?: Error | null) => void) {
        if (!live) return cb(smtpError(421, "MailVault SMTP is installed but not enabled yet"));
        const ip = normalizeIp(session.remoteAddress);
        const refusal = guard.admit(ip);
        if (refusal) return cb(smtpError(421, refusal === "blocked" ? "Too many failed logins, try later" : "Too many connections"));
        guard.release(ip); // smtp-server tracks its own sockets; this was an admission check only.
        cb();
      },
      async onAuth(auth: SMTPServerAuthentication, session: SMTPServerSession, cb: (err: Error | null | undefined, res?: { user?: unknown }) => void) {
        const ip = normalizeIp(session.remoteAddress);
        try {
          const res = await api.auth({
            username: auth.username ?? "",
            password: auth.password ?? "",
            proto: "smtp",
            remoteIp: ip,
            client: session.clientHostname?.slice(0, 60) ?? null,
          });
          if (!res.ok) {
            logAuthFailure(ip, "smtp", res.outcome);
            const { delayMs } = guard.fail(ip);
            await new Promise((r) => setTimeout(r, delayMs));
            return cb(smtpError(535, "Authentication failed (use a MailVault app password)"));
          }
          guard.succeed(ip);
          log.info("smtp_login", { alias: res.identity.aliasId, ip });
          cb(null, { user: res.identity });
        } catch (err) {
          log.warn("smtp_auth_unavailable", { error: err instanceof Error ? err.message : String(err) });
          cb(smtpError(454, "MailVault is temporarily unreachable, try again shortly"));
        }
      },
      onMailFrom(address: SMTPServerAddress, session: SMTPServerSession, cb: (err?: Error | null) => void) {
        const id = session.user as Identity | undefined;
        if (!id) return cb(smtpError(530, "Authentication required"));
        if (address.address.trim().toLowerCase() !== id.address.toLowerCase()) {
          return cb(smtpError(550, `You can only send as ${id.address}`));
        }
        cb();
      },
      onRcptTo(_address: SMTPServerAddress, session: SMTPServerSession, cb: (err?: Error | null) => void) {
        if (session.envelope.rcptTo.length >= 50) return cb(smtpError(452, "Too many recipients"));
        cb();
      },
      onData(stream: Readable & { sizeExceeded?: boolean }, session: SMTPServerSession, cb: (err?: Error | null, message?: string) => void) {
        const chunks: Buffer[] = [];
        stream.on("data", (c: Buffer) => chunks.push(c));
        stream.on("error", (err) => cb(smtpError(451, err.message)));
        stream.on("end", async () => {
          if (stream.sizeExceeded) return cb(smtpError(552, "Message exceeds the size limit"));
          const id = session.user as Identity;
          if (!budget.take(id.aliasId)) return cb(smtpError(451, "Sending too fast; try again later"));
          const raw = Buffer.concat(chunks);
          try {
            const res = await api.submit(
              { aliasId: id.aliasId, passwordId: id.passwordId },
              {
                mailFrom: session.envelope.mailFrom ? session.envelope.mailFrom.address : "",
                rcptTo: session.envelope.rcptTo.map((r) => r.address),
              },
              raw,
            );
            if (!res.ok) {
              log.warn("smtp_submit_refused", { alias: id.aliasId, code: res.code });
              return cb(smtpError(res.smtpCode, res.message));
            }
            log.info("smtp_submitted", { alias: id.aliasId, status: res.status });
            cb(null, `Queued as ${res.messageId ?? "accepted"}`);
          } catch (err) {
            if (err instanceof ApiError && err.status === 401) return cb(smtpError(535, "This app password was revoked"));
            log.warn("smtp_submit_failed", { error: err instanceof Error ? err.message : String(err) });
            cb(smtpError(451, "MailVault is temporarily unreachable, try again shortly"));
          }
        });
      },
    });
    server.on("error", (err) => log.warn("smtp_server_error", { error: err.message }));
    return server;
  }

  listen(port: number, host: string, secure: boolean, material: { key: Buffer; cert: Buffer }): Promise<void> {
    const server = this.build(secure, material);
    return new Promise((resolve, reject) => {
      server.server.once("error", reject);
      server.listen(port, host, () => {
        server.server.off("error", reject);
        this.servers.push(server);
        log.info("listening", { proto: secure ? "smtps" : "submission", port });
        resolve();
      });
    });
  }

  reloadTls(material: { key: Buffer; cert: Buffer }): void {
    for (const s of this.servers) s.updateSecureContext({ ...material, minVersion: "TLSv1.2" });
  }

  ports(): number[] {
    return this.servers.map((s) => (s.server.address() as { port: number }).port);
  }

  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}
