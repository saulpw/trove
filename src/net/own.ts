import { CodecError, decodeOps, encodeOps, exportKey, generateKey, gunzip, gzip, importKey } from './core/codec';
import {
  checkRecord, LIMITS, LimitError, newOpId, scanJsonl,
  type AliasRec, type DeleteRec, type LinkRec, type MetaRec, type ProfileField, type ProfileRec, type Rec, type SaveRec, type Vote, type VoteRec,
} from './core/records';
import { compactPresence, type Presence } from './core/fold';
import { formatFollow, parseFollow, sourceId, type FollowTarget } from './core/share';
import { toBase64url } from './core/b64';
import { BackendError, stamp, type Account, type Bytes, type FileMeta, type Owner } from './backend/types';
import type { OpQueue, QueuedOp, QueueSpace } from './queue';
import type { Clock } from './sync';

const DEVICE_KEY = 'trove-net-device';
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PUBLISHED = 'published';

export const COMPACT_AT = { files: 50, bytes: 512 * 1024 };
export const IDLE_MS = 5 * 60_000;
export const ROTATION_CHECK_MS = 10 * 60_000;
export const RETIRE_AFTER_MS = 30 * 60_000;

/** The slice of `localStorage` the device ID needs. */
export interface KV { getItem(key: string): string | null; setItem(key: string, value: string): void }

const browserStorage = (): KV | null => {
  try { return globalThis.localStorage ?? null; } catch { return null; }
};

/** This browser's stable device ID; a fresh one per session when storage is unavailable. */
export function deviceId(kv: KV | null = browserStorage()): string {
  try {
    const have = kv?.getItem(DEVICE_KEY);
    if (have && ID_RE.test(have)) return have;
  } catch { /* storage blocked */ }
  const id = toBase64url(crypto.getRandomValues(new Uint8Array(9)));
  try { kv?.setItem(DEVICE_KEY, id); } catch { /* storage blocked */ }
  return id;
}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** `src` is a `#follow=` fragment, so the key rides along and `parseFollow` validates it. */
export interface FollowRec { type: 'follow'; id: string; ts: number; src: string; v: 1 | 0 }
export interface SettingRec { type: 'setting'; id: string; ts: number; name: string; value: Json }
/** The owner's nickname for a source, keyed by source ID; '' clears it. */
export interface NameRec { type: 'name'; id: string; ts: number; src: string; name: string }
export type PrivRec = FollowRec | SettingRec | NameRec;

export const NAME_MAX = 40;
const SOURCE_RE = /^(drive|url|nc):\S+$/;

