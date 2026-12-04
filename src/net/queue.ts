import { done } from './backend/cache';
import type { Rec } from './core/records';
import type { PrivRec } from './own';

export type QueueSpace = 'pub' | 'priv';

/** One op written on this device and not yet known to be in Drive; `who` is account and device. */
export interface QueuedOp { id: string; who: string; space: QueueSpace; rec: Rec | PrivRec }

/** Unsent ops, kept so a closed tab loses none of them. */
export interface OpQueue {
  put(ops: readonly QueuedOp[]): Promise<void>;
  list(who: string): Promise<QueuedOp[]>;
  delete(ids: readonly string[]): Promise<void>;
}

export function memoryQueue(): OpQueue & { rows: Map<string, QueuedOp> } {
  const rows = new Map<string, QueuedOp>();
  return {
    rows,
    put: async ops => { for (const op of ops) rows.set(op.id, structuredClone(op)); },
    list: async who => [...rows.values()].filter(r => r.who === who).map(r => structuredClone(r)),
    delete: async ids => { for (const id of ids) rows.delete(id); },
  };
}

const STORE = 'ops';

/** The demo's queue is apart from the real one, as its storage is. */
export const queueDb = (fake: boolean): string => (fake ? 'trove-net-queue-fake' : 'trove-net-queue');

/** Its own database, so the cache's schema never has to move with it. */
export function idbQueue(name: string): Promise<OpQueue> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('who', 'who');
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      const tx = (mode: IDBTransactionMode) => {
        const t = db.transaction(STORE, mode);
        return { t, os: t.objectStore(STORE) };
      };
      resolve({
        put: async ops => { const { t, os } = tx('readwrite'); for (const op of ops) os.put(op); await done(t); },
        list: who => { const { t, os } = tx('readonly'); return done(t, os.index('who').getAll(IDBKeyRange.only(who))); },
        delete: async ids => { const { t, os } = tx('readwrite'); for (const id of ids) os.delete(id); await done(t); },
      });
    };
  });
}
