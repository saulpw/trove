import type { Cache, SourceState } from './backend/cache';
import { limiter } from './backend/rate';
import { BackendError, type Backend, type Bytes, type FileMeta } from './backend/types';
import { decodeOps, importKey } from './core/codec';
import { fold, type Folded } from './core/fold';
import type { Rec } from './core/records';
import { sourceId, type FollowTarget } from './core/share';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Sync tunables; read live, so a change applies from the next decision. */
export const POLICY = {
  downloads: 4,
  listings: 8,
  /** [source quiet for less than, list it every]; first match wins */
  pollTiers: [[7 * DAY, HOUR], [30 * DAY, DAY], [Infinity, 30 * DAY]] as [number, number][],
  /** after a failed listing or download: retryMs, x4 per failure, capped */
  retryMs: 5 * 60_000,
  maxRetryMs: DAY,
  /** download tries per file before it waits for the source's next listing */
  fileTries: 3,
  /** landed files within this window share one fold and one event */
  emitDelayMs: 50,
};

export type SyncPolicy = typeof POLICY;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const BLOCKED_NOTICE = 'Google is rate-limiting your network';

export interface SourceStatus {
  id: string;
  target: FollowTarget;
  /** files in the last listing, and how many of them are downloaded */
  files: number;
  have: number;
  queued: number;
  checking: boolean;
  listedAt: number;
  changedAt: number;
  nextPollAt: number;
  /** listing failures in a row */
  failures: number;
  lastError?: SourceState['lastError'];
  /** records dropped by validation */
  rejected: number;
  /** downloaded files that would not decode (wrong key, damaged, too large) */
  unreadable: number;
}

export interface SyncStatus {
  sources: SourceStatus[];
  queued: number;
  downloading: number;
  /** 0 unless Google refuses downloads from this network */
  blockedUntil: number;
  notice: string | null;
}

export type SyncEvent = { type: 'fold'; folded: Folded } | { type: 'status'; status: SyncStatus };

interface Decoded { records: readonly Rec[]; rejected: number; error?: string }

interface Src {
  state: SourceState;
  /** downloaded files of the current listing, by file ID */
  files: Map<string, Decoded>;
  listing: Promise<void> | null;
  key?: Promise<CryptoKey>;
}

interface Job { src: Src; meta: FileMeta; notBefore: number; tries: number; active: boolean }

export interface SyncDeps {
  backend: Backend;
  cache: Cache;
  clock?: Clock;
  policy?: SyncPolicy;
}

const KIND_RANK = { snapshot: 0, ops: 1, other: 2 };

/** Most recently changed source first; within one, snapshot before ops, newest first. */
const before = (a: Job, b: Job): boolean =>
  (b.src.state.changedAt - a.src.state.changedAt
    || KIND_RANK[a.meta.kind] - KIND_RANK[b.meta.kind]
    || b.meta.modified - a.meta.modified) < 0;

const asBackendError = (e: unknown): BackendError => (e instanceof BackendError ? e : new BackendError('http', (e as Error).message));

const newestModified = (files: readonly FileMeta[]): number => files.reduce((m, f) => Math.max(m, f.modified), 0);

/** Follows -> listings -> paced downloads -> cache -> fold; subscribers see each fold and status change. */
export class SyncEngine {
  readonly clock: Clock;
  readonly policy: SyncPolicy;
  private backend: Backend;
  private cache: Cache;
  private srcs = new Map<string, Src>();
  private jobs = new Map<string, Job>();
  private downloading = 0;
  private blockedUntil = 0;
  private listeners = new Set<(e: SyncEvent) => void>();
  private current: Folded = fold([]);
  private foldDirty = false;
  private emitTimer: unknown = null;
  private wakeTimer: unknown = null;
  private running = false;
  private listRun = limiter(() => this.policy.listings);

  constructor(deps: SyncDeps) {
    this.backend = deps.backend;
    this.cache = deps.cache;
    this.clock = deps.clock ?? systemClock;
    this.policy = deps.policy ?? POLICY;
  }

  /** Fold the cache and emit it, then sync in the background until `stop`. */
  async start(): Promise<void> {
    for (const state of await this.cache.sources()) {
      const s = this.add(state);
      for (const f of await this.cache.filesOf(state.id)) await this.decode(s, f.id, f.bytes);
      this.queueMissing(s);
    }
    this.running = true;
    this.foldDirty = true;
    this.emit();
    this.wake();
  }