/** Trimmed nickname, or null when too long or carrying control characters. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const n = raw.trim().replace(/\s+/g, ' ');
  return n.length <= NAME_MAX && !/[\u0000-\u001f\u007f]/.test(n) ? n : null;
}

export interface Follow { source: string; target: FollowTarget; since: number }

interface Stamped { id: string; ts: number }

const newer = (a: Stamped, b: Stamped): boolean =>
  a.ts !== b.ts ? a.ts > b.ts : a.id !== b.id ? a.id > b.id : JSON.stringify(a) > JSON.stringify(b);

function latestBy<R extends Stamped>(recs: Iterable<R>, key: (r: R) => string): Map<string, R> {
  const out = new Map<string, R>();
  for (const r of recs) {
    const k = key(r);
    const cur = out.get(k);
    if (!cur || newer(r, cur)) out.set(k, r);
  }
  return out;
}

export function checkPrivate(raw: unknown): PrivRec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID_RE.test(r.id) || typeof r.ts !== 'number' || !Number.isSafeInteger(r.ts) || r.ts < 0) return null;
  if (r.type === 'follow') {
    const t = typeof r.src === 'string' ? parseFollow(r.src) : null;
    return t && (r.v === 1 || r.v === 0) ? { type: 'follow', id: r.id, ts: r.ts, src: formatFollow(t, ''), v: r.v } : null;
  }
  if (r.type === 'setting' && typeof r.name === 'string' && r.name && r.name.length <= LIMITS.tag && r.value !== undefined) {
    return { type: 'setting', id: r.id, ts: r.ts, name: r.name, value: r.value as Json };
  }
  if (r.type === 'name' && typeof r.src === 'string' && r.src.length <= LIMITS.url + 4 && SOURCE_RE.test(r.src)) {
    const name = cleanName(r.name);
    return name === null ? null : { type: 'name', id: r.id, ts: r.ts, src: r.src, name };
  }
  return null;
}

const privKey = (r: PrivRec): string => {
  if (r.type === 'setting') return `s ${r.name}`;
  if (r.type === 'name') return `n ${r.src}`;
  const t = parseFollow(r.src);
  return `f ${t ? sourceId(t) : r.src}`;
};

export interface PrivState { follows: Follow[]; settings: Map<string, Json>; names: Map<string, string> }

/** Latest follow and nickname per source, latest setting per name; what a private snapshot keeps. */
export function foldPrivate(recs: Iterable<PrivRec>): PrivState {
  const follows: Follow[] = [];
  const settings = new Map<string, Json>();
  const names = new Map<string, string>();
  for (const r of latestBy(recs, privKey).values()) {
    if (r.type === 'setting') settings.set(r.name, r.value);
    else if (r.type === 'name') { if (r.name) names.set(r.src, r.name); }
    else if (r.v === 1) {
      const target = parseFollow(r.src);
      if (target) follows.push({ source: sourceId(target), target, since: r.ts });
    }
  }
  follows.sort((a, b) => a.since - b.since || a.source.localeCompare(b.source));
  return { follows, settings, names };
}

/** What a record sets for its author: a later record with the same key supersedes it. */
export const recordKey = (r: Rec): string => {
  switch (r.type) {
    case 'link': case 'save': return `e ${r.url}`;
    case 'delete': return `d ${r.url}`;
    case 'vote': return `v ${r.url} ${r.tag}`;
    case 'alias': return `a ${r.from}`;
    case 'meta': return `m ${r.url}`;
    case 'profile': return `p ${r.field}`;
  }
};

/** Records that fold to the same state for one author: superseded ones dropped, edits merged, deletes per `compactPresence`. */
export function compactRecords(recs: Iterable<Rec>, history = false): Rec[] {
  const byUrl = new Map<string, Presence[]>();
  const rest: Rec[] = [];
  for (const r of latestBy(recs, r => r.id).values()) {
    if (r.type === 'link' || r.type === 'save' || r.type === 'delete') {
      const list = byUrl.get(r.url);
      if (list) list.push(r); else byUrl.set(r.url, [r]);
    } else rest.push(r);
  }
  return [...[...byUrl.values()].flatMap(r => compactPresence(r, history)), ...latestBy(rest, recordKey).values()];
}

async function decodePrivate(bytes: Bytes): Promise<PrivRec[]> {
  if (bytes.length > LIMITS.compressedBytes) throw new CodecError('toolarge', 'private file too large');
  const text = new TextDecoder().decode(await gunzip(bytes, LIMITS.fileBytes));
  const out: PrivRec[] = [];
  try {
    await scanJsonl(text, LIMITS.line, raw => {
      const r = checkPrivate(raw);
      if (r) out.push(r);
    });
  } catch (e) {
    throw e instanceof LimitError ? new CodecError('toolarge', e.message) : e;
  }
  return out;
}

const encodePrivate = (recs: readonly PrivRec[]): Promise<Bytes> =>
  gzip(new TextEncoder().encode(recs.map(r => JSON.stringify(r)).join('\n') + '\n'));

/** One place op files live: the public folder or appDataFolder. */
interface Space<R> {
  list(): Promise<FileMeta[]>;
  read(f: FileMeta): Promise<Bytes>;
  append(bytes: Bytes): Promise<FileMeta>;
  snapshot(bytes: Bytes): Promise<FileMeta>;
  trash(id: string): Promise<void>;
  /** from a closing page; null when it can't start */
  keepalive(bytes: Bytes): Promise<FileMeta> | null;
  encode(recs: R[]): Promise<Bytes>;
  decode(bytes: Bytes): Promise<R[]>;
  compact(recs: Iterable<R>): R[];
}

