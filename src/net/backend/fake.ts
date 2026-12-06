import { fromBase64url, toBase64url } from '../core/b64';
import { encodeOps, importKey } from '../core/codec';
import type { AliasRec, LinkRec, Rec } from '../core/records';
import { sourceId, type FollowTarget } from '../core/share';
import {
  BackendError, fileKind, sha256Hex, stamp,
  type Account, type Backend, type Bytes, type FileMeta, type Held, type Owner,
} from './types';

export type FakeOp = 'list' | 'read' | 'connect' | 'write' | 'private' | 'readown' | 'keepalive';

interface Failure { op: FakeOp; match?: string; error: BackendError; times: number }

export interface FakeDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  email?: string;
  publishedId?: string;
}

const folderKey = (src: FollowTarget): string => (src.kind === 'drive' ? src.folderId : sourceId(src));
const copy = (b: Bytes): Bytes => new Uint8Array(b);

type Stored = { meta: FileMeta; bytes: Bytes };
type StoredJson = [FileMeta, string];
const toJson = (m: Map<string, Stored>): StoredJson[] => [...m.values()].map(e => [e.meta, toBase64url(e.bytes)]);
const fromJson = (rows: StoredJson[]): Map<string, Stored> =>
  new Map(rows.map(([meta, b]) => [meta.id, { meta, bytes: fromBase64url(b) ?? new Uint8Array() }]));

/** A fake's whole state as JSON-safe data: Drive folders, the owner's private files, sign-in, and ID counters. */
export interface FakeDump {
  n: number;
  folders: [string, StoredJson[]][];
  owner: { priv: StoredJson[]; ids: number; pubs: string[]; folderId: string; signedIn: boolean };
}

/** In-memory backend with scriptable latency, failures, and Google's per-IP block; folders keyed as `folderKey`. */
export class FakeBackend implements Backend {
  readonly owner: FakeOwner;
  readonly folders = new Map<string, Map<string, { meta: FileMeta; bytes: Bytes }>>();
  readonly calls: { op: FakeOp; target: string }[] = [];
  latencyMs: number | ((op: FakeOp, target: string) => number) = 0;
  readonly now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private failures: Failure[] = [];
  private blockedUntil = 0;
  private n = 0;
  /** after anything a later `restore` should see changes */
  onWrite: (() => void) | null = null;

  constructor(deps: FakeDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this.owner = new FakeOwner(this, deps.email ?? 'me@example.com', deps.publishedId ?? 'fake-published-folder');
  }

  folder(id: string): Map<string, { meta: FileMeta; bytes: Bytes }> {
    let f = this.folders.get(id);
    if (!f) this.folders.set(id, (f = new Map()));
    return f;
  }

  async addFile(folder: string, name: string, bytes: Bytes, modified = this.now()): Promise<FileMeta> {
    return this.addFileNow(folder, name, bytes, modified, await sha256Hex(bytes));
  }

  /** Synchronous, as a closing page's keepalive upload must be. */
  addFileNow(folder: string, name: string, bytes: Bytes, modified = this.now(), sha256?: string): FileMeta {
    const meta: FileMeta = { id: `fake${String(++this.n).padStart(8, '0')}`, name, kind: fileKind(name), size: bytes.length, modified };
    if (sha256) meta.sha256 = sha256;
    this.folder(folder).set(meta.id, { meta, bytes: copy(bytes) });
    this.onWrite?.();
    return { ...meta };
  }

  removeFile(folder: string, id: string): void {
    this.folders.get(folder)?.delete(id);
    this.onWrite?.();
  }

  dump(): FakeDump {
    return { n: this.n, folders: [...this.folders].map(([id, m]) => [id, toJson(m)]), owner: this.owner.dump() };
  }

  restore(d: FakeDump): void {
    this.n = d.n;
    this.folders.clear();
    for (const [id, rows] of d.folders) this.folders.set(id, fromJson(rows));
    this.owner.restore(d.owner);
  }

  /** The next `times` calls of `op` (whose target or file ID equals `match`, if given) throw `error`. */
  failNext(op: FakeOp, error: BackendError, { times = 1, match }: { times?: number; match?: string } = {}): void {
    this.failures.push({ op, match, error, times });
  }

  signOut(): void {
    this.owner.signedIn = false;
    this.onWrite?.();
  }

