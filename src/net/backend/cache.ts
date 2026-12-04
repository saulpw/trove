import type { FollowTarget } from '../core/share';
import type { BackendErrorCode, Bytes, FileMeta } from './types';

/** A downloaded file, kept until its source's listing drops it. */
export interface CachedFile { id: string; source: string; sha256?: string; bytes: Bytes; at: number }

export interface SourceState {
  /** `sourceId(target)` */
  id: string;
  target: FollowTarget;
  /** the last full listing */
  listing: FileMeta[];
  listedAt: number;
  /** when a listing last differed from the one before */
  changedAt: number;
  nextPollAt: number;
  failures: number;
  lastError?: { code: BackendErrorCode; message: string; at: number };
  /** first of an unbroken run of 404 listings; other errors neither break nor extend it */
  missingSince?: number;
  /** 404s at least `POLICY.vanishAfterMs` apart: out of the live fold */
  vanished?: boolean;
  /** listed file IDs whose records arrived in the archive seed instead of by download */
  seed?: string[];
}

type Rows = { files: CachedFile; sources: SourceState };
export type StoreName = keyof Rows;

/** The few IndexedDB operations the cache needs, so tests can run on a Map. */
export interface Store {
  get<S extends StoreName>(store: S, id: string): Promise<Rows[S] | undefined>;
  /** `source` narrows `files` to one source */
  getAll<S extends StoreName>(store: S, source?: string): Promise<Rows[S][]>;
  put<S extends StoreName>(store: S, row: Rows[S]): Promise<void>;
  delete(store: StoreName, ids: readonly string[]): Promise<void>;
}

export function memoryStore(): Store {
  const maps = { files: new Map<string, CachedFile>(), sources: new Map<string, SourceState>() };
  const m = <S extends StoreName>(s: S) => maps[s] as unknown as Map<string, Rows[S]>;
  return {
    get: async (s, id) => structuredClone(m(s).get(id)),
    getAll: async (s, source) => [...m(s).values()]
      .filter(r => source === undefined || (r as CachedFile).source === source).map(r => structuredClone(r)),
    put: async (s, row) => { m(s).set(row.id, structuredClone(row)); },
    delete: async (s, ids) => { for (const id of ids) maps[s].delete(id); },
  };
}

const DB_NAME = 'trove-net';
const DB_VERSION = 1;

export function done<T>(tx: IDBTransaction, req?: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req?.result as T);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

export function idbStore(name = DB_NAME): Promise<Store> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' }).createIndex('source', 'source');
      if (!db.objectStoreNames.contains('sources')) db.createObjectStore('sources', { keyPath: 'id' });
    };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      const tx = (s: StoreName, mode: IDBTransactionMode) => {
        const t = db.transaction(s, mode);
        return { t, os: t.objectStore(s) };
      };
      resolve({
        get: (s, id) => { const { t, os } = tx(s, 'readonly'); return done(t, os.get(id)); },
        getAll: (s, source) => {
          const { t, os } = tx(s, 'readonly');
          return done(t, source === undefined ? os.getAll() : os.index('source').getAll(IDBKeyRange.only(source)));
        },
        put: async (s, row) => { const { t, os } = tx(s, 'readwrite'); os.put(row); await done(t); },
        delete: async (s, ids) => { const { t, os } = tx(s, 'readwrite'); for (const id of ids) os.delete(id); await done(t); },
      });
    };
  });
}

/** Drop the whole cache, as sign-out does: what one account follows must not show to the next. */
export function deleteStore(name = DB_NAME): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/** Ask the browser not to evict the cache under storage pressure; false when it declines or can't. */
export async function requestPersist(): Promise<boolean> {
  const s = globalThis.navigator?.storage;
  if (!s?.persist) return false;
  try {
    return (await s.persisted()) || (await s.persist());
  } catch {
    return false;
  }
}

/** Published files never change under their ID, so a hit is good forever unless Drive lists other bytes. */
export class Cache {
  constructor(private store: Store) {}

  async file(meta: FileMeta): Promise<Bytes | null> {
    const hit = await this.store.get('files', meta.id);
    if (!hit || (meta.sha256 && hit.sha256 && hit.sha256 !== meta.sha256)) return null;
    return hit.bytes;
  }

  async putFile(source: string, meta: FileMeta, bytes: Bytes, now = Date.now()): Promise<void> {
    const row: CachedFile = { id: meta.id, source, bytes, at: now };
    if (meta.sha256) row.sha256 = meta.sha256;
    await this.store.put('files', row);
  }

  filesOf(source?: string): Promise<CachedFile[]> { return this.store.getAll('files', source); }

  /** After a full listing: drop the source's files it no longer holds (compacted away).  -> dropped IDs */
  async prune(source: string, liveIds: ReadonlySet<string>): Promise<string[]> {
    const gone = (await this.filesOf(source)).map(f => f.id).filter(id => !liveIds.has(id));
    if (gone.length) await this.store.delete('files', gone);
    return gone;
  }

  source(id: string): Promise<SourceState | undefined> { return this.store.get('sources', id); }
  sources(): Promise<SourceState[]> { return this.store.getAll('sources'); }
  putSource(state: SourceState): Promise<void> { return this.store.put('sources', state); }

  /** Unfollow: the source's state and every file from it. */
  async dropSource(id: string): Promise<void> {
    await this.prune(id, new Set());
    await this.store.delete('sources', [id]);
  }
}