const isGone = (e: unknown): boolean => e instanceof BackendError && e.code === 'notfound';

/** Where a log reports ops queued and ops known to be in Drive, for the durable queue. */
interface Journal {
  put(space: QueueSpace, recs: readonly Stamped[]): void;
  drop(ids: readonly string[]): void;
}

const READS_AT_ONCE = 4;

/** `fn` over `items`, at most `n` running; the first failure rejects once the running ones settle. */
async function pool<T>(items: readonly T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  const runs = Array.from({ length: Math.min(n, items.length) }, worker);
  const failed = (await Promise.allSettled(runs)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

const same = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Records merged by op ID from every file in a space, plus this device's unwritten ones. */
class OpLog<R extends Stamped> {
  readonly recs = new Map<string, R>();
  readonly unreadable = new Set<string>();
  pending: R[] = [];
  private files = new Map<string, R[]>();
  private inDrive = new Set<string>();
  private ready: { of: R[]; bytes: Bytes } | null = null;
  /** the last load's listing, until a compaction outdates it */
  private seen: FileMeta[] | null = null;

  constructor(private space: Space<R>, private name: QueueSpace, private journal: Journal) {}

  add(r: R): void {
    this.recs.set(r.id, r);
    this.pending.push(r);
    this.journal.put(this.name, [r]);
  }

  queue(recs: R[]): void {
    this.pending.push(...recs);
    this.journal.put(this.name, recs);
  }

  /** Ops a closed tab left queued, less what Drive already holds.  -> IDs already in Drive */
  restore(recs: R[]): string[] {
    const sent: string[] = [];
    for (const r of recs) {
      if (this.inDrive.has(r.id)) sent.push(r.id);
      else {
        this.recs.set(r.id, r);
        this.pending.push(r);
      }
    }
    return sent;
  }

  /** Another tab sent these. */
  forget(sent: (id: string) => boolean): void {
    this.pending = this.pending.filter(r => !sent(r.id));
  }

  private landed(fileId: string, recs: R[]): void {
    this.files.set(fileId, recs);
    for (const r of recs) this.inDrive.add(r.id);
    const sent = this.pending.filter(r => this.inDrive.has(r.id)).map(r => r.id);
    if (!sent.length) return;
    this.pending = this.pending.filter(r => !this.inDrive.has(r.id));
    this.journal.drop(sent);
  }

  /** A listed file that 404s was compacted away after listing; the relist shows its snapshot. */
  async load(listed?: FileMeta[]): Promise<FileMeta[]> {
    for (let tries = 0; ; tries++) {
      listed ??= (await this.space.list()).filter(f => f.kind !== 'other');
      let gone = false;
      const todo = listed.filter(f => !this.files.has(f.id) && !this.unreadable.has(f.id));
      // a few reads at once: each is a round trip, and a login waits on all of them
      await pool(todo, READS_AT_ONCE, async f => {
        try {
          const recs = await this.space.decode(await this.space.read(f));
          for (const r of recs) this.recs.set(r.id, r);
          this.landed(f.id, recs);
        } catch (e) {
          if (isGone(e)) gone = true;
          else if (e instanceof CodecError) this.unreadable.add(f.id);
          else throw e;
        }
      });
      if (!gone || tries >= 2) return (this.seen = listed);
      listed = undefined;
    }
  }

  /** A record whose write failed; if the write landed anyway, the next load restores it. */
  discard(id: string): void {
    this.recs.delete(id);
    this.pending = this.pending.filter(r => r.id !== id);
    this.journal.drop([id]);
  }

  async flush(): Promise<void> {
    if (!this.pending.length) return;
    const batch = this.pending.slice();
    this.landed((await this.space.append(await this.space.encode(batch))).id, batch);
  }

  /** Encode the queue ahead of time: a closing page can only start a request synchronously. */
  async prepare(): Promise<void> {
    const of = this.pending.slice();
    const bytes = of.length ? await this.space.encode(of) : null;
    if (same(of, this.pending)) this.ready = bytes && { of, bytes };
  }

  /** Best effort from a closing page; what it misses stays queued for the next open. */
  beacon(): void {
    const r = this.ready;
    if (!r || !same(r.of, this.pending)) return;
    try {
      this.space.keepalive(r.bytes)?.then(f => this.landed(f.id, r.of), () => {});
    } catch { /* keepalive refused outright */ }
  }

  /** Snapshot first, then trash what it covers: a crash between leaves duplicates, never gaps.  Without `due`, whenever there is more than one file to merge. */
  async compact(due?: (ops: FileMeta[]) => boolean): Promise<boolean> {
    const listed = (due && this.seen) || (await this.space.list()).filter(f => f.kind !== 'other');
    const readable = listed.filter(f => !this.unreadable.has(f.id));
    const ops = readable.filter(f => f.kind === 'ops');
    if (due ? !due(ops) : !ops.length && readable.length <= 1) return false;
    await this.load(listed);
    const covered = listed.filter(f => this.files.has(f.id));
    const recs = this.space.compact(this.recs.values());
    this.seen = null;
    const snap = await this.space.snapshot(await this.space.encode(recs));
    this.landed(snap.id, recs);
    for (const f of covered) {
      await this.space.trash(f.id).catch(e => { if (!isGone(e)) throw e; });
      this.files.delete(f.id);
    }
    return true;
  }
}

export interface OwnOptions {
  storage?: KV | null;
  now?: () => number;
  /** the idle write's timer; also `now` unless that is given */
  clock?: Clock;
  /** quiet time after the last change before a background write */
  idleMs?: number;
  /** compact on refresh past either, whatever the files' age */
  compactAt?: { files: number; bytes: number };
  /** where unsent ops outlive the tab; without one they are only in memory */
  queue?: OpQueue;
  /** one flush at a time across tabs; `navigator.locks` where there is one */
  lock?: Lock;
  /** own records or follows changed */
  onChange?: () => void;
  /** `pending()` may have changed */
  onPending?: () => void;
  /** a background write failed; its ops stay queued for the next flush */
  onError?: (e: unknown) => void;
  /** each stage of opening, for the status bar */
  onStep?: (msg: string) => void;
}

export type Lock = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

const browserLock: Lock = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(name, fn) as Promise<T> : fn();
};

const systemTimers: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>),
};

