/**
 * Byte-bounded LRU for raw messages and their parsed MIME trees. Memory only, by design: the VPS
 * keeps no mail at rest. Keyed by MailVault message id (immutable content).
 */
import { parsePart, type Part } from "./imap/mime.js";

interface Entry {
  raw: Buffer;
  part: Part | null;
}

export class RawCache {
  private map = new Map<string, Entry>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(id: string): Entry | undefined {
    const e = this.map.get(id);
    if (e) {
      this.map.delete(id);
      this.map.set(id, e);
    }
    return e;
  }

  set(id: string, raw: Buffer): Entry {
    const existing = this.map.get(id);
    if (existing) return existing;
    const e: Entry = { raw, part: null };
    if (raw.length > this.maxBytes / 4) return e; // never let one message evict everything
    this.map.set(id, e);
    this.bytes += raw.length;
    while (this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.bytes -= this.map.get(oldest)!.raw.length;
      this.map.delete(oldest);
    }
    return e;
  }

  structure(e: Entry): Part {
    if (!e.part) e.part = parsePart(e.raw);
    return e.part;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.map.size, bytes: this.bytes };
  }
}
