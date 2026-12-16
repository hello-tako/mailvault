import type { Label, MessageSummary, ThreadSummary } from "@mailvault/shared";

/**
 * Phase 4: Local-First IndexedDB Cache + Delta Sync store (`mailvault-local-v1`).
 *
 * Persists message summaries, denormalized threads, labels, and the monotonic `lastSeq`
 * cursor locally in IndexedDB so switching tabs/views renders instantaneously while
 * `GET /api/sync/delta?sinceSeq=...` applies only incremental updates.
 *
 * Falls back cleanly to an in-memory Map when `indexedDB` is unavailable (SSR, Node tests,
 * or private browsing modes that restrict IndexedDB).
 */

const DB_NAME = "mailvault-local-v1";
const DB_VERSION = 1;
const STORE_MESSAGES = "messages";
const STORE_THREADS = "threads";
const STORE_LABELS = "labels";
const STORE_META = "meta";

export interface DeltaSyncPayload {
  currentSeq: number;
  nextSeq: number;
  hasMore: boolean;
  messages: MessageSummary[];
  deletedMessageIds: string[];
  threads: ThreadSummary[];
  deletedThreadIds: string[];
  labels: Label[];
  deletedLabelIds: string[];
}

export interface LocalCacheSnapshot {
  lastSeq: number;
  messages: MessageSummary[];
  threads: ThreadSummary[];
  labels: Label[];
}

interface CacheBackend {
  getAll<T>(store: string): Promise<T[]>;
  putMany<T extends { id: string }>(store: string, items: T[]): Promise<void>;
  deleteMany(store: string, ids: string[]): Promise<void>;
  getMeta<T>(key: string): Promise<T | null>;
  setMeta(key: string, value: unknown): Promise<void>;
  clearAll(): Promise<void>;
}

function createMemoryBackend(): CacheBackend {
  const stores = new Map<string, Map<string, unknown>>([
    [STORE_MESSAGES, new Map()],
    [STORE_THREADS, new Map()],
    [STORE_LABELS, new Map()],
    [STORE_META, new Map()],
  ]);
  const bucket = (name: string) => {
    let m = stores.get(name);
    if (!m) {
      m = new Map();
      stores.set(name, m);
    }
    return m;
  };
  return {
    async getAll<T>(store: string): Promise<T[]> {
      return [...bucket(store).values()] as T[];
    },
    async putMany<T extends { id: string }>(store: string, items: T[]): Promise<void> {
      const m = bucket(store);
      for (const item of items) m.set(item.id, item);
    },
    async deleteMany(store: string, ids: string[]): Promise<void> {
      const m = bucket(store);
      for (const id of ids) m.delete(id);
    },
    async getMeta<T>(key: string): Promise<T | null> {
      const val = bucket(STORE_META).get(key);
      return val === undefined ? null : (val as T);
    },
    async setMeta(key: string, value: unknown): Promise<void> {
      bucket(STORE_META).set(key, value);
    },
    async clearAll(): Promise<void> {
      for (const m of stores.values()) m.clear();
    },
  };
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
        db.createObjectStore(STORE_MESSAGES, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_THREADS)) {
        db.createObjectStore(STORE_THREADS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_LABELS)) {
        db.createObjectStore(STORE_LABELS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("indexedDB open failed"));
  });
}