type Fields<R extends Rec> = Omit<R, 'type' | 'id' | 'ts'>;

/** The signed-in owner's trove: own published ops, private follows and settings, recovered from Drive. */
export class OwnTrove {
  readonly device: string;
  private pub: OpLog<Rec>;
  private priv: OpLog<PrivRec>;
  private key = '';
  private cryptoKey: CryptoKey | undefined;
  private timer: unknown = null;
  private readonly clock: Clock;
  private readonly who: string;
  private persisting: Promise<void> = Promise.resolve();
  /** op IDs the queue is known to hold */
  private stored = new Set<string>();
  private preparing = false;
  private chain: Promise<unknown> = Promise.resolve();
  private checkedAt = 0;
  private readonly home: string;
  private retired = new Set<string>();
  private readonly now: () => number;
  private readonly limits: { files: number; bytes: number };
  private listeners = new Set<() => void>();
  private stall = false;

  /** Sign in, then rebuild own state and follows from appDataFolder and the published folder. */
  static async open(owner: Owner, interactive: boolean, opts: OwnOptions = {}): Promise<OwnTrove> {
    opts.onStep?.('connecting to your storage');
    const t = new OwnTrove(owner, await owner.connect(interactive), opts);
    opts.onStep?.('reading your trove');
    // compaction (a write) runs after the login, not before it
    await t.refresh(false);
    opts.onStep?.('checking for unsent changes');
    await t.restore();
    return t;
  }

