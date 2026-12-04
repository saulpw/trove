import { BackendError, sha256Hex, stamp, type Bytes, type FileMeta, type Owner } from './backend/types';
import { CodecError, gunzip, gzip } from './core/codec';
import { checkRecord, LIMITS, LimitError, scanJsonl, type Rec } from './core/records';
import { formatFollow, parseFollow, sourceId } from './core/share';
import { compactRecords } from './own';
import type { SourceDump } from './sync';

const DAY = 86_400_000;

export const ARCHIVE_NAME = 'archive.jsonl.gz';

/** Undecided policy: an unfollowed source stays in the archive, marked; false drops it at the next backup. */
export const KEEP_UNFOLLOWED = true;
const CHUNK_RE = /^archive-[A-Za-z0-9_.-]+\.jsonl\.gz$/;

export const ARCHIVE = {
  /** raw JSONL per chunk file; a source larger than this spans chunks */
  chunkBytes: 4 * 1024 * 1024,
  /** a header carries a whole listing, so lines may run past `LIMITS.line` */
  lineBytes: 1024 * 1024,
  every: 7 * DAY,
  /** unreferenced chunks younger than this may belong to another device's backup in progress */
  orphanMs: DAY,
  tries: 3,
  /** an index naming more is refused rather than half read, so a backup never drops the rest */
  maxChunks: 64,
};

/** A source in the archive: `records` is what its files held at backup, `past` what it no longer publishes. */
export interface ArchivedSource extends SourceDump { past: Rec[]; unfollowed?: boolean }

export interface ArchiveInfo { at: number; device: string; sources: number; records: number; bytes: number; chunks: number }

interface ChunkRef { id: string; name: string; sha256: string; hash: string; size: number }

interface Index { type: 'archive'; v: 1; at: number; device: string; sources: number; records: number; chunks: ChunkRef[] }

interface Remote {
  indexes: FileMeta[];
  /** the newest readable index */
  index: Index | null;
  /** chunk IDs any index names */
  named: Set<string>;
  sources: Map<string, ArchivedSource>;
  files: FileMeta[];
}

/** What `restore` and the archive view need from the sync engine. */
export interface Synced {
  dump(): SourceDump[];
  seed(dumps: readonly SourceDump[]): Promise<string[]>;
}

const text = (s: string): Bytes => new TextEncoder().encode(s) as Bytes;

const isMeta = (m: unknown): m is FileMeta => {
  const f = m as FileMeta;
  return !!f && typeof f.id === 'string' && typeof f.name === 'string' && typeof f.size === 'number'
    && typeof f.modified === 'number' && (f.kind === 'ops' || f.kind === 'snapshot' || f.kind === 'other')
    && (f.sha256 === undefined || typeof f.sha256 === 'string');
};

const isChunkRef = (c: unknown): c is ChunkRef => {
  const r = c as ChunkRef;
  return !!r && typeof r.id === 'string' && CHUNK_RE.test(r.name) && typeof r.hash === 'string' && typeof r.size === 'number';
};

const byTsId = (a: Rec, b: Rec): number => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function headerOf(raw: Record<string, unknown>, now: number): ArchivedSource | null {
  const target = typeof raw.follow === 'string' ? parseFollow(raw.follow) : null;
  if (!target || raw.source !== sourceId(target)) return null;
  const listing = Array.isArray(raw.listing) ? raw.listing.filter(isMeta) : [];
  const covered = Array.isArray(raw.covered) ? raw.covered.filter((x): x is string => typeof x === 'string') : [];
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(0, v), now) : 0);
  return {
    id: raw.source, target, listing, listedAt: num(raw.listedAt), changedAt: num(raw.changedAt), covered,
    records: [], past: [], vanished: raw.vanished === true, ...(raw.unfollowed === true ? { unfollowed: true } : {}),
  };
}

/** Merge one chunk's lines into `into`; a source split across chunks repeats its header. */
async function parseChunk(jsonl: string, into: Map<string, ArchivedSource>, now: number): Promise<void> {
  let cur: ArchivedSource | null = null;
  let section: 'records' | 'past' = 'records';
  await scanJsonl(jsonl, ARCHIVE.lineBytes, (json, line) => {
    const raw = json as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return;
    if (raw.type === 'source') {
      const h = headerOf(raw, now);
      cur = h && (into.get(h.id) ?? h);
      if (cur && h && h.listedAt > cur.listedAt) Object.assign(cur, { ...h, records: cur.records, past: cur.past });
      if (cur) into.set(cur.id, cur);
      section = 'records';
    } else if (raw.type === 'past') {
      if (cur && raw.source === cur.id) section = 'past';
    } else if (cur && line.length <= LIMITS.line) {
      const c = checkRecord(raw, now);
      if (c.ok) cur[section].push(c.rec);
    }
  });
}