  /** Reads throw `blocked` with the time left until `ms` from now passes, as Google's latch does. */
  blockFor(ms: number): void { this.blockedUntil = this.now() + ms; }

  async gate(op: FakeOp, target: string): Promise<void> {
    this.calls.push({ op, target });
    const ms = typeof this.latencyMs === 'function' ? this.latencyMs(op, target) : this.latencyMs;
    if (ms > 0) await this.sleep(ms);
    const left = this.blockedUntil - this.now();
    if (op === 'read' && left > 0) throw new BackendError('blocked', 'Google is rate-limiting downloads from this network', { retryAfterMs: left });
    const i = this.failures.findIndex(f => f.op === op && (f.match === undefined || f.match === target));
    if (i < 0) return;
    const f = this.failures[i];
    if (--f.times <= 0) this.failures.splice(i, 1);
    throw f.error;
  }

  async listSource(src: FollowTarget): Promise<FileMeta[]> {
    const key = folderKey(src);
    await this.gate('list', key);
    const f = this.folders.get(key);
    if (!f) throw new BackendError('notfound', `no folder ${key}`);
    return [...f.values()].map(e => ({ ...e.meta })).filter(m => m.kind !== 'other').sort((a, b) => a.name.localeCompare(b.name));
  }

  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    await this.gate('read', file.id);
    const hit = this.folders.get(folderKey(src))?.get(file.id);
    if (!hit) throw new BackendError('notfound', `no file ${file.id}`);
    return copy(hit.bytes);
  }
}

export class FakeOwner implements Owner {
  signedIn = false;
  /** this tab's token lapsed: calls fail as auth until `reconnect` */
  private lapsed = false;
  /** a browser where keepalive uploads never start, so a closed tab's ops wait in the queue */
  keepaliveOff = false;
  private priv = new Map<string, { meta: FileMeta; bytes: Bytes }>();
  private ids = { n: 0 };
  /** live published folders, oldest first, as Drive's lookup orders them */
  private pubs: string[];

  constructor(private b: FakeBackend, readonly email: string, public folderId: string) {
    this.pubs = [folderId];
  }

  /** Another browser on the same account: same Drive and appDataFolder, its own sign-in and current folder. */
  device(): FakeOwner {
    const o = new FakeOwner(this.b, this.email, this.pubs[0] ?? this.folderId);
    o.priv = this.priv;
    o.ids = this.ids;
    o.pubs = this.pubs;
    return o;
  }

  private made(): string {
    const id = `fake-published-${++this.ids.n}`;
    this.pubs.push(id);
    this.b.folder(id);
    return id;
  }

  dump(): FakeDump['owner'] {
    return { priv: toJson(this.priv), ids: this.ids.n, pubs: [...this.pubs], folderId: this.folderId, signedIn: this.signedIn };
  }

  restore(d: FakeDump['owner']): void {
    this.priv = fromJson(d.priv);
    this.ids = { n: d.ids };
    this.pubs = [...d.pubs];
    this.folderId = d.folderId;
    this.signedIn = d.signedIn;
  }

  private async ready(op: FakeOp, target: string): Promise<void> {
    await this.b.gate(op, target);
    if (!this.signedIn || this.lapsed) throw new BackendError('auth', 'Google sign-in needed');
  }

  /** The token lapses, as a GIS token does after an hour with silent renewal refused. */
  expire(): void { this.lapsed = true; }

  async reconnect(): Promise<void> {
    await this.b.gate('connect', this.folderId);
    this.lapsed = false;
  }

  async connect(interactive: boolean, folderId?: string): Promise<Account> {
    await this.b.gate('connect', this.folderId);
    if (interactive) this.lapsed = false;
    if (interactive && !this.signedIn) {
      this.signedIn = true;
      this.b.onWrite?.();
    }
    if (!this.signedIn || this.lapsed) throw new BackendError('auth', 'Google sign-in needed');
    if (folderId && this.pubs.includes(folderId)) this.folderId = folderId;
    else if (!this.pubs.includes(this.folderId)) this.folderId = this.pubs[0] ?? this.made();
    this.b.folder(this.folderId);
    return { email: this.email, folderId: this.folderId };
  }

  async newPublished(): Promise<Account> {
    await this.ready('connect', 'new');
    this.folderId = this.made();
    this.b.onWrite?.();
    return { email: this.email, folderId: this.folderId };
  }

