/** IMAP listeners: implicit TLS (993) and plain + STARTTLS (143). */
import net from "node:net";
import tls from "node:tls";
import { normalizeIp } from "../guard.js";
import { log } from "../log.js";
import { ImapSession, type ImapDeps } from "./session.js";

export class ImapServers {
  readonly sessions = new Set<ImapSession>();
  private servers: net.Server[] = [];

  constructor(private readonly deps: ImapDeps) {}

  private accept(socket: net.Socket, secure: boolean): void {
    const ip = normalizeIp(socket.remoteAddress);
    const refusal = this.deps.guard.admit(ip);
    if (refusal) {
      try {
        socket.end(`* BYE [UNAVAILABLE] ${refusal === "blocked" ? "Too many failed logins, try later" : "Too many connections"}\r\n`);
      } catch {
        /* gone */
      }
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60_000);
    const session = new ImapSession(socket, ip, secure, {
      ...this.deps,
      onClose: (s) => {
        if (this.sessions.delete(s)) this.deps.guard.release(ip);
      },
    });
    this.sessions.add(session);
    session.start();
  }

  private tlsServers: tls.Server[] = [];

  listenTls(port: number, host: string, material: { key: Buffer; cert: Buffer }): Promise<void> {
    const server = tls.createServer({ ...material, minVersion: "TLSv1.2" }, (socket) => this.accept(socket, true));
    this.tlsServers.push(server);
    server.on("tlsClientError", (err) => log.debug("imaps_tls_error", { error: err.message }));
    return this.listen(server, port, host, "imaps");
  }

  listenPlain(port: number, host: string): Promise<void> {
    const server = net.createServer((socket) => this.accept(socket, false));
    return this.listen(server, port, host, "imap");
  }

  private listen(server: net.Server, port: number, host: string, name: string): Promise<void> {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port, host, ipv6Only: false }, () => {
        server.off("error", reject);
        this.servers.push(server);
        log.info("listening", { proto: name, port: (server.address() as net.AddressInfo).port });
        resolve();
      });
    });
  }

  /** New certificate (renewal): new handshakes use it, open connections keep theirs. */
  reloadTls(material: { key: Buffer; cert: Buffer }): void {
    for (const s of this.tlsServers) s.setSecureContext({ ...material, minVersion: "TLSv1.2" });
  }

  ports(): number[] {
    return this.servers.map((s) => (s.address() as net.AddressInfo).port);
  }

  async close(): Promise<void> {
    for (const s of this.sessions) s.shutdown();
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}