const headerLine = (s: ArchivedSource): string => JSON.stringify({
  type: 'source', source: s.id, follow: formatFollow(s.target, ''), listing: s.listing,
  listedAt: s.listedAt, changedAt: s.changedAt, covered: s.covered, vanished: s.vanished,
  ...(s.unfollowed ? { unfollowed: true } : {}),
});

/** Sources -> JSONL chunks of at most `chunkBytes` (one oversized line aside), headers repeated where a source spans two. */
export function packChunks(sources: readonly ArchivedSource[], max = ARCHIVE.chunkBytes): string[] {
  const chunks: string[] = [];
  let lines: string[] = [];
  let size = 0;
  const push = (line: string, resume: () => string[]) => {
    if (size && size + line.length + 1 > max) {
      chunks.push(lines.join('\n') + '\n');
      lines = resume();
      size = lines.reduce((n, l) => n + l.length + 1, 0);
    }
    lines.push(line);
    size += line.length + 1;
  };
  for (const s of [...sources].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const head = headerLine(s);
    const past = JSON.stringify({ type: 'past', source: s.id });
    push(head, () => []);
    for (const r of s.records) push(JSON.stringify(r), () => [head]);
    if (!s.past.length) continue;
    push(past, () => [head]);
    for (const r of s.past) push(JSON.stringify(r), () => [head, past]);
  }
  if (lines.length) chunks.push(lines.join('\n') + '\n');
  return chunks;
}

/** One device's view of the owner's private community archive in appDataFolder: an index plus immutable chunks. */
export class Archive {
  info: ArchiveInfo | null = null;
  /** archived records the sync engine no longer holds, by source: the archive view adds them to the live fold */
  private extra = new Map<string, Rec[]>();
  private running: Promise<ArchiveInfo> | null = null;

  constructor(private owner: Owner, private device: string, private now: () => number = Date.now) {}

  due(): boolean { return !this.info || this.now() - this.info.at >= ARCHIVE.every; }

  extras(): ReadonlyMap<string, readonly Rec[]> { return this.extra; }

  /** Every index found (two devices can race to create one) and the chunks they name, merged. */
  private async read(): Promise<Remote> {
    for (let tries = 1; ; tries++) {
      const files = await this.owner.listPrivate();
      const indexes = files.filter(f => f.name === ARCHIVE_NAME).sort((a, b) => b.modified - a.modified);
      const sources = new Map<string, ArchivedSource>();
      const named = new Set<string>();
      let index: Index | null = null;
      try {
        for (const f of indexes) {
          const ix = await this.readIndex(f);
          if (!ix) continue;
          if (ix.chunks.length > ARCHIVE.maxChunks) throw new CodecError('toolarge', `archive index names ${ix.chunks.length} chunks`);
          index ??= ix;
          for (const c of ix.chunks) {
            named.add(c.id);
            const raw = await gunzip(await this.owner.readPrivate(c.id), LIMITS.fileBytes);
            await parseChunk(new TextDecoder().decode(raw), sources, this.now()).catch(e => {
              throw e instanceof LimitError ? new CodecError('toolarge', `${c.name}: ${e.message}`) : e;
            });
          }
        }
        return { indexes, index, named, sources, files };
      } catch (e) {
        if (!(e instanceof BackendError && e.code === 'notfound') || tries >= ARCHIVE.tries) throw e;
      }
    }
  }

  private async readIndex(f: FileMeta): Promise<Index | null> {
    const raw = new TextDecoder().decode(await gunzip(await this.owner.readPrivate(f.id), ARCHIVE.lineBytes));
    try {
      const ix = JSON.parse(raw.split('\n')[0]) as Index;
      if (ix?.type !== 'archive' || ix.v !== 1 || typeof ix.at !== 'number' || !Array.isArray(ix.chunks)) return null;
      return { ...ix, chunks: ix.chunks.filter(isChunkRef) };
    } catch {
      return null;
    }
  }

  private remember(ix: Index | null, sources: Iterable<ArchivedSource>, held: readonly SourceDump[]): void {
    this.info = ix && {
      at: ix.at, device: String(ix.device), sources: ix.sources, records: ix.records,
      bytes: ix.chunks.reduce((n, c) => n + c.size, 0), chunks: ix.chunks.length,
    };
    const engineIds = new Map(held.map(d => [d.id, new Set(d.records.map(r => r.id))]));
    this.extra = new Map();
    for (const s of sources) {
      const have = engineIds.get(s.id);
      if (!have) continue;
      const missing = [...s.records, ...s.past].filter(r => !have.has(r.id));
      if (missing.length) this.extra.set(s.id, missing);
    }
  }

