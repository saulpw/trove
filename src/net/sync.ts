import type { Cache, SourceState } from './backend/cache';
import { limiter } from './backend/rate';
import { BackendError, type Backend, type Bytes, type FileMeta } from './backend/types';
import { decodeOps, encodeOps, importKey } from './core/codec';
import { fold, type Folded, type SourceOps } from './core/fold';
import { LIMITS, type Rec } from './core/records';
import { sourceId, targetKey, type FollowTarget } from './core/share';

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
  /** a 404 listing counts as vanished only when another 404 follows at least this long after it */
  vanishAfterMs: HOUR,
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

/** The fold author of the signed-in owner's own records. */
export const SELF = 'self';

/** Where follows live (the owner's private Drive state, or this browser when signed out); `OwnTrove` is one. */
export interface FollowList {
  follows(): readonly { target: FollowTarget }[];
  /** -> unsubscribe */
  subscribe(fn: () => void): () => void;
  /** the owner's published records, folded as author `SELF` */
  records?(): readonly Rec[];
}

const keyOf = targetKey;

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
  /** the last listing found no folder: deleted, or no longer shared */
  vanished: boolean;
  /** files downloaded since this page started, not counting the cache */
  fetched: number;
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

/** One source as the community archive keeps it: state, cursor, and every record its files hold. */
export interface SourceDump {
  id: string;
  target: FollowTarget;
  listing: FileMeta[];
  listedAt: number;
  changedAt: number;
  /** listed file IDs whose records are all in `records`: a restoring device skips downloading them */
  covered: string[];
  records: Rec[];
  vanished: boolean;
}

interface Src {
  state: SourceState;
  /** downloaded files of the current listing, by file ID, plus the archive seed under `seedId` */
  files: Map<string, Decoded>;
  covered: Set<string>;
  listing: Promise<void> | null;
  key?: Promise<CryptoKey>;
  /** files that answered 404 once; the relist that follows shows whether compaction removed them */
  gone: Set<string>;
  /** files downloaded by this engine (not from the cache) */
  fetched?: number;
}

/** `blocked`: waiting out a Google block; any download that lands releases it at once. */
interface Job { src: Src; meta: FileMeta; notBefore: number; tries: number; active: boolean; blocked?: boolean }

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

const seedId = (source: string): string => `seed:${source}`;

