/**
 * One IMAP connection: the IMAP4rev1 subset Gmail, Outlook, Apple Mail and Thunderbird use,
 * plus IDLE, UIDPLUS, MOVE, SPECIAL-USE, UNSELECT, NAMESPACE, ID, ENABLE, LITERAL+, SASL-IR.
 *
 * The session is stateless apart from the selected mailbox's UID list (the sequence-number map
 * IMAP requires) and flags; everything else is asked of the Worker. Commands run one at a time
 * (the reader is paused while one runs), which keeps untagged responses well ordered.
 */
import type { Socket } from "node:net";
import { TLSSocket, type SecureContext } from "node:tls";
import { ApiError, type Identity, type MailboxStatus, type Session, type WorkerApi } from "../api.js";
import type { RawCache } from "../cache.js";
import type { Config } from "../config.js";
import type { Guard } from "../guard.js";
import { log, logAuthFailure } from "../log.js";
import type { ChangeWatcher } from "../notifier.js";
import { decodeMutf7, encodeMutf7 } from "./mutf7.js";
import { CommandReader, ParseError, joinParts, quote, tokText, tokenize, type Token } from "./parser.js";
import { bodyStructureSexp, envelopeSexp, SectionError, sectionBytes } from "./mime.js";
import { parseSearch, SearchParseError } from "./search.js";
import { parseSeqSet, SeqSetError, seqsToUids, toSeqSet, uidsInSet } from "./seqset.js";

export interface ImapDeps {
  cfg: Config;
  api: WorkerApi;
  watcher: ChangeWatcher;
  guard: Guard;
  cache: RawCache;
  secureContext: () => SecureContext | null;
  onClose?: (s: ImapSession) => void;
}

const FLAG_NAMES: Array<[number, string]> = [
  [1, "\\Seen"],
  [2, "\\Flagged"],
  [4, "\\Answered"],
  [8, "$Forwarded"],
  [16, "\\Draft"],
  [32, "\\Deleted"],
];
const ALL_FLAGS = "\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded";

export function flagsToList(bits: number): string {
  return FLAG_NAMES.filter(([b]) => bits & b)
    .map(([, n]) => n)
    .join(" ");
}