function createIdbBackend(): CacheBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = () => {
    if (!dbPromise) dbPromise = openIdb();
    return dbPromise;
  };

  const runTx = <T>(
    storeName: string,
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T> | void,
  ): Promise<T> =>
    db().then(
      (database) =>
        new Promise<T>((resolve, reject) => {
          const tx = database.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          let result: T | undefined;
          const req = work(store);
          if (req) {
            req.onsuccess = () => {
              result = req.result;
            };
          }
          tx.oncomplete = () => resolve(result as T);
          tx.onerror = () => reject(tx.error ?? new Error("indexedDB tx error"));
          tx.onabort = () => reject(tx.error ?? new Error("indexedDB tx aborted"));
        }),
    );

  return {
    getAll<T>(store: string): Promise<T[]> {
      return runTx<T[]>(store, "readonly", (s) => s.getAll());
    },
    async putMany<T extends { id: string }>(store: string, items: T[]): Promise<void> {
      if (items.length === 0) return;
      await runTx<void>(store, "readwrite", (s) => {
        for (const item of items) s.put(item);
      });
    },
    async deleteMany(store: string, ids: string[]): Promise<void> {
      if (ids.length === 0) return;
      await runTx<void>(store, "readwrite", (s) => {
        for (const id of ids) s.delete(id);
      });
    },
    async getMeta<T>(key: string): Promise<T | null> {
      const row = await runTx<{ key: string; value: T } | undefined>(STORE_META, "readonly", (s) =>
        s.get(key),
      );
      return row ? row.value : null;
    },
    async setMeta(key: string, value: unknown): Promise<void> {
      await runTx<void>(STORE_META, "readwrite", (s) => {
        s.put({ key, value });
      });
    },
    async clearAll(): Promise<void> {
      for (const name of [STORE_MESSAGES, STORE_THREADS, STORE_LABELS, STORE_META]) {
        await runTx<void>(name, "readwrite", (s) => {
          s.clear();
        });
      }
    },
  };
}

export class LocalMailCache {
  private readonly backend: CacheBackend;

  constructor(backend?: CacheBackend) {
    this.backend =
      backend ??
      (typeof indexedDB !== "undefined" ? createIdbBackend() : createMemoryBackend());
  }

  async getLastSeq(): Promise<number> {
    try {
      const seq = await this.backend.getMeta<number>("lastSeq");
      return typeof seq === "number" && Number.isFinite(seq) ? seq : 0;
    } catch {
      return 0;
    }
  }

  async cacheMessages(messages: MessageSummary[]): Promise<void> {
    if (messages.length === 0) return;
    try {
      await this.backend.putMany(STORE_MESSAGES, messages);
    } catch {
      /* non-fatal local cache error */
    }
  }

  async getCachedMessages(): Promise<MessageSummary[]> {
    try {
      const rows = await this.backend.getAll<MessageSummary>(STORE_MESSAGES);
      return rows.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
    } catch {
      return [];
    }
  }

  async applyDelta(delta: DeltaSyncPayload): Promise<number> {
    try {
      if (delta.messages.length > 0) await this.backend.putMany(STORE_MESSAGES, delta.messages);
      if (delta.deletedMessageIds.length > 0) {
        await this.backend.deleteMany(STORE_MESSAGES, delta.deletedMessageIds);
      }
      if (delta.threads.length > 0) await this.backend.putMany(STORE_THREADS, delta.threads);
      if (delta.deletedThreadIds.length > 0) {
        await this.backend.deleteMany(STORE_THREADS, delta.deletedThreadIds);
      }
      if (delta.labels.length > 0) await this.backend.putMany(STORE_LABELS, delta.labels);
      if (delta.deletedLabelIds.length > 0) {
        await this.backend.deleteMany(STORE_LABELS, delta.deletedLabelIds);
      }
      await this.backend.setMeta("lastSeq", delta.nextSeq);
      return delta.nextSeq;
    } catch {
      return delta.nextSeq;
    }
  }

  async snapshot(): Promise<LocalCacheSnapshot> {
    try {
      const [lastSeq, messages, threads, labels] = await Promise.all([
        this.getLastSeq(),
        this.getCachedMessages(),
        this.backend.getAll<ThreadSummary>(STORE_THREADS),
        this.backend.getAll<Label>(STORE_LABELS),
      ]);
      return { lastSeq, messages, threads, labels };
    } catch {
      return { lastSeq: 0, messages: [], threads: [], labels: [] };
    }
  }

  async clear(): Promise<void> {
    try {
      await this.backend.clearAll();
    } catch {
      /* ignore */
    }
  }
}

export const localMailCache = new LocalMailCache();
export const createInMemoryMailCache = () => new LocalMailCache(createMemoryBackend());