const isVanished = (st: SourceState): boolean => !!st.vanished;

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
  /** latest wait Google's block gave; the notice stays up until a download lands */
  private blockedUntil = 0;
  private listeners = new Set<(e: SyncEvent) => void>();
  private current: Folded = fold([]);
  private foldDirty = false;
  private emitTimer: unknown = null;
  private wakeTimer: unknown = null;
  private running = false;
  private listRun = limiter(() => this.policy.listings);
  private list: FollowList | null = null;
  private unsubscribe: (() => void) | null = null;
  private loaded = false;
  private reconciling: Promise<void> = Promise.resolve();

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
      await this.pruneIfComplete(s);
    }
    this.loaded = true;
    await this.reconcile();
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

  /** Follow exactly what `list` holds from now on, and fold its own records as `SELF`; null detaches. */
  use(list: FollowList | null): Promise<void> {
    this.unsubscribe?.();
    this.list = list;
    this.unsubscribe = list?.subscribe(() => { void this.logged(this.reconcile()); }) ?? null;
    return this.reconcile();
  }

  private reconcile(): Promise<void> {
    const run = async () => {
      if (!this.loaded) return;
      this.foldDirty = true;
      if (this.list) {
        const want = new Map(this.list.follows().map(f => [sourceId(f.target), f.target]));
        for (const id of [...this.srcs.keys()]) if (!want.has(id)) await this.unfollow(id);
        for (const t of want.values()) await this.follow(t);
      }
      this.changed();
    };
    this.reconciling = this.reconciling.then(run, run);
    return this.reconciling;
  }

  /** -> the source ID, which is also its author in the fold.  With a list attached, change the list instead. */
  async follow(target: FollowTarget): Promise<string> {
    const id = sourceId(target);
    const have = this.srcs.get(id);
    if (!have) {
      const s = this.add({ id, target, listing: [], listedAt: 0, changedAt: 0, nextPollAt: 0, failures: 0 });
      await this.cache.putSource(s.state);
      this.changed();
      this.wake();
    } else if (keyOf(have.state.target) !== keyOf(target)) {
      have.state.target = target;
      delete have.key;
      for (const f of await this.cache.filesOf(id)) await this.decode(have, f.id, f.bytes);
      await this.cache.putSource(have.state);
      this.foldDirty = true;
      this.changed();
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

  /** Sources with nothing downloaded yet take the archive's records and cursor, so only newer files download. */
  async seed(dumps: readonly SourceDump[]): Promise<string[]> {
    const seeded: string[] = [];
    for (const d of dumps) {
      const id = sourceId(d.target);
      const have = this.srcs.get(id);
      if (id !== d.id || (have && [...have.files.values()].some(f => f.records.length))) continue;
      const listed = new Set(d.listing.map(f => f.id));
      const state: SourceState = {
        id, target: d.target, listing: d.listing, listedAt: d.listedAt, changedAt: d.changedAt, nextPollAt: 0, failures: 0,
        seed: d.covered.filter(f => listed.has(f)),
        ...(d.vanished ? { vanished: true } : {}),
      };
      if (have) for (const [fid, j] of this.jobs) if (j.src === have) this.jobs.delete(fid);
      const s = this.add(state);
      s.covered = new Set(state.seed);
      s.files.set(seedId(id), { records: d.records, rejected: 0 });
      await this.cache.putFile(id, { id: seedId(id), name: '', kind: 'other', size: 0, modified: 0 }, await encodeOps(d.records), this.clock.now());
      await this.cache.putSource(state);
      this.queueMissing(s);
      seeded.push(id);
    }
    if (seeded.length) {
      this.foldDirty = true;
      this.changed();
      this.wake();
    }
    return seeded;
  }

  /** Every followed source, vanished ones included, for the community archive. */
  dump(): SourceDump[] {
    return [...this.srcs.values()].map(s => {
      const { id, target, listing, listedAt, changedAt } = s.state;
      const covered = listing.map(f => f.id).filter(f => s.covered.has(f) || (s.files.has(f) && !s.files.get(f)!.error));
      return {
        id, target, listing, listedAt, changedAt, covered,
        records: [...s.files.values()].flatMap(f => f.records), vanished: isVanished(s.state),
      };
    });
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
        id, target, files: listing.length, have: listing.filter(f => this.has(s, f.id)).length, queued: queuedBy.get(id) ?? 0, checking: s.listing !== null,
        listedAt, changedAt, nextPollAt, failures, ...(lastError ? { lastError } : {}), rejected, unreadable,
        vanished: isVanished(s.state), fetched: s.fetched ?? 0,
      };
    });
    const blocked = [...this.jobs.values()].some(j => j.blocked);
    return {
      sources,
      queued: [...queuedBy.values()].reduce((a, b) => a + b, 0),
      downloading: this.downloading,
      blockedUntil: blocked ? Math.max(this.blockedUntil, this.clock.now()) : 0,
      notice: blocked ? BLOCKED_NOTICE : null,
    };
  }

  private add(state: SourceState): Src {
    const s: Src = { state, files: new Map(), covered: new Set(state.seed), listing: null, gone: new Set() };
    this.srcs.set(state.id, s);
    return s;
  }

  private live(s: Src): boolean { return this.srcs.get(s.state.id) === s; }

  private has(s: Src, fileId: string): boolean { return s.files.has(fileId) || s.covered.has(fileId); }

  private logged(p: Promise<void>): Promise<void> {
    return p.catch(e => console.error('sync:', e));
  }

  private async decode(s: Src, id: string, bytes: Bytes): Promise<void> {
    const t = s.state.target;
    try {
      const key = id !== seedId(s.state.id) && targetKey(t) ? await (s.key ??= importKey(targetKey(t))) : undefined;
      const got = await decodeOps(bytes, key, this.clock.now());
      let held = got.records.length;
      for (const [fid, f] of s.files) if (fid !== id) held += f.records.length;
      if (held > LIMITS.records) throw new Error(`source holds over ${LIMITS.records} records`);
      s.files.set(id, got);
    } catch (e) {
      s.files.set(id, { records: [], rejected: 0, error: (e as Error).message });
    }
  }

  private queueMissing(s: Src): void {
    for (const meta of s.state.listing) {
      if (!this.has(s, meta.id) && !this.jobs.has(meta.id)) this.jobs.set(meta.id, { src: s, meta, notBefore: 0, tries: 0, active: false });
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
    const wasVanished = isVanished(st);
    try {
      const listing = await this.backend.listSource(st.target);
      if (!this.live(s)) return;
      const bytes = listing.reduce((n, f) => n + f.size, 0);
      if (listing.length > LIMITS.files || bytes > LIMITS.sourceBytes) {
        throw new BackendError('toolarge', `source lists ${listing.length} files, ${bytes} bytes; over the limit`);
      }
      const now = this.clock.now();
      const ids = new Set(listing.map(f => f.id));
      if (!st.listedAt) st.changedAt = Math.min(now, newestModified(listing) || now);
      else if (listing.length !== st.listing.length || st.listing.some(f => !ids.has(f.id))) st.changedAt = now;
      Object.assign(st, { listing, listedAt: now, failures: 0, nextPollAt: now + this.pollEvery(now - st.changedAt) });
      delete st.lastError;
      delete st.missingSince;
      delete st.vanished;
      for (const [id, j] of this.jobs) if (j.src === s && !ids.has(id)) this.jobs.delete(id);
      for (const id of s.gone) if (!ids.has(id)) s.gone.delete(id);
      this.queueMissing(s);
      await this.pruneIfComplete(s);
    } catch (e) {
      if (!this.live(s)) return;
      const now = this.clock.now();
      const code = asBackendError(e).code;
      st.failures++;
      st.lastError = { code, message: (e as Error).message, at: now };
      st.nextPollAt = now + this.retryDelay(st.failures);
      if (code === 'notfound' && !st.vanished) {
        if (st.missingSince === undefined) st.missingSince = now;
        else if (now - st.missingSince >= this.policy.vanishAfterMs) st.vanished = true;
        if (!st.vanished) st.nextPollAt = Math.min(st.nextPollAt, st.missingSince + this.policy.vanishAfterMs);
      }
    }
    if (isVanished(st) !== wasVanished) this.foldDirty = true;
    if (this.live(s)) await this.cache.putSource(st);
  }

  /** Files a listing dropped stay folded until every listed file is in, so a compaction never leaves a gap; the seed stays while it covers a listed file. */
  private async pruneIfComplete(s: Src): Promise<void> {
    const ids = new Set(s.state.listing.map(f => f.id));
    if (!s.state.listedAt || [...ids].some(id => !this.has(s, id))) return;
    if (s.covered.size && ![...s.covered].some(id => ids.has(id))) {
      s.covered.clear();
      delete s.state.seed;
      await this.cache.putSource(s.state);
    }
    if (s.covered.size) ids.add(seedId(s.state.id));
    for (const id of s.files.keys()) if (!ids.has(id)) { s.files.delete(id); this.foldDirty = true; }
    await this.cache.prune(s.state.id, ids);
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
        if (be.code === 'blocked') {
          job.blocked = true;
          this.blockedUntil = job.notBefore;
        }
        return;
      }
      if (be.code === 'notfound' && !s.gone.has(meta.id)) {
        s.gone.add(meta.id);
        this.jobs.delete(meta.id);
        void this.poll(s);
        return;
      }
      s.state.lastError = { code: be.code, message: be.message, at: now };
      if (++job.tries >= this.policy.fileTries) this.jobs.delete(meta.id);
      else job.notBefore = now + this.retryDelay(job.tries);
      return;
    }
    if (!current()) return;
    this.resume();
    await this.cache.putFile(s.state.id, meta, bytes, this.clock.now());
    await this.decode(s, meta.id, bytes);
    this.jobs.delete(meta.id);
    // counted with the fold that holds it, so a status never names the download before its profile is in
    s.fetched = (s.fetched ?? 0) + 1;
    this.foldDirty = true;
    if (this.live(s)) await this.pruneIfComplete(s);
  }

  /** Downloads waiting out a block try again now: one landed here, or another tab saw the block end. */
  resume(): void {
    let any = false;
    for (const j of this.jobs.values()) {
      if (!j.blocked) continue;
      j.blocked = false;
      j.notBefore = 0;
      any = true;
    }
    if (!any) return;
    this.blockedUntil = 0;
    this.changed();
    this.wake();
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
      const sources: SourceOps[] = [...this.srcs.values()].filter(s => !isVanished(s.state)).map(s => ({
        author: s.state.id, source: s.state.id, records: [...s.files.values()].flatMap(f => f.records),
      }));
      const own = this.list?.records?.();
      if (own) sources.push({ author: SELF, source: SELF, records: own });
      this.current = fold(sources);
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