  /** For the add popup: private state only (the pinned folder and key), so appending downloads nothing published. */
  static async openToAppend(owner: Owner, interactive: boolean, opts: OwnOptions = {}): Promise<OwnTrove> {
    const t = new OwnTrove(owner, await owner.connect(interactive), opts);
    await t.serial(() => t.checkRotation());
    await t.restore();
    return t;
  }

  private constructor(private owner: Owner, public account: Account, private opts: OwnOptions) {
    this.clock = opts.clock ?? systemTimers;
    this.now = opts.now ?? this.clock.now;
    this.limits = opts.compactAt ?? COMPACT_AT;
    this.device = deviceId(opts.storage === undefined ? browserStorage() : opts.storage);
    this.who = `${account.email} ${this.device}`;
    this.home = account.folderId;
    this.pub = this.publishedLog();
    this.priv = new OpLog<PrivRec>({
      list: () => owner.listPrivate(),
      read: f => owner.readPrivate(f.id),
      append: b => owner.writePrivate(this.opsName(), b),
      snapshot: b => owner.writePrivate(`snapshot-${this.device}-${stamp(this.now())}.jsonl.gz`, b),
      trash: id => owner.trash(id),
      keepalive: b => owner.keepalive?.('private', this.opsName(), b) ?? null,
      encode: encodePrivate,
      decode: decodePrivate,
      compact: recs => [...latestBy(recs, privKey).values()],
    }, 'priv', this.journal);
  }

  private opsName(): string { return `ops-${this.device}-${stamp(this.now())}.jsonl.gz`; }

  private readonly journal: Journal = {
    put: (space, recs) => this.persist(async q => {
      await q.put(recs.map(rec => ({ id: rec.id, who: this.who, space, rec }) as QueuedOp));
      for (const r of recs) this.stored.add(r.id);
    }),
    drop: ids => this.persist(async q => {
      await q.delete(ids);
      for (const id of ids) this.stored.delete(id);
    }),
  };

  /** Tells `onPending`, then queues the change in order, so a drop never runs ahead of the put it undoes. */
  private persist(fn: (q: OpQueue) => Promise<void>): void {
    this.opts.onPending?.();
    const q = this.opts.queue;
    if (!q) return;
    this.persisting = this.persisting.then(() => fn(q)).catch(e => console.error('op queue:', e));
  }

  /** What a closed tab left unsent goes out on the idle rule, timed from its last change. */
  private async restore(): Promise<void> {
    const q = this.opts.queue;
    if (!q) return;
    let rows: QueuedOp[];
    try {
      rows = await q.list(this.who);
    } catch (e) {
      console.error('op queue:', e);
      return;
    }
    const now = this.now();
    const pub: Rec[] = [];
    const priv: PrivRec[] = [];
    const bad: string[] = [];
    for (const row of rows.sort((a, b) => a.rec.ts - b.rec.ts)) {
      this.stored.add(row.id);
      const c = row.space === 'pub' ? checkRecord(row.rec, now) : null;
      const p = row.space === 'priv' ? checkPrivate(row.rec) : null;
      if (c?.ok) pub.push(c.rec);
      else if (p) priv.push(p);
      else bad.push(row.id);
    }
    this.journal.drop([...bad, ...this.pub.restore(pub), ...this.priv.restore(priv)]);
    if (!this.pending()) return;
    this.notify();
    this.prepare();
    this.schedule(rows.reduce((t, r) => Math.max(t, r.rec.ts), 0) + this.idleMs - now);
  }