export function flagsFromTokens(tokens: Token[]): number {
  let bits = 0;
  for (const t of tokens) {
    const name = (tokText(t) ?? "").toLowerCase();
    for (const [b, n] of FLAG_NAMES) if (n.toLowerCase() === name) bits |= b;
  }
  return bits;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function imapInternalDate(iso: string): string {
  const d = new Date(iso);
  const t = Number.isNaN(d.getTime()) ? new Date(0) : d;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(t.getUTCDate())}-${MONTHS[t.getUTCMonth()]}-${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} +0000`;
}

class NoError extends Error {
  constructor(
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}
class BadError extends Error {}

interface Selected {
  key: string;
  name: string;
  readOnly: boolean;
  uidvalidity: number;
  uidnext: number;
  uids: number[];
  flags: Map<number, number>;
  ghosts: Set<number>;
  lastSeq: number;
  meta: Map<number, { id: string; size: number; internalDate: string }>;
}

interface FetchItem {
  kind: "UID" | "FLAGS" | "INTERNALDATE" | "RFC822.SIZE" | "ENVELOPE" | "BODYSTRUCTURE" | "BODY" | "SECTION";
  label: string;
  section?: string;
  partial?: [number, number | null];
  setsSeen?: boolean;
}

let sessionCounter = 0;

export class ImapSession {
  readonly id = ++sessionCounter;
  private sock: Socket;
  private reader: CommandReader;
  private state: "notauth" | "auth" | "selected" | "logout" = "notauth";
  private identity: Identity | null = null;
  private selected: Selected | null = null;
  private mailboxCache: { at: number; list: MailboxStatus[] } | null = null;
  private idle: { tag: string; onChange: () => void; keepalive: NodeJS.Timeout } | null = null;
  private syncing: Promise<void> | null = null;
  private closed = false;
  private clientId: string | null = null;

  constructor(
    socket: Socket,
    private readonly ip: string,
    private secure: boolean,
    private readonly deps: ImapDeps,
  ) {
    this.sock = socket;
    this.reader = new CommandReader(
      {
        onCommand: (text, literals) => this.onCommand(text, literals),
        onContinue: () => this.write("+ Ready for literal data\r\n"),
        onTooLarge: () => this.write("* BAD [TOOBIG] Command or literal too large\r\n"),
      },
      64 * 1024,
      deps.cfg.maxMessageBytes + 1024 * 1024,
    );
    this.attach(socket);
    socket.setTimeout(deps.cfg.preauthTimeoutMs);
  }

  get session(): Session | null {
    return this.identity ? { aliasId: this.identity.aliasId, passwordId: this.identity.passwordId } : null;
  }

  private attach(sock: Socket): void {
    this.sock = sock;
    sock.on("data", (chunk: Buffer) => this.reader.feed(chunk));
    sock.on("timeout", () => {
      this.write("* BYE Autologout; idle for too long\r\n");
      this.close();
    });
    sock.on("error", () => this.close());
    sock.on("close", () => this.close());
  }

  start(): void {
    if (this.deps.cfg.mode !== "live") {
      this.write("* BYE [UNAVAILABLE] MailVault IMAP is installed but not enabled yet\r\n");
      this.close();
      return;
    }
    this.write(`* OK [CAPABILITY ${this.capabilities()}] MailVault IMAP ready\r\n`);
  }

  private capabilities(): string {
    const caps = ["IMAP4rev1", "LITERAL+", "SASL-IR", "ID", "ENABLE", "IDLE", "NAMESPACE", "UIDPLUS", "MOVE", "SPECIAL-USE", "UNSELECT", "CHILDREN"];
    if (this.state === "notauth") {
      if (!this.secure) {
        caps.push("STARTTLS", "LOGINDISABLED");
      } else {
        caps.push("AUTH=PLAIN", "AUTH=LOGIN");
      }
    }
    return caps.join(" ");
  }

  private write(data: string | Buffer): void {
    if (this.closed || this.sock.destroyed) return;
    this.sock.write(data);
  }

  private writeParts(parts: Array<string | Buffer>): void {
    this.write(joinParts(parts));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.endIdle(null);
    this.state = "logout";
    try {
      this.sock.end();
      setTimeout(() => this.sock.destroy(), 2000).unref();
    } catch {
      /* already gone */
    }
    this.deps.onClose?.(this);
  }

  shutdown(): void {
    this.write("* BYE Server shutting down\r\n");
    this.close();
  }

  private onCommand(text: string, literals: Buffer[]): void {
    this.reader.paused = true;
    void this.run(text, literals).finally(() => {
      this.reader.paused = false;
      if (!this.closed) this.reader.drain();
    });
  }

  /** Read one line from the client while a command is running (AUTHENTICATE). */
  private readLine(): Promise<string> {
    return new Promise((resolve) => {
      this.reader.lineHandler = (line) => {
        this.reader.lineHandler = null;
        this.reader.paused = true;
        resolve(line);
      };
      this.reader.paused = false;
      this.reader.drain();
    });
  }

  private async run(text: string, literals: Buffer[]): Promise<void> {
    let tokens: Token[];
    try {
      tokens = tokenize(text, literals);
    } catch {
      this.write("* BAD Could not parse command\r\n");
      return;
    }
    const tag = tokText(tokens[0]);
    if (!tag || tokens[0]!.t !== "atom" || !/^[^\s(){%*"\\\]]+$/.test(tag)) {
      this.write("* BAD Missing tag\r\n");
      return;
    }
    let name = (tokText(tokens[1]) ?? "").toUpperCase();
    let args = tokens.slice(2);
    let uid = false;
    if (name === "UID") {
      uid = true;
      name = (tokText(args[0]) ?? "").toUpperCase();
      args = args.slice(1);
    }
    const full = uid ? `UID ${name}` : name;
    try {
      const done = await this.dispatch(tag, name, args, uid);
      if (done !== false) {
        await this.afterCommand(name, uid);
        this.write(`${tag} OK ${typeof done === "string" ? done : `${full} completed`}\r\n`);
      }
    } catch (err) {
      if (err instanceof NoError) {
        this.write(`${tag} NO ${err.code ? `[${err.code}] ` : ""}${err.message}\r\n`);
      } else if (err instanceof BadError || err instanceof ParseError || err instanceof SeqSetError || err instanceof SearchParseError || err instanceof SectionError) {
        this.write(`${tag} BAD ${err.message}\r\n`);
      } else if (err instanceof ApiError) {
        if (err.status === 401 && this.state !== "notauth") {
          this.write("* BYE [AUTHENTICATIONFAILED] This app password was revoked\r\n");
          this.close();
          return;
        }
        if (err.status === 409) {
          this.write(`${tag} NO [${err.code === "TRYCREATE" ? "TRYCREATE" : "CANNOT"}] ${err.message}\r\n`);
        } else if (err.status === 404) {
          this.write(`${tag} NO [NONEXISTENT] ${err.message}\r\n`);
        } else {
          log.warn("imap_api_error", { session: this.id, cmd: full, status: err.status, code: err.code });
          this.write(`${tag} NO [UNAVAILABLE] MailVault is temporarily unreachable, try again shortly\r\n`);
        }
      } else {
        log.error("imap_internal_error", { session: this.id, cmd: full, error: err instanceof Error ? err.stack : String(err) });
        this.write(`${tag} NO [SERVERBUG] Internal error\r\n`);
      }
    }
  }

  private requireAuth(): Session {
    if (this.state === "notauth" || !this.session) throw new BadError("Log in first");
    return this.session;
  }

  private requireSelected(): Selected {
    this.requireAuth();
    if (!this.selected) throw new BadError("Select a mailbox first");
    return this.selected;
  }

  /** Returns false when the command already wrote its own tagged response (or ended the session). */
  private async dispatch(tag: string, name: string, args: Token[], uid: boolean): Promise<string | boolean | void> {
    if (uid && !["FETCH", "STORE", "SEARCH", "COPY", "MOVE", "EXPUNGE"].includes(name)) {
      throw new BadError("Unknown UID command");
    }
    switch (name) {
      case "CAPABILITY":
        this.write(`* CAPABILITY ${this.capabilities()}\r\n`);
        return;
      case "NOOP":
      case "CHECK":
        return;
      case "LOGOUT":
        this.write("* BYE MailVault IMAP signing off\r\n");
        this.write(`${tag} OK LOGOUT completed\r\n`);
        this.close();
        return false;
      case "ID": {
        const list = args[0];
        if (list?.t === "list") {
          const v = list.v.map((t) => tokText(t));
          const i = v.findIndex((x) => x?.toLowerCase() === "name");
          if (i >= 0) this.clientId = (v[i + 1] ?? "").slice(0, 60);
        }
        this.write(`* ID ("name" "MailVault" "vendor" "MailVault" "version" "${this.deps.cfg.version}")\r\n`);
        return;
      }
      case "ENABLE":
        this.requireAuth();
        this.write("* ENABLED\r\n");
        return;
      case "STARTTLS":
        return this.startTls(tag);
      case "LOGIN": {
        if (this.state !== "notauth") throw new BadError("Already logged in");
        if (!this.secure) throw new NoError("PRIVACYREQUIRED", "Use STARTTLS (or port 993) before logging in");
        const user = tokText(args[0]);
        const pass = tokText(args[1]);
        if (!user || pass === null) throw new BadError("LOGIN needs a username and a password");
        await this.authenticate(user, pass);
        return `[CAPABILITY ${this.capabilities()}] Logged in`;
      }
      case "AUTHENTICATE":
        return this.authenticateSasl(args);
      case "NAMESPACE":
        this.requireAuth();
        this.write('* NAMESPACE (("" "/")) NIL NIL\r\n');
        return;
      case "LIST":
      case "LSUB":
      case "XLIST":
        return this.list(name, args);
      case "STATUS":
        return this.status(args);
      case "SELECT":
      case "EXAMINE":
        return this.select(name === "EXAMINE", args);
      case "CREATE":
        return this.create(args);
      case "DELETE":
      case "RENAME":
        this.requireAuth();
        throw new NoError("CANNOT", "Labels are renamed and deleted in the MailVault web app");
      case "SUBSCRIBE":
      case "UNSUBSCRIBE":
        this.requireAuth();
        return;
      case "APPEND":
        return this.append(args);
      case "IDLE":
        return this.startIdle(tag);
      case "CLOSE":
      case "UNSELECT": {
        const sel = this.requireSelected();
        if (name === "CLOSE" && !sel.readOnly) {
          try {
            await this.deps.api.expunge(this.session!, sel.key, null);
          } catch {
            // CLOSE never reports expunge problems; the \Deleted mail simply stays.
          }
        }
        this.selected = null;
        this.state = "auth";
        return;
      }
      case "EXPUNGE":
        return this.expunge(args, uid);
      case "SEARCH":
        return this.search(args, uid);
      case "FETCH":
        return this.fetch(args, uid);
      case "STORE":
        return this.store(args, uid);
      case "COPY":
      case "MOVE":
        return this.copy(args, uid, name === "MOVE");
      default:
        throw new BadError(`Unknown command ${name}`);
    }
  }

  private async afterCommand(name: string, uid: boolean): Promise<void> {
    const sel = this.selected;
    if (!sel || this.state !== "selected") return;
    if (["SELECT", "EXAMINE", "CLOSE", "UNSELECT", "LOGOUT", "IDLE"].includes(name)) return;
    const force = name === "NOOP" || name === "CHECK";
    if (!force && this.deps.watcher.seq === sel.lastSeq) return;
    const allowExpunge = uid || ["NOOP", "CHECK", "EXPUNGE", "MOVE", "COPY", "CREATE", "STATUS", "LIST", "LSUB", "APPEND"].includes(name);
    await this.sync(allowExpunge);
  }

  // --- authentication -------------------------------------------------------------------------

  private async authenticate(user: string, pass: string): Promise<void> {
    const res = await this.deps.api.auth({
      username: user,
      password: pass,
      proto: "imap",
      remoteIp: this.ip,
      client: this.clientId,
    });
    if (!res.ok) {
      logAuthFailure(this.ip, "imap", res.outcome);
      const { delayMs, blocked } = this.deps.guard.fail(this.ip);
      await new Promise((r) => setTimeout(r, delayMs));
      if (blocked) setTimeout(() => this.close(), 50);
      throw new NoError("AUTHENTICATIONFAILED", "Invalid credentials (use a MailVault app password)");
    }
    this.deps.guard.succeed(this.ip);
    this.identity = res.identity;
    this.state = "auth";
    this.sock.setTimeout(this.deps.cfg.idleTimeoutMs);
    log.info("imap_login", { session: this.id, alias: res.identity.aliasId, ip: this.ip, client: this.clientId });
  }

  private async authenticateSasl(args: Token[]): Promise<string> {
    if (this.state !== "notauth") throw new BadError("Already logged in");
    if (!this.secure) throw new NoError("PRIVACYREQUIRED", "Use STARTTLS (or port 993) before logging in");
    const mech = (tokText(args[0]) ?? "").toUpperCase();
    const decode = (line: string): string => {
      if (line.trim() === "*") throw new BadError("AUTHENTICATE cancelled");
      return Buffer.from(line.trim(), "base64").toString("utf8");
    };
    if (mech === "PLAIN") {
      let ir = tokText(args[1]);
      if (ir === null || ir === "") {
        this.write("+ \r\n");
        ir = await this.readLine();
      }
      const parts = decode(ir === "=" ? "" : ir).split("\u0000");
      if (parts.length !== 3) throw new BadError("Malformed PLAIN response");
      await this.authenticate(parts[1]!, parts[2]!);
      return `[CAPABILITY ${this.capabilities()}] Logged in`;
    }
    if (mech === "LOGIN") {
      let user = tokText(args[1]);
      if (user === null) {
        this.write("+ VXNlcm5hbWU6\r\n");
        user = await this.readLine();
      }
      const username = decode(user);
      this.write("+ UGFzc3dvcmQ6\r\n");
      const password = decode(await this.readLine());
      await this.authenticate(username, password);
      return `[CAPABILITY ${this.capabilities()}] Logged in`;
    }
    throw new NoError("CANNOT", "Unsupported authentication mechanism");
  }

  private async startTls(tag: string): Promise<false> {
    if (this.secure) throw new BadError("TLS is already active");
    const ctx = this.deps.secureContext();
    if (!ctx) throw new NoError("UNAVAILABLE", "TLS is not available right now");
    this.write(`${tag} OK Begin TLS negotiation now\r\n`);
    const plain = this.sock;
    plain.removeAllListeners("data");
    plain.removeAllListeners("timeout");
    plain.removeAllListeners("error");
    plain.removeAllListeners("close");
    const secure = new TLSSocket(plain, { isServer: true, secureContext: ctx });
    this.reader = new CommandReader(
      {
        onCommand: (text, literals) => this.onCommand(text, literals),
        onContinue: () => this.write("+ Ready for literal data\r\n"),
        onTooLarge: () => this.write("* BAD [TOOBIG] Command or literal too large\r\n"),
      },
      64 * 1024,
      this.deps.cfg.maxMessageBytes + 1024 * 1024,
    );
    this.reader.paused = true;
    this.secure = true;
    this.attach(secure);
    secure.setTimeout(this.deps.cfg.preauthTimeoutMs);
    return false;
  }

  // --- mailboxes ------------------------------------------------------------------------------

  private async mailboxes(maxAgeMs = 3000): Promise<MailboxStatus[]> {
    const s = this.requireAuth();
    if (this.mailboxCache && Date.now() - this.mailboxCache.at < maxAgeMs) return this.mailboxCache.list;
    const res = await this.deps.api.mailboxes(s);
    this.mailboxCache = { at: Date.now(), list: res.mailboxes };
    return res.mailboxes;
  }

  private async findMailbox(raw: Token | undefined): Promise<MailboxStatus | null> {
    const text = tokText(raw);
    if (text === null) throw new BadError("Missing mailbox name");
    const name = decodeMutf7(text);
    const list = await this.mailboxes();
    if (name.toUpperCase() === "INBOX") return list.find((m) => m.key === "INBOX") ?? null;
    return list.find((m) => m.name === name) ?? list.find((m) => m.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  private async list(cmd: string, args: Token[]): Promise<void> {
    this.requireAuth();
    let i = 0;
    let specialOnly = false;
    if (args[0]?.t === "list") {
      specialOnly = args[0].v.some((t) => tokText(t)?.toUpperCase() === "SPECIAL-USE");
      i = 1;
    }
    const ref = tokText(args[i]) ?? "";
    const patTok = args[i + 1];
    const patterns = patTok?.t === "list" ? patTok.v.map((t) => tokText(t) ?? "") : [tokText(patTok) ?? ""];
    const word = cmd === "XLIST" ? "XLIST" : cmd;
    if (patterns.length === 1 && patterns[0] === "") {
      this.write(`* ${word} (\\Noselect) "/" ""\r\n`);
      return;
    }
    const list = await this.mailboxes(cmd === "LIST" ? 3000 : 10000);
    const entries: Array<{ name: string; attrs: string[] }> = [];
    const hasLabels = list.some((m) => m.labelId);
    for (const m of list) {
      const attrs = ["\\HasNoChildren"];
      if (m.specialUse) attrs.push(m.specialUse);
      if (cmd === "XLIST" && m.key === "INBOX") attrs.push("\\Inbox");
      entries.push({ name: m.key === "INBOX" ? "INBOX" : encodeMutf7(m.name), attrs });
    }
    if (hasLabels) entries.splice(5, 0, { name: "Labels", attrs: ["\\Noselect", "\\HasChildren"] });
    for (const pattern of patterns) {
      const full = `${ref}${pattern}`;
      const re = new RegExp(
        `^${full
          .split("")
          .map((c) => (c === "*" ? ".*" : c === "%" ? "[^/]*" : c.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
          .join("")}$`,
        "i",
      );
      for (const e of entries) {
        if (!re.test(e.name)) continue;
        if (specialOnly && !e.attrs.some((a) => ["\\Sent", "\\Archive", "\\Trash", "\\Junk", "\\Drafts", "\\All", "\\Flagged"].includes(a))) continue;
        this.writeParts([`* ${word} (${e.attrs.join(" ")}) "/" `, quote(e.name), "\r\n"]);
      }
    }
  }

  private async status(args: Token[]): Promise<void> {
    this.requireAuth();
    this.mailboxCache = null;
    const mb = await this.findMailbox(args[0]);
    if (!mb) throw new NoError("NONEXISTENT", "No such mailbox");
    const items = args[1]?.t === "list" ? args[1].v.map((t) => (tokText(t) ?? "").toUpperCase()) : [];
    const out: string[] = [];
    for (const it of items) {
      if (it === "MESSAGES") out.push(`MESSAGES ${mb.messages}`);
      else if (it === "UIDNEXT") out.push(`UIDNEXT ${mb.uidnext}`);
      else if (it === "UIDVALIDITY") out.push(`UIDVALIDITY ${mb.uidvalidity}`);
      else if (it === "UNSEEN") out.push(`UNSEEN ${mb.unseen}`);
      else if (it === "RECENT") out.push("RECENT 0");
      else if (it === "SIZE") continue;
    }
    this.writeParts(["* STATUS ", quote(mb.key === "INBOX" ? "INBOX" : encodeMutf7(mb.name)), ` (${out.join(" ")})\r\n`]);
  }

  private async select(readOnly: boolean, args: Token[]): Promise<string> {
    const s = this.requireAuth();
    this.selected = null;
    this.state = "auth";
    this.mailboxCache = null;
    const mb = await this.findMailbox(args[0]);
    if (!mb) throw new NoError("NONEXISTENT", "No such mailbox");
    const res = await this.deps.api.select(s, mb.key);
    const uids = res.entries.map((e) => e[0]);
    const flags = new Map(res.entries);
    this.selected = {
      key: mb.key,
      name: mb.name,
      readOnly,
      uidvalidity: res.uidvalidity,
      uidnext: res.uidnext,
      uids,
      flags,
      ghosts: new Set(),
      lastSeq: res.seq,
      meta: new Map(),
    };
    this.state = "selected";
    this.write(`* FLAGS (${ALL_FLAGS})\r\n`);
    this.write(`* OK [PERMANENTFLAGS (${readOnly ? "" : ALL_FLAGS})] Flags permitted\r\n`);
    this.write(`* ${uids.length} EXISTS\r\n* 0 RECENT\r\n`);
    const firstUnseen = res.entries.findIndex((e) => !(e[1] & 1));
    if (firstUnseen >= 0) this.write(`* OK [UNSEEN ${firstUnseen + 1}] First unseen\r\n`);
    this.write(`* OK [UIDVALIDITY ${res.uidvalidity}] UIDs valid\r\n`);
    this.write(`* OK [UIDNEXT ${res.uidnext}] Predicted next UID\r\n`);
    return `[${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${readOnly ? "EXAMINE" : "SELECT"} completed`;
  }

  private async create(args: Token[]): Promise<void> {
    const s = this.requireAuth();
    const text = tokText(args[0]);
    if (!text) throw new BadError("Missing mailbox name");
    let name = decodeMutf7(text).replace(/\/+$/, "");
    if (/^labels\//i.test(name)) name = name.slice(7);
    if (!name || name.includes("/")) throw new NoError("CANNOT", "Labels are one level deep: Labels/<name>");
    if (["inbox", "sent", "archive", "trash", "junk", "labels"].includes(name.toLowerCase())) {
      throw new NoError("ALREADYEXISTS", "That mailbox already exists");
    }
    if (["drafts", "notes", "templates", "outbox"].includes(name.toLowerCase())) {
      throw new NoError("CANNOT", "Drafts stay on this device; MailVault keeps drafts in its own composer");
    }
    await this.deps.api.createMailbox(s, name);
    this.mailboxCache = null;
  }

  private async append(args: Token[]): Promise<string> {
    this.requireAuth();
    const mb = await this.findMailbox(args[0]);
    const msg = args[args.length - 1];
    if (!msg || msg.t !== "str") throw new BadError("APPEND needs a message literal");
    if (!mb) throw new NoError("TRYCREATE", "No such mailbox");
    if (mb.key === "Sent") {
      // Mail apps file their own copy after sending; MailVault already filed it when the SMTP
      // submission went out, so this copy is acknowledged and dropped (no duplicate in Sent).
      return "APPEND completed (MailVault keeps the copy it sent)";
    }
    throw new NoError("CANNOT", "MailVault only accepts new mail by delivery or by sending it");
  }

  // --- selected-state sync --------------------------------------------------------------------

  /** Pull the mailbox again and tell the client what changed. */
  private async sync(allowExpunge: boolean): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = this.doSync(allowExpunge).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync(allowExpunge: boolean): Promise<void> {
    const sel = this.selected;
    const s = this.session;
    if (!sel || !s) return;
    const res = await this.deps.api.select(s, sel.key);
    if (this.selected !== sel) return;
    if (res.uidvalidity !== sel.uidvalidity) {
      this.write("* BYE [UIDVALIDITY] Mailbox was recreated; please reconnect\r\n");
      this.close();
      return;
    }
    const next = new Map(res.entries);
    // Expunges (only where IMAP allows them to be announced).
    const gone = sel.uids.filter((u) => !next.has(u));
    if (allowExpunge) {
      for (let idx = sel.uids.length - 1; idx >= 0; idx -= 1) {
        const u = sel.uids[idx]!;
        if (!next.has(u)) {
          this.write(`* ${idx + 1} EXPUNGE\r\n`);
          sel.uids.splice(idx, 1);
          sel.flags.delete(u);
          sel.meta.delete(u);
          sel.ghosts.delete(u);
        }
      }
    } else {
      for (const u of gone) sel.ghosts.add(u);
    }
    // Flag changes.
    sel.uids.forEach((u, idx) => {
      const f = next.get(u);
      if (f !== undefined && f !== sel.flags.get(u)) {
        sel.flags.set(u, f);
        this.write(`* ${idx + 1} FETCH (UID ${u} FLAGS (${flagsToList(f)}))\r\n`);
      }
    });
    // Arrivals.
    const known = new Set(sel.uids);
    const added = res.entries.filter(([u]) => !known.has(u) && u > (sel.uids[sel.uids.length - 1] ?? 0));
    if (added.length) {
      for (const [u, f] of added) {
        sel.uids.push(u);
        sel.flags.set(u, f);
      }
      this.write(`* ${sel.uids.length} EXISTS\r\n`);
    }
    sel.uidnext = res.uidnext;
    sel.lastSeq = res.seq;
  }

  private startIdle(tag: string): false {
    const sel = this.requireAuth() && this.selected;
    this.write("+ idling\r\n");
    const onChange = () => {
      if (!this.idle || !this.selected) return;
      if (this.deps.watcher.seq === this.selected.lastSeq) return;
      void this.sync(true).catch((err) => log.warn("idle_sync_failed", { session: this.id, error: String(err) }));
    };
    const keepalive = setInterval(() => this.write("* OK Still here\r\n"), 4 * 60_000);
    keepalive.unref();
    this.idle = { tag, onChange, keepalive };
    this.deps.watcher.on("change", onChange);
    this.reader.lineHandler = (line) => {
      this.endIdle(line);
    };
    // Something may have changed between the last command and IDLE.
    if (sel && this.deps.watcher.seq !== sel.lastSeq) onChange();
    return false;
  }

  private endIdle(line: string | null): void {
    const idle = this.idle;
    if (!idle) return;
    this.idle = null;
    clearInterval(idle.keepalive);
    this.deps.watcher.off("change", idle.onChange);
    this.reader.lineHandler = null;
    if (line === null) return;
    if (line.trim().toUpperCase() === "DONE") this.write(`${idle.tag} OK IDLE terminated\r\n`);
    else this.write(`${idle.tag} BAD Expected DONE\r\n`);
  }

  // --- message commands -------------------------------------------------------------------------

  private targetUids(sel: Selected, set: string, uid: boolean): number[] {
    const live = sel.uids;
    if (uid) return uidsInSet(live, parseSeqSet(set, live.length ? live[live.length - 1]! : 0));
    return seqsToUids(live, parseSeqSet(set, live.length));
  }

  private seqOf(sel: Selected, uid: number): number {
    // Binary search: uids are ascending.
    let lo = 0;
    let hi = sel.uids.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = sel.uids[mid]!;
      if (v === uid) return mid + 1;
      if (v < uid) lo = mid + 1;
      else hi = mid - 1;
    }
    return 0;
  }

  private async search(args: Token[], uid: boolean): Promise<void> {
    const sel = this.requireSelected();
    const node = parseSearch(args, { uids: sel.uids });
    const found = await this.deps.api.search(this.session!, sel.key, node);
    const present = found.filter((u) => sel.flags.has(u));
    const out = uid ? present : present.map((u) => this.seqOf(sel, u)).filter(Boolean);
    this.write(`* SEARCH${out.length ? ` ${out.join(" ")}` : ""}\r\n`);
  }

  private async store(args: Token[], uid: boolean): Promise<void> {
    const sel = this.requireSelected();
    if (sel.readOnly) throw new NoError("READ-ONLY", "Mailbox is read-only");
    const set = tokText(args[0]);
    const item = (tokText(args[1]) ?? "").toUpperCase();
    const m = /^([+-]?)FLAGS(\.SILENT)?$/.exec(item);
    if (!set || !m) throw new BadError("STORE needs a set, FLAGS item and flags");
    const flagTokens = args[2]?.t === "list" ? args[2].v : args.slice(2);
    const bits = flagsFromTokens(flagTokens);
    const mode = m[1] === "+" ? "add" : m[1] === "-" ? "remove" : "set";
    const uids = this.targetUids(sel, set, uid).filter((u) => !sel.ghosts.has(u));
    if (uids.length === 0) return;
    if (mode !== "set" && bits === 0) return;
    const result = await this.deps.api.store(this.session!, sel.key, uids, mode, bits);
    for (const [u, f] of result) {
      sel.flags.set(u, f);
      if (!m[2]) this.write(`* ${this.seqOf(sel, u)} FETCH (FLAGS (${flagsToList(f)})${uid ? ` UID ${u}` : ""})\r\n`);
    }
  }

  private async copy(args: Token[], uid: boolean, move: boolean): Promise<string> {
    const sel = this.requireSelected();
    if (move && sel.readOnly) throw new NoError("READ-ONLY", "Mailbox is read-only");
    const set = tokText(args[0]);
    if (!set) throw new BadError("Missing set");
    const target = await this.findMailbox(args[1]);
    if (!target) throw new NoError("TRYCREATE", "No such mailbox");
    const uids = this.targetUids(sel, set, uid).filter((u) => !sel.ghosts.has(u));
    if (uids.length === 0) return `${move ? "MOVE" : "COPY"} completed (nothing to do)`;
    if (target.key === sel.key) {
      if (move) throw new NoError("CANNOT", "Source and destination are the same");
      return "COPY completed";
    }
    const res = await this.deps.api.copy(this.session!, sel.key, target.key, uids, move);
    this.mailboxCache = null;
    const code = res.mapping.length
      ? `[COPYUID ${res.uidvalidity} ${toSeqSet(res.mapping.map((p) => p[0]))} ${toSeqSet(res.mapping.map((p) => p[1]))}] `
      : "";
    if (move) {
      if (code) this.write(`* OK ${code.trim()} Moved\r\n`);
      await this.sync(true);
      return `${uid ? "UID " : ""}MOVE completed`;
    }
    return `${code}${uid ? "UID " : ""}COPY completed`;
  }

  private async expunge(args: Token[], uid: boolean): Promise<void> {
    const sel = this.requireSelected();
    if (sel.readOnly) throw new NoError("READ-ONLY", "Mailbox is read-only");
    let only: number[] | null = null;
    if (uid) {
      const set = tokText(args[0]);
      if (!set) throw new BadError("UID EXPUNGE needs a set");
      only = this.targetUids(sel, set, true);
    }
    await this.deps.api.expunge(this.session!, sel.key, only);
    this.mailboxCache = null;
    await this.sync(true);
  }

  private parseFetchItems(args: Token[], uid: boolean): FetchItem[] {
    const src = args.length === 1 && args[0]!.t === "list" ? args[0]!.v : args;
    const names: string[] = [];
    for (const t of src) {
      const v = tokText(t);
      if (v === null) throw new BadError("Bad FETCH item");
      const up = v.toUpperCase();
      if (up === "ALL") names.push("FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE");
      else if (up === "FAST") names.push("FLAGS", "INTERNALDATE", "RFC822.SIZE");
      else if (up === "FULL") names.push("FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY");
      else names.push(v);
    }
    const items: FetchItem[] = [];
    if (uid) items.push({ kind: "UID", label: "UID" });
    for (const raw of names) {
      const up = raw.toUpperCase();
      if (["UID", "FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODYSTRUCTURE", "BODY"].includes(up)) {
        if (up === "UID" && uid) continue;
        items.push({ kind: up as FetchItem["kind"], label: up });
        continue;
      }
      if (up === "RFC822") {
        items.push({ kind: "SECTION", label: "RFC822", section: "", setsSeen: true });
        continue;
      }
      if (up === "RFC822.HEADER") {
        items.push({ kind: "SECTION", label: "RFC822.HEADER", section: "HEADER" });
        continue;
      }
      if (up === "RFC822.TEXT") {
        items.push({ kind: "SECTION", label: "RFC822.TEXT", section: "TEXT", setsSeen: true });
        continue;
      }
      if (up === "MODSEQ" || up === "X-GM-MSGID" || up === "X-GM-THRID" || up === "X-GM-LABELS") continue;
      const m = /^(BODY|BODY\.PEEK|BINARY|BINARY\.PEEK)\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?$/i.exec(raw);
      if (!m) throw new BadError(`Unsupported FETCH item ${raw}`);
      const section = m[2]!;
      const peek = m[1]!.toUpperCase().endsWith(".PEEK");
      const base = m[1]!.toUpperCase().startsWith("BINARY") ? "BINARY" : "BODY";
      const start = m[3] !== undefined ? Number(m[3]) : null;
      const len = m[4] !== undefined ? Number(m[4]) : null;
      items.push({
        kind: "SECTION",
        label: `${base}[${section.toUpperCase()}]${start !== null ? `<${start}>` : ""}`,
        section,
        partial: start !== null ? [start, len] : undefined,
        setsSeen: !peek,
      });
    }
    if (!items.some((i) => i.kind === "UID") && uid) items.unshift({ kind: "UID", label: "UID" });
    return items;
  }

  private async fetch(args: Token[], uid: boolean): Promise<void> {
    const sel = this.requireSelected();
    const s = this.session!;
    const set = tokText(args[0]);
    if (!set) throw new BadError("Missing set");
    const items = this.parseFetchItems(args.slice(1), uid);
    if (items.length === 0) throw new BadError("Nothing to fetch");
    const uids = this.targetUids(sel, set, uid).filter((u) => !sel.ghosts.has(u));
    if (uids.length === 0) return;

    const needsRaw = items.some((i) => ["ENVELOPE", "BODYSTRUCTURE", "BODY", "SECTION"].includes(i.kind));
    const needsMeta = needsRaw || items.some((i) => i.kind === "INTERNALDATE" || i.kind === "RFC822.SIZE");
    if (needsMeta) {
      const missing = uids.filter((u) => !sel.meta.has(u));
      if (missing.length) {
        const metas = await this.deps.api.meta(s, sel.key, missing);
        for (const m of metas) sel.meta.set(m.uid, { id: m.id, size: m.size, internalDate: m.internalDate });
      }
    }

    // Reading a body marks it read, like opening it in the web app.
    const setsSeen = !sel.readOnly && items.some((i) => i.setsSeen);
    const seenChanged = new Set<number>();
    if (setsSeen) {
      const unseen = uids.filter((u) => !((sel.flags.get(u) ?? 0) & 1));
      if (unseen.length) {
        const res = await this.deps.api.store(s, sel.key, unseen, "add", 1);
        for (const [u, f] of res) {
          sel.flags.set(u, f);
          seenChanged.add(u);
        }
      }
    }

    const loadRaw = async (u: number) => {
      const meta = sel.meta.get(u);
      if (!meta) return null;
      const cached = this.deps.cache.get(meta.id);
      if (cached) return cached;
      try {
        return this.deps.cache.set(meta.id, await this.deps.api.raw(s, sel.key, u));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    };

    const window = 6;
    const pending: Array<Promise<Awaited<ReturnType<typeof loadRaw>>> | null> = uids.map(() => null);
    const kick = (idx: number) => {
      if (needsRaw && idx < uids.length && !pending[idx]) pending[idx] = loadRaw(uids[idx]!);
    };
    for (let k = 0; k < window; k += 1) kick(k);

    for (let idx = 0; idx < uids.length; idx += 1) {
      const u = uids[idx]!;
      kick(idx + window);
      const entry = needsRaw ? await pending[idx]! : null;
      pending[idx] = null;
      const meta = sel.meta.get(u);
      if ((needsMeta && !meta) || (needsRaw && !entry)) continue; // vanished meanwhile
      const seq = this.seqOf(sel, u);
      if (!seq) continue;
      const parts: Array<string | Buffer> = [`* ${seq} FETCH (`];
      let first = true;
      const add = (...p: Array<string | Buffer>) => {
        if (!first) parts.push(" ");
        first = false;
        parts.push(...p);
      };
      let flagsSent = false;
      for (const it of items) {
        switch (it.kind) {
          case "UID":
            add(`UID ${u}`);
            break;
          case "FLAGS":
            flagsSent = true;
            add(`FLAGS (${flagsToList(sel.flags.get(u) ?? 0)})`);
            break;
          case "INTERNALDATE":
            add(`INTERNALDATE "${imapInternalDate(meta!.internalDate)}"`);
            break;
          case "RFC822.SIZE":
            add(`RFC822.SIZE ${entry ? entry.raw.length : meta!.size}`);
            break;
          case "ENVELOPE":
            add("ENVELOPE ", ...envelopeSexp(this.deps.cache.structure(entry!).headers));
            break;
          case "BODYSTRUCTURE":
            add("BODYSTRUCTURE ", ...bodyStructureSexp(entry!.raw, this.deps.cache.structure(entry!), true));
            break;
          case "BODY":
            add("BODY ", ...bodyStructureSexp(entry!.raw, this.deps.cache.structure(entry!), false));
            break;
          case "SECTION": {
            let bytes = sectionBytes(entry!.raw, this.deps.cache.structure(entry!), it.section ?? "");
            if (it.partial) {
              const [start, len] = it.partial;
              bytes = start >= bytes.length ? Buffer.alloc(0) : bytes.subarray(start, len === null ? undefined : start + len);
            }
            add(`${it.label} {${bytes.length}}\r\n`, bytes);
            break;
          }
        }
      }
      if (seenChanged.has(u) && !flagsSent) add(`FLAGS (${flagsToList(sel.flags.get(u) ?? 0)})`);
      parts.push(")\r\n");
      this.writeParts(parts);
    }
  }
}