  /** A trashed folder's files are trashed with it, so the owner's listing is empty rather than an error. */
  async listPublished(): Promise<FileMeta[]> {
    await this.b.gate('list', this.folderId);
    return [...this.b.folders.get(this.folderId)?.values() ?? []].map(e => ({ ...e.meta })).filter(m => m.kind !== 'other');
  }

  async readPublished(id: string): Promise<Bytes> {
    await this.ready('readown', id);
    const hit = this.b.folders.get(this.folderId)?.get(id);
    if (!hit) throw new BackendError('notfound', `no file ${id}`);
    return copy(hit.bytes);
  }

  async appendOps(device: string, bytes: Bytes): Promise<FileMeta> {
    await this.ready('write', device);
    return this.b.addFile(this.folderId, `ops-${device}-${stamp(this.b.now())}.jsonl.gz`, bytes);
  }

  async writeSnapshot(bytes: Bytes): Promise<FileMeta> {
    await this.ready('write', 'snapshot');
    return this.b.addFile(this.folderId, `snapshot-${stamp(this.b.now())}.jsonl.gz`, bytes);
  }

  async trash(id: string): Promise<void> {
    await this.ready('write', id);
    this.b.removeFile(this.folderId, id);
    this.priv.delete(id);
    const at = this.pubs.indexOf(id);
    if (at >= 0) {
      this.pubs.splice(at, 1);
      this.b.folders.delete(id);
    }
    this.b.onWrite?.();
  }

  async listPrivate(): Promise<FileMeta[]> {
    await this.ready('private', 'list');
    return [...this.priv.values()].map(e => ({ ...e.meta }));
  }

  async readPrivate(id: string): Promise<Bytes> {
    await this.ready('private', id);
    const hit = this.priv.get(id);
    if (!hit) throw new BackendError('notfound', `no private file ${id}`);
    return copy(hit.bytes);
  }

  async writePrivate(name: string, bytes: Bytes, prev?: Held): Promise<FileMeta> {
    await this.ready('private', name);
    const changed = (m: FileMeta) => new BackendError('changed', `${name} changed`, { current: { id: m.id, sha256: m.sha256 ?? '' } });
    const cur = prev && this.priv.get(prev.id);
    if (cur) {
      if (cur.meta.sha256 !== prev.sha256) throw changed(cur.meta);
    } else {
      const same = [...this.priv.values()].find(e => e.meta.name === name);
      if (same) throw changed(same.meta);
    }
    return this.putPrivate(name, bytes, cur?.meta.id, await sha256Hex(bytes));
  }

  private putPrivate(name: string, bytes: Bytes, id = `fakepriv${String(++this.ids.n).padStart(6, '0')}`, sha256?: string): FileMeta {
    const meta: FileMeta = { id, name, kind: fileKind(name), size: bytes.length, modified: this.b.now() };
    if (sha256) meta.sha256 = sha256;
    this.priv.set(id, { meta, bytes: copy(bytes) });
    this.b.onWrite?.();
    return { ...meta };
  }

  keepalive(space: 'published' | 'private', name: string, bytes: Bytes): Promise<FileMeta> | null {
    if (this.keepaliveOff || !this.signedIn || this.lapsed) return null;
    this.b.calls.push({ op: 'keepalive', target: name });
    return Promise.resolve(space === 'published' ? this.b.addFileNow(this.folderId, name, bytes) : this.putPrivate(name, bytes));
  }
}

type DemoLink = [url: string, title: string, tags: string];

const DEMO: Record<string, DemoLink[]> = {
  'fake-alice-folder': [
    ['https://www.gutenberg.org/', 'Project Gutenberg', 'books free'],
    ['https://archive.org/', 'Internet Archive', 'archive books'],
    ['https://www.nethack.org/', 'NetHack', 'games roguelike'],
  ],
  'fake-bob-folder': [
    ['https://www.nethack.org/', 'NetHack', 'games'],
    ['https://www.dwarffortressgame.com/', 'Dwarf Fortress', 'games simulation'],
  ],
  'fake-carol-folder': [
    ['https://www.openstreetmap.org/', 'OpenStreetMap', 'maps free'],
    ['https://brogue.dev/', 'Brogue', 'games roguelike'],
  ],
};