  /** New device: seed followed sources the engine hasn't downloaded from the archive, so only newer files download.  -> seeded IDs */
  async restore(engine: Synced, follows: readonly { source: string; target: SourceDump['target'] }[]): Promise<string[]> {
    const { index, sources } = await this.read();
    const want = new Map(follows.map(f => [f.source, f.target]));
    const seeds = [...sources.values()].filter(s => want.has(s.id)).map(s => ({ ...s, target: want.get(s.id)! }));
    const seeded = await engine.seed(seeds);
    this.remember(index, sources.values(), engine.dump());
    return seeded;
  }

  /** Merge what the engine holds with every archive in Drive, write new chunks, then swap the index; one at a time.  `followed`: the owner's source IDs. */
  backup(engine: Pick<Synced, 'dump'>, followed: ReadonlySet<string>): Promise<ArchiveInfo> {
    this.running ??= this.write(engine, followed).finally(() => { this.running = null; });
    return this.running;
  }

  private async write(engine: Pick<Synced, 'dump'>, followed: ReadonlySet<string>): Promise<ArchiveInfo> {
    for (let tries = 1; ; tries++) {
      const remote = await this.read();
      const dump = engine.dump();
      const merged = dump.map((d): ArchivedSource => {
        const records = compactRecords(d.records, true).sort(byTsId);
        const ids = new Set(records.map(r => r.id));
        const old = remote.sources.get(d.id);
        const prior = [...old?.records ?? [], ...old?.past ?? [], ...this.extra.get(d.id) ?? []];
        const past = compactRecords([...records, ...prior], true).filter(r => !ids.has(r.id)).sort(byTsId);
        return { ...d, records, past };
      });
      const held = new Set(dump.map(d => d.id));
      for (const s of remote.sources.values()) {
        if (held.has(s.id)) continue;
        const { unfollowed: _, ...rest } = s;
        if (followed.has(s.id)) merged.push(rest);
        else if (KEEP_UNFOLLOWED) merged.push({ ...rest, unfollowed: true });
      }
      const at = this.now();
      const reuse = new Map(remote.index?.chunks.map(c => [c.hash, c]));
      const fresh: string[] = [];
      const chunks: ChunkRef[] = [];
      try {
        for (const [i, jsonl] of packChunks(merged).entries()) {
          const raw = text(jsonl);
          const hash = await sha256Hex(raw);
          const old = reuse.get(hash);
          if (old) { chunks.push(old); continue; }
          const name = `archive-${this.device}-${stamp(at)}-${i}.jsonl.gz`;
          const f = await this.owner.writePrivate(name, await gzip(raw));
          fresh.push(f.id);
          chunks.push({ id: f.id, name, sha256: f.sha256 ?? '', hash, size: f.size });
        }
        const ix: Index = {
          type: 'archive', v: 1, at, device: this.device, sources: merged.length,
          records: merged.reduce((n, s) => n + s.records.length + s.past.length, 0), chunks,
        };
        const [head, ...dupes] = remote.indexes;
        await this.owner.writePrivate(ARCHIVE_NAME, await gzip(text(JSON.stringify(ix) + '\n')),
          head && { id: head.id, sha256: head.sha256 ?? '' });
        await this.sweep(remote, new Set(chunks.map(c => c.id)), dupes, at);
        this.remember(ix, merged, dump);
        return this.info!;
      } catch (e) {
        await Promise.all(fresh.map(id => this.owner.trash(id).catch(() => {})));
        if (!(e instanceof BackendError && e.code === 'changed') || tries >= ARCHIVE.tries) throw e;
      }
    }
  }

  /** Trash index duplicates, chunks the old index named, and stale orphans; failures wait for the next backup. */
  private async sweep(remote: Remote, keep: ReadonlySet<string>, dupes: readonly FileMeta[], at: number): Promise<void> {
    const drop = [
      ...dupes.map(f => f.id),
      ...remote.files.filter(f => CHUNK_RE.test(f.name) && !keep.has(f.id) && (remote.named.has(f.id) || at - f.modified > ARCHIVE.orphanMs)).map(f => f.id),
    ];
    await Promise.all(drop.map(id => this.owner.trash(id).catch(e => console.error('archive sweep:', e))));
  }
}