  stop(): void {
    this.running = false;
    for (const t of [this.emitTimer, this.wakeTimer]) if (t !== null) this.clock.clearTimeout(t);
    this.emitTimer = this.wakeTimer = null;
  }

  /** Called at once with the current fold and status when started, then on every change. */
  subscribe(fn: (e: SyncEvent) => void): () => void {
    this.listeners.add(fn);
    if (this.running) {
      fn({ type: 'fold', folded: this.current });
      fn({ type: 'status', status: this.status() });
    }
    return () => this.listeners.delete(fn);
  }

  folded(): Folded { return this.current; }

  /** -> the source ID, which is also its author in the fold */
  async follow(target: FollowTarget): Promise<string> {
    const id = sourceId(target);
    if (!this.srcs.has(id)) {
      const s = this.add({ id, target, listing: [], listedAt: 0, changedAt: 0, nextPollAt: 0, failures: 0 });
      await this.cache.putSource(s.state);
      this.changed();
      this.wake();
    }
    return id;
  }

  async unfollow(id: string): Promise<void> {
    if (!this.srcs.delete(id)) return;
    for (const [fid, j] of this.jobs) if (j.src.state.id === id) this.jobs.delete(fid);
    await this.cache.dropSource(id);
    this.foldDirty = true;
    this.changed();
  }

  /** List one source (or all) now, whatever its schedule; resolves when the listing is in. */
  async checkNow(id?: string): Promise<void> {
    const srcs = id === undefined ? [...this.srcs.values()] : [this.srcs.get(id)].filter(s => s !== undefined);
    await Promise.all(srcs.map(s => this.poll(s)));
  }

  status(): SyncStatus {
    const queuedBy = new Map<string, number>();
    for (const j of this.jobs.values()) if (!j.active) queuedBy.set(j.src.state.id, (queuedBy.get(j.src.state.id) ?? 0) + 1);
    const sources = [...this.srcs.values()].map((s): SourceStatus => {
      const { id, target, listing, listedAt, changedAt, nextPollAt, failures, lastError } = s.state;
      let rejected = 0;
      let unreadable = 0;
      for (const f of s.files.values()) {
        rejected += f.rejected;
        if (f.error) unreadable++;
      }
      return {
        id, target, files: listing.length, have: s.files.size, queued: queuedBy.get(id) ?? 0, checking: s.listing !== null,
        listedAt, changedAt, nextPollAt, failures, ...(lastError ? { lastError } : {}), rejected, unreadable,
      };
    });
    const blocked = this.blockedUntil > this.clock.now();
    return {
      sources,
      queued: [...queuedBy.values()].reduce((a, b) => a + b, 0),
      downloading: this.downloading,
      blockedUntil: blocked ? this.blockedUntil : 0,
      notice: blocked ? BLOCKED_NOTICE : null,
    };
  }

  private add(state: SourceState): Src {
    const s: Src = { state, files: new Map(), listing: null };
    this.srcs.set(state.id, s);
    return s;
  }

  private live(s: Src): boolean { return this.srcs.get(s.state.id) === s; }

  private logged(p: Promise<void>): Promise<void> {
    return p.catch(e => console.error('sync:', e));
  }

  private async decode(s: Src, id: string, bytes: Bytes): Promise<void> {
    const t = s.state.target;
    try {
      const key = t.kind === 'drive' && t.key ? await (s.key ??= importKey(t.key)) : undefined;
      s.files.set(id, await decodeOps(bytes, key, this.clock.now()));
    } catch (e) {
      s.files.set(id, { records: [], rejected: 0, error: (e as Error).message });
    }
  }

  private queueMissing(s: Src): void {
    for (const meta of s.state.listing) {
      if (!s.files.has(meta.id) && !this.jobs.has(meta.id)) this.jobs.set(meta.id, { src: s, meta, notBefore: 0, tries: 0, active: false });
    }
  }

  private retryDelay(failures: number): number {
    return Math.min(this.policy.maxRetryMs, this.policy.retryMs * 4 ** Math.max(0, failures - 1));
  }

  private pollEvery(quietMs: number): number {
    const tiers = this.policy.pollTiers;
    return (tiers.find(([under]) => quietMs < under) ?? tiers[tiers.length - 1])[1];
  }

  private poll(s: Src): Promise<void> {
    s.listing ??= this.logged(this.listRun(() => this.relist(s)).finally(() => {
      s.listing = null;
      this.changed();
      this.wake();
    }));
    return s.listing;
  }