/** Bob's votes: one brings in a link nobody he follows holds, one buries Gutenberg under books. */
const BOB_VOTES: [string, string, 1 | -1, string][] = [
  ['https://www.lexaloffle.com/pico-8.php', 'games', 1, 'PICO-8'],
  ['https://www.gutenberg.org/', 'books', -1, ''],
];

/** Bob maps a tag of Carol's, so the aliases panel has a follow's adoption to suggest. */
const BOB_ALIASES: [string, string][] = [['maps', 'geography']];

/** A vocabulary: aliases and no links. */
const VOCAB = 'fake-vocab-folder';
const VOCAB_ALIASES: [string, string][] = [['roguelike', 'roguelikes']];

/** Carol publishes encrypted; her follow link carries this key. */
export const DEMO_KEY = toBase64url(new Uint8Array(32).fill(7));

/** A source with many small files, to show cold-start progress. */
const BULK = 'fake-dave-folder';
const BULK_FILES = 12;

/** Follow links for the demo's sources, as the follows page offers them. */
export const DEMO_FOLLOWS = [
  'fake-alice-folder', 'fake-bob-folder', `fake-carol-folder.${DEMO_KEY}`, BULK, `#follow=${VOCAB}&vocab=1`,
];

export const DEMO_STORAGE_KEY = 'trove-net-fake';

interface DemoKV { getItem(k: string): string | null; setItem(k: string, v: string): void }

const aliasRecs = (folder: string, pairs: [string, string][], ts: number): AliasRec[] =>
  pairs.map(([from, to], i) => ({ type: 'alias', id: `${folder}-a${i}`, ts, from, to, v: 1 }));

async function seed(b: FakeBackend): Promise<void> {
  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const key = await importKey(DEMO_KEY);
  for (const [folder, links] of Object.entries(DEMO)) {
    const recs: Rec[] = links.map(([url, title, tags], i) =>
      ({ type: 'link', id: `${folder}-${i}`, ts: t0 + i * 3_600_000, url, title, tags }));
    if (folder === 'fake-bob-folder') {
      BOB_VOTES.forEach(([url, tag, v, title], i) =>
        recs.push({ type: 'vote', id: `${folder}-v${i}`, ts: t0 + i, url, tag, v, ...(title ? { title } : {}) }));
      recs.push(...aliasRecs(folder, BOB_ALIASES, t0));
    }
    await b.addFile(folder, `snapshot-${stamp(t0)}.jsonl.gz`, await encodeOps(recs, folder === 'fake-carol-folder' ? key : undefined));
  }
  await b.addFile(VOCAB, `snapshot-${stamp(t0)}.jsonl.gz`, await encodeOps(aliasRecs(VOCAB, VOCAB_ALIASES, t0)));
  for (let i = 0; i < BULK_FILES; i++) {
    const rec: LinkRec = { type: 'link', id: `${BULK}-${i}`, ts: t0 + i * 86_400_000, url: `https://example.com/dave/${i}`, title: `Dave's link ${i}`, tags: i % 2 ? 'misc' : 'misc games' };
    await b.addFile(BULK, `ops-dave-${stamp(t0 + i * 86_400_000)}.jsonl.gz`, await encodeOps([rec]));
  }
}

/** A fake with demo sources and some latency, for `?backend=fake`; with `kv`, its state survives reloads and is shared by tabs. */
export async function demoBackend(kv?: DemoKV | null): Promise<FakeBackend> {
  const b = new FakeBackend();
  b.latencyMs = 150;
  let saved: FakeDump | null = null;
  try { saved = JSON.parse(kv?.getItem(DEMO_STORAGE_KEY) ?? 'null'); } catch { /* reseed */ }
  if (saved) b.restore(saved);
  else await seed(b);
  if (kv) {
    b.onWrite = () => { try { kv.setItem(DEMO_STORAGE_KEY, JSON.stringify(b.dump())); } catch { /* storage full or blocked */ } };
    b.onWrite();
  }
  return b;
}

/** Restore from `kv` without waiting, for tabs that must see the latest demo state (the add popup's writes). */
export function reloadDemo(b: FakeBackend, kv: DemoKV): void {
  try {
    const saved = JSON.parse(kv.getItem(DEMO_STORAGE_KEY) ?? 'null') as FakeDump | null;
    if (saved) b.restore(saved);
  } catch { /* keep what we have */ }
}