  private publishedLog(): OpLog<Rec> {
    return new OpLog<Rec>({
      list: () => this.owner.listPublished(),
      read: f => this.owner.readPublished(f.id),
      append: b => this.owner.appendOps(this.device, b),
      snapshot: b => this.owner.writeSnapshot(b),
      trash: id => this.owner.trash(id),
      keepalive: b => this.owner.keepalive?.('published', this.opsName(), b) ?? null,
      encode: recs => encodeOps(recs, this.cryptoKey),
      decode: async b => (await decodeOps(b, this.cryptoKey, this.now())).records,
      compact: compactRecords,
    }, 'pub', this.journal);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Re-read both spaces (files already read are immutable, so only new ones download), then compact whatever is due; a failed compaction goes to `onError`. */
  async refresh(waitCompact = true): Promise<void> {
    await this.watch(this.serial(async () => {
      await this.checkRotation();
      await this.pub.load();
      this.notify();
    }), false);
    const compacting = this.compact(false).catch(e => this.opts.onError?.(e));
    if (waitCompact) await compacting;
  }

  /** An ops file from before today (local time), or more of them than the cap allows. */
  private due(ops: FileMeta[]): boolean {
    const today = new Date(this.now()).setHours(0, 0, 0, 0);
    const bytes = ops.reduce((n, f) => n + f.size, 0);
    return ops.length > this.limits.files || bytes > this.limits.bytes || ops.some(f => f.modified < today);
  }

  /** The latest `published` setting pins the current folder on every device; `retired` is the folder it replaced. */
  private pin(): SettingRec | undefined {
    let pin: SettingRec | undefined;
    for (const r of this.priv.recs.values()) if (r.type === 'setting' && r.name === PUBLISHED && (!pin || newer(r, pin))) pin = r;
    return pin;
  }

  /** Re-read private state and follow the pin, or with none the folder `connect` picks; the replaced folder is trashed only once the pin is old.  -> private state changed */
  private async checkRotation(): Promise<boolean> {
    const before = { recs: this.priv.recs.size, folder: this.account.folderId };
    await this.priv.load();
    const pin = this.pin();
    const p = pin?.value as { folderId?: unknown; key?: unknown; retired?: unknown } | undefined;
    const folderId = typeof p?.folderId === 'string' ? p.folderId : this.home;
    const key = folderId === p?.folderId && typeof p.key === 'string' ? p.key : '';
    if (folderId !== this.account.folderId) {
      const account = await this.owner.connect(false, folderId);
      await this.useKey(account.folderId === folderId ? key : '');
      await this.moveTo(account);
    } else {
      await this.useKey(key);
    }
    this.checkedAt = this.now();
    if (pin && typeof p?.retired === 'string' && this.now() - pin.ts >= RETIRE_AFTER_MS) await this.retire(p.retired);
    return this.priv.recs.size !== before.recs || this.account.folderId !== before.folder;
  }

  private async retire(folderId: string): Promise<void> {
    if (folderId === this.account.folderId || this.retired.has(folderId)) return;
    await this.owner.trash(folderId).catch(e => { if (!isGone(e)) throw e; });
    this.retired.add(folderId);
  }

  /** Another device rotated, or this one did: whatever the new folder lacks is queued for it, so ops written late to the old one survive. */
  private async moveTo(account: Account): Promise<void> {
    if (account.folderId === this.account.folderId) return;
    const pending = this.pub.pending;
    const carried = [...this.pub.recs.values()];
    this.account = account;
    this.pub = this.publishedLog();
    if (!carried.length) return;
    await this.pub.load();
    const unwritten = pending.filter(r => !this.pub.recs.has(r.id));
    const skip = new Set([...this.pub.recs.keys(), ...unwritten.map(r => r.id)]);
    const lacking = compactRecords([...this.pub.recs.values(), ...carried]).filter(r => !skip.has(r.id));
    for (const r of carried) this.pub.recs.set(r.id, r);
    this.pub.pending = [...unwritten, ...this.pub.pending];
    this.pub.queue(lacking);
  }

  private async useKey(key: string): Promise<void> {
    if (key === this.key) return;
    this.cryptoKey = key ? await importKey(key) : undefined;
    this.key = key;
  }

  /** What followers pass to `parseFollow`; carries the key when encrypted. */
  get target(): FollowTarget {
    const t: FollowTarget = { ...(this.account.target ?? { kind: 'drive', folderId: this.account.folderId }) };
    if (this.key && t.kind !== 'url') t.key = this.key;
    return t;
  }

  get encrypted(): boolean { return !!this.key; }

  followLink(appBase: string): string { return formatFollow(this.target, appBase); }

  /** Own published records, merged by op ID across devices, unwritten ones included. */
  records(): Rec[] { return [...this.pub.recs.values()]; }

  /** Ops queued but not yet in Drive. */
  pending(): number { return this.pub.pending.length + this.priv.pending.length; }

  /** Files that would not decode (wrong key, damaged); never compacted away. */
  unreadable(): number { return this.pub.unreadable.size + this.priv.unreadable.size; }

  /** Called after own records or follows change; -> unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.opts.onChange?.();
    for (const fn of this.listeners) {
      try { fn(); } catch (e) { console.error('own listener:', e); }
    }
  }

  /** A write or re-read was refused for sign-in: background writes wait for a flush that gets through. */
  get stalled(): boolean { return this.stall; }

  private watch<T>(p: Promise<T>, clears: boolean): Promise<T> {
    return p.then(v => {
      if (clears) this.stall = false;
      return v;
    }, e => {
      if (e instanceof BackendError && e.code === 'auth') this.stall = true;
      throw e;
    });
  }

  private get idleMs(): number { return this.opts.idleMs ?? IDLE_MS; }

  private changed(): void {
    this.notify();
    this.prepare();
    this.schedule(this.idleMs);
  }

  /** Every change restarts the wait, so a burst of edits goes out as one file. */
  private schedule(ms: number): void {
    this.unschedule();
    if (this.stall) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.flush().catch(e => this.opts.onError?.(e));
    }, Math.max(0, ms));
  }

  private unschedule(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private prepare(): void {
    if (this.preparing) return;
    this.preparing = true;
    queueMicrotask(() => {
      this.preparing = false;
      Promise.all([this.pub.prepare(), this.priv.prepare()]).catch(e => console.error('prepare:', e));
    });
  }

  /** The page is closing: start uploads of what was encoded ahead, without waiting on them. */
  beacon(): void {
    if (this.stall) return;
    this.priv.beacon();
    this.pub.beacon();
  }

  private write<R extends Rec>(type: R['type'], fields: object): R {
    const c = checkRecord({ ...fields, type, id: newOpId(), ts: this.now() }, this.now());
    if (!c.ok) throw new Error(`bad ${type}: ${c.error}`);
    this.pub.add(c.rec);
    this.changed();
    return c.rec as R;
  }

  addLink(f: Fields<LinkRec>): LinkRec { return this.write<LinkRec>('link', f); }

  /** Links made elsewhere, IDs kept (trove.jsonl's are content hashes): one this trove already holds is skipped.  -> how many were added */
  importLinks(recs: readonly LinkRec[]): number {
    let n = 0;
    for (const r of recs) {
      if (this.pub.recs.has(r.id)) continue;
      const c = checkRecord(r, this.now());
      if (!c.ok) continue;
      this.pub.add(c.rec);
      n++;
    }
    if (n) this.changed();
    return n;
  }
  save(f: Fields<SaveRec>): SaveRec { return this.write<SaveRec>('save', f); }
  vote(url: string, tag: string, v: Vote, title?: string): VoteRec { return this.write<VoteRec>('vote', { url, tag, v, title }); }
  alias(from: string, to: string, v: Vote): AliasRec { return this.write<AliasRec>('alias', { from, to, v }); }
  deleteLink(url: string): DeleteRec { return this.write<DeleteRec>('delete', { url }); }
  meta(f: Fields<MetaRec>): MetaRec { return this.write<MetaRec>('meta', f); }
  profile(field: ProfileField, value: string): ProfileRec { return this.write<ProfileRec>('profile', { field, value }); }

  private writePrivate(r: Omit<FollowRec, 'id' | 'ts'> | Omit<SettingRec, 'id' | 'ts'> | Omit<NameRec, 'id' | 'ts'>): void {
    const rec = checkPrivate({ ...r, id: newOpId(), ts: this.now() });
    if (!rec) throw new Error(`bad ${r.type}`);
    this.priv.add(rec);
    this.changed();
  }

  follows(): Follow[] { return foldPrivate(this.priv.recs.values()).follows; }

  follow(target: FollowTarget): Follow {
    this.writePrivate({ type: 'follow', src: formatFollow(target, ''), v: 1 });
    return this.follows().find(f => f.source === sourceId(target))!;
  }

  unfollow(target: FollowTarget): void {
    this.writePrivate({ type: 'follow', src: formatFollow(target, ''), v: 0 });
  }

  setting(name: string): Json | undefined { return foldPrivate(this.priv.recs.values()).settings.get(name); }

  setSetting(name: string, value: Json): void { this.writePrivate({ type: 'setting', name, value }); }

  /** source ID -> nickname */
  names(): Map<string, string> { return foldPrivate(this.priv.recs.values()).names; }

  rename(source: string, name: string): void {
    const n = cleanName(name);
    if (n === null) throw new Error(`nickname over ${NAME_MAX} characters`);
    this.writePrivate({ type: 'name', src: source, name: n });
  }

  /** Write queued ops now; the queue holds whatever fails. */
  flush(): Promise<void> {
    this.unschedule();
    const lock = this.opts.lock ?? browserLock;
    return this.watch(this.serial(() => lock(`trove-net-flush ${this.who}`, async () => {
      if (this.now() - this.checkedAt > ROTATION_CHECK_MS && await this.checkRotation()) this.notify();
      await this.persisting;
      await this.dropSentElsewhere();
      await this.priv.flush();
      await this.pub.flush();
      await this.persisting;
    })), true);
  }

  /** An op the queue held and no longer does went out from another tab. */
  private async dropSentElsewhere(): Promise<void> {
    const q = this.opts.queue;
    if (!q || !this.pending()) return;
    let queued: Set<string>;
    try {
      queued = new Set((await q.list(this.who)).map(r => r.id));
    } catch {
      return;
    }
    const sent = (id: string) => this.stored.has(id) && !queued.has(id);
    this.pub.forget(sent);
    this.priv.forget(sent);
    this.opts.onPending?.();
  }

  /** Each space to one snapshot: forced, or only when due.  -> either compacted */
  compact(force = true): Promise<boolean> {
    const due = force ? undefined : (ops: FileMeta[]) => this.due(ops);
    return this.watch(this.serial(async () => {
      const priv = await this.priv.compact(due);
      return (await this.pub.compact(due)) || priv;
    }), false);
  }

  /** Revocation: republish everything to a fresh folder with a new key or none and pin it; the old folder goes RETIRE_AFTER_MS later.
   *  A failure before the pin lands returns this device to the folder Drive's pin names and trashes the unpinned one. */
  async rotate(encrypt: boolean): Promise<FollowTarget> {
    await this.flush();
    return this.serial(async () => {
      await this.pub.load();
      const key = encrypt ? await exportKey(await generateKey()) : '';
      const old = this.account.folderId;
      const account = await this.owner.newPublished();
      const pinId = newOpId();
      try {
        await this.useKey(key);
        await this.moveTo(account);
        this.notify();
        await this.pub.flush();
        this.priv.add({ type: 'setting', id: pinId, ts: this.now(), name: PUBLISHED, value: { folderId: account.folderId, key, retired: old } });
        await this.priv.flush();
      } catch (e) {
        this.priv.discard(pinId);
        this.checkedAt = 0;
        const settled = await this.checkRotation().then(() => true, () => false);
        this.notify();
        if (!settled) throw e;
        if (this.account.folderId === account.folderId) return this.target;
        await this.owner.trash(account.folderId).catch(() => {});
        throw e;
      }
      return this.target;
    });
  }
}