  private async relist(s: Src): Promise<void> {
    const st = s.state;
    try {
      const listing = await this.backend.listSource(st.target);
      if (!this.live(s)) return;
      const now = this.clock.now();
      const ids = new Set(listing.map(f => f.id));
      if (!st.listedAt) st.changedAt = Math.min(now, newestModified(listing) || now);
      else if (listing.length !== st.listing.length || st.listing.some(f => !ids.has(f.id))) st.changedAt = now;
      Object.assign(st, { listing, listedAt: now, failures: 0, nextPollAt: now + this.pollEvery(now - st.changedAt) });
      delete st.lastError;
      for (const id of s.files.keys()) if (!ids.has(id)) { s.files.delete(id); this.foldDirty = true; }
      for (const [id, j] of this.jobs) if (j.src === s && !ids.has(id)) this.jobs.delete(id);
      await this.cache.prune(st.id, ids);
      this.queueMissing(s);
    } catch (e) {
      if (!this.live(s)) return;
      const now = this.clock.now();
      st.failures++;
      st.lastError = { code: asBackendError(e).code, message: (e as Error).message, at: now };
      st.nextPollAt = now + this.retryDelay(st.failures);
    }
    if (this.live(s)) await this.cache.putSource(st);
  }

  private nextJob(now: number): Job | null {
    let best: Job | null = null;
    for (const j of this.jobs.values()) if (!j.active && j.notBefore <= now && (!best || before(j, best))) best = j;
    return best;
  }

  private pump(): void {
    const now = this.clock.now();
    while (this.running && this.downloading < this.policy.downloads) {
      const job = this.nextJob(now);
      if (!job) break;
      job.active = true;
      this.downloading++;
      this.logged(this.download(job).finally(() => {
        this.downloading--;
        this.changed();
        this.wake();
      }));
    }
  }

  private async download(job: Job): Promise<void> {
    const { src: s, meta } = job;
    const current = () => this.jobs.get(meta.id) === job;
    let bytes: Bytes;
    try {
      bytes = await this.backend.readFile(s.state.target, meta);
    } catch (e) {
      if (!current()) return;
      job.active = false;
      const be = asBackendError(e);
      const now = this.clock.now();
      if (be.code === 'blocked' || be.code === 'throttled') {
        job.notBefore = now + (be.retryAfterMs ?? this.policy.retryMs);
        if (be.code === 'blocked') this.blockedUntil = Math.max(this.blockedUntil, job.notBefore);
        return;
      }
      s.state.lastError = { code: be.code, message: be.message, at: now };
      if (++job.tries >= this.policy.fileTries) this.jobs.delete(meta.id);
      else job.notBefore = now + this.retryDelay(job.tries);
      return;
    }
    if (!current()) return;
    await this.cache.putFile(s.state.id, meta, bytes, this.clock.now());
    await this.decode(s, meta.id, bytes);
    this.jobs.delete(meta.id);
    this.foldDirty = true;
  }

  private wake(): void {
    if (!this.running) return;
    const now = this.clock.now();
    for (const s of this.srcs.values()) if (!s.listing && s.state.nextPollAt <= now) void this.poll(s);
    this.pump();
    let next = Infinity;
    for (const s of this.srcs.values()) if (!s.listing) next = Math.min(next, s.state.nextPollAt);
    for (const j of this.jobs.values()) if (!j.active && j.notBefore > now) next = Math.min(next, j.notBefore);
    if (this.wakeTimer !== null) this.clock.clearTimeout(this.wakeTimer);
    this.wakeTimer = next === Infinity ? null : this.clock.setTimeout(() => {
      this.wakeTimer = null;
      this.wake();
    }, Math.min(MAX_TIMER_MS, next - now));
  }

  private changed(): void {
    if (!this.running || this.emitTimer !== null) return;
    this.emitTimer = this.clock.setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, this.policy.emitDelayMs);
  }

  private emit(): void {
    if (this.foldDirty) {
      this.foldDirty = false;
      this.current = fold([...this.srcs.values()].map(s => ({
        author: s.state.id, source: s.state.id, records: [...s.files.values()].flatMap(f => f.records),
      })));
      this.send({ type: 'fold', folded: this.current });
    }
    this.send({ type: 'status', status: this.status() });
  }

  private send(e: SyncEvent): void {
    for (const fn of this.listeners) {
      try { fn(e); } catch (err) { console.error('sync listener:', err); }
    }
  }
}
