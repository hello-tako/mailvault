/**
 * SourceSession on imapflow: a read-only IMAP client for the user's old mailbox.
 *
 * - Connects to the address resolvePublic() vetted, with SNI + certificate verification
 *   against the host name the user typed (never `rejectUnauthorized: false`).
 * - Port 143 requires STARTTLS (doSTARTTLS: true): the password never crosses in the clear.
 * - Folders are opened readOnly (EXAMINE) and bodies fetched as BODY.PEEK[] via `source`.
 */
import { ImapFlow } from "imapflow";
import type { ClaimedJob, SourceEnvelope, SourceFolder, SourceSession } from "./runner.js";
import { resolvePublic, type Resolver } from "./guard.js";

export interface SourceOptions {
  resolver?: Resolver;
  connectTimeoutMs?: number;
  /** Tests only: connect to this address instead of the vetted one, and skip the guard. */
  unsafeTestAddress?: string;
  /** Tests only: accept the test server's self-signed certificate. */
  unsafeTestTls?: boolean;
}

export async function openSource(job: ClaimedJob, opts: SourceOptions = {}): Promise<SourceSession> {
  const address = opts.unsafeTestAddress ?? (await resolvePublic(job.host, opts.resolver));
  const client = new ImapFlow({
    host: address,
    servername: job.host,
    port: job.port,
    secure: job.security === "tls",
    doSTARTTLS: job.security === "starttls" ? true : undefined,
    auth: { user: job.username, pass: job.password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: opts.connectTimeoutMs ?? 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 5 * 60_000,
    tls: { servername: job.host, minVersion: "TLSv1.2", ...(opts.unsafeTestTls ? { rejectUnauthorized: false } : {}) },
    clientInfo: { name: "MailVault importer", vendor: "MailVault" },
  } as ConstructorParameters<typeof ImapFlow>[0]);
  await client.connect();

  let opened: string | null = null;

  return {
    async listFolders(): Promise<SourceFolder[]> {
      const list = await client.list();
      return list.map((f) => ({
        path: f.path,
        specialUse: f.specialUse ?? null,
        noselect: f.flags.has("\\Noselect") || f.flags.has("\\NonExistent"),
      }));
    },
    async open(path: string) {
      const box = await client.mailboxOpen(path, { readOnly: true });
      opened = path;
      return { uidvalidity: Number(box.uidValidity) };
    },
    async searchUids(sinceDate: string | null) {
      if (!opened) throw new Error("no folder open");
      const res = await client.search(sinceDate ? { since: new Date(`${sinceDate}T00:00:00Z`) } : { all: true }, { uid: true });
      return (Array.isArray(res) ? res : []).sort((a, b) => a - b);
    },
    async envelopes(uids: number[]): Promise<SourceEnvelope[]> {
      if (uids.length === 0) return [];
      const out: SourceEnvelope[] = [];
      for await (const m of client.fetch(uids.join(","), { uid: true, size: true, flags: true, internalDate: true, envelope: true }, { uid: true })) {
        const d = m.internalDate ? new Date(m.internalDate) : null;
        out.push({
          uid: m.uid,
          size: m.size ?? 0,
          flags: [...(m.flags ?? new Set<string>())].map((f) => f.replace(/^\\/, "").toLowerCase()),
          internalDate: d && !Number.isNaN(d.getTime()) ? d.toISOString() : null,
          messageId: m.envelope?.messageId ?? null,
        });
      }
      return out;
    },
    async raw(uid: number) {
      const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!m || !m.source) throw new Error(`message ${uid} vanished`);
      return m.source;
    },
    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}
