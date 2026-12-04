import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { FakeBackend } from '../../src/net/backend/fake';
import { BackendError, type FileMeta } from '../../src/net/backend/types';
import { Archive, ARCHIVE, ARCHIVE_NAME, KEEP_UNFOLLOWED, packChunks, type ArchivedSource } from '../../src/net/archive';
import { archiveFold, archiveLinks } from '../../src/net/archive-view';
import { encodeOps } from '../../src/net/core/codec';
import { liveEntries } from '../../src/net/core/fold';
import { LIMITS, type Rec } from '../../src/net/core/records';
import { sourceId, type FollowTarget } from '../../src/net/core/share';
import { POLICY, SyncEngine } from '../../src/net/sync';
import { del, link, U } from './core-fixtures';
import { TestClock, foldOf } from './sync-clock';

const t0 = Date.UTC(2026, 10, 30);
const VANISH_MS = POLICY.vanishAfterMs;
const drive = (folderId: string): FollowTarget => ({ kind: 'drive', folderId });

/** One Google account (shared fake Drive) and a clock; each `device()` is a fresh browser with an empty cache. */
function world() {
  const clock = new TestClock();
  const b = new FakeBackend({ now: clock.now, sleep: clock.sleep });
  b.owner.signedIn = true;
  const put = async (folder: string, name: string, recs: Rec[]) => b.addFile(folder, name, await encodeOps(recs), clock.t);
  const reads = () => b.calls.filter(c => c.op === 'read').map(c => c.target);
  const owner = () => Object.assign(b.owner.device(), { signedIn: true });
  const archiveFiles = async () => (await b.owner.listPrivate()).filter(f => f.name.startsWith('archive')).map(f => f.name).sort();

  async function device(name: string, targets: FollowTarget[]) {
    const engine = new SyncEngine({ backend: b, cache: new Cache(memoryStore()), clock, policy: { ...POLICY, emitDelayMs: 0 } });
    const folded = foldOf(engine);
    const follows = targets.map(target => ({ source: sourceId(target), target }));
    const list = { follows: () => follows, subscribe: () => () => {} };
    const archive = new Archive(owner(), name, clock.now);
    await engine.start();
    const urls = () => [...folded().entries.keys()].filter(u => liveEntries(folded(), u).length).sort();
    const view = () => {
      const vanished = new Set(engine.status().sources.filter(s => s.vanished).map(s => s.id));
      const links = archiveLinks(archiveFold(engine.dump(), archive.extras()), folded(), vanished, []);
      return Object.fromEntries(links.map(l => [l.url, l.gone ?? 'live']));
    };
    const backup = (followed = follows.map(f => f.source)) => archive.backup(engine, new Set(followed));
    return { engine, archive, follows, list, urls, view, backup };
  }
  return { clock, b, owner, put, reads, archiveFiles, device };
}

test('a backup writes the index and a chunk; a second device restores from it and downloads only newer files', async () => {
  const w = world();
  const ops1 = await w.put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a1', 'games', t0)]);
  await w.put('folder-alpha', 'ops-d-2.jsonl.gz', [link('a2', 'games', t0)]);
  await w.put('folder-bravo', 'snapshot-1.jsonl.gz', [link('b1', 'books', t0)]);
  const one = await w.device('dev1', [drive('folder-alpha'), drive('folder-bravo')]);
  await one.engine.use(one.list);
  await w.clock.advance(1000);
  assert.deepEqual(one.urls(), [U('a1'), U('a2'), U('b1')]);

  const info = await one.backup();
  assert.deepEqual({ sources: info.sources, records: info.records, chunks: info.chunks, at: info.at }, { sources: 2, records: 3, chunks: 1, at: w.clock.t });
  const files = await w.archiveFiles();
  assert.equal(files.length, 2);
  assert.ok(files.includes(ARCHIVE_NAME));
  assert.equal(one.archive.due(), false);

  const again = await one.backup();
  assert.equal(again.chunks, 1);
  assert.deepEqual(await w.archiveFiles(), files, 'an unchanged chunk is reused, not rewritten');

  const before = w.reads().length;
  await w.put('folder-alpha', 'ops-d-3.jsonl.gz', [link('a3', 'games', t0)]);
  const two = await w.device('dev2', one.follows.map(f => f.target));
  assert.deepEqual(await two.archive.restore(two.engine, two.follows), ['drive:folder-alpha', 'drive:folder-bravo']);
  assert.equal(two.archive.info?.at, info.at);
  await two.engine.use(two.list);
  await w.clock.advance(1000);
  assert.deepEqual(two.urls(), [U('a1'), U('a2'), U('a3'), U('b1')]);
  assert.equal(w.reads().length - before, 1, 'only the file newer than the cursor downloads');
  const alpha = two.engine.status().sources.find(s => s.id === 'drive:folder-alpha')!;
  assert.deepEqual([alpha.have, alpha.files], [3, 3]);

  w.b.removeFile('folder-alpha', ops1.id);
  await w.put('folder-alpha', 'snapshot-2.jsonl.gz', [link('a1', 'games', t0), link('a2', 'games', t0), link('a3', 'games', t0)]);
  await two.engine.checkNow();
  await w.clock.advance(1000);
  assert.deepEqual(two.urls(), [U('a1'), U('a2'), U('a3'), U('b1')]);
  assert.equal(two.engine.dump().find(d => d.id === 'drive:folder-alpha')!.covered.length, 3, 'the seed still covers ops-d-2');
});

test('a delete or a vanished source leaves the live view and shows in the archive view, marked', async () => {
  const w = world();
  await w.put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a1', 'games', t0), link('a2', 'games', t0)]);
  await w.put('folder-bravo', 'ops-d-1.jsonl.gz', [link('b1', 'books', t0)]);
  const c1 = await w.put('folder-carol', 'ops-d-1.jsonl.gz', [link('c1', 'maps', t0), link('c2', 'maps', t0)]);
  const dev = await w.device('dev1', [drive('folder-alpha'), drive('folder-bravo'), drive('folder-carol')]);
  await dev.engine.use(dev.list);
  await w.clock.advance(1000);
  await dev.backup();

  await w.put('folder-alpha', 'ops-d-2.jsonl.gz', [del('a1', t0 + 1)]);
  w.b.folders.delete('folder-bravo');
  w.b.removeFile('folder-carol', c1.id);
  await w.put('folder-carol', 'snapshot-2.jsonl.gz', [link('c2', 'maps', t0)]);
  await dev.engine.checkNow();
  await w.clock.advance(VANISH_MS + 1000);
  assert.deepEqual(dev.urls(), [U('a2'), U('c2')]);
  assert.deepEqual(dev.view(), { [U('a1')]: 'deleted', [U('a2')]: 'live', [U('b1')]: 'vanished', [U('c2')]: 'live' },
    'c1 left without a delete; the engine forgot it, the archive in Drive has not been re-read yet');

  await dev.backup();
  assert.equal(dev.view()[U('c1')], 'dropped', 'a backup carries what a source stopped publishing');

  const two = await w.device('dev2', dev.follows.map(f => f.target));
  await two.archive.restore(two.engine, two.follows);
  await two.engine.use(two.list);
  await w.clock.advance(1000);
  assert.deepEqual(two.urls(), [U('a2'), U('c2')], 'a source the archive saw vanish stays vanished on its first 404');
  assert.deepEqual(two.view(), {
    [U('a1')]: 'deleted', [U('a2')]: 'live', [U('b1')]: 'vanished', [U('c1')]: 'dropped', [U('c2')]: 'live',
  }, 'a new device sees the same archive');
});

test('a backup that loses the race to another device re-reads, merges, and leaves no orphan chunks', async () => {
  const w = world();
  await w.put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a1', 'x', t0)]);
  await w.put('folder-bravo', 'ops-d-1.jsonl.gz', [link('b1', 'x', t0)]);
  const one = await w.device('dev1', [drive('folder-alpha')]);
  const two = await w.device('dev2', [drive('folder-alpha'), drive('folder-bravo')]);
  for (const d of [one, two]) await d.engine.use(d.list);
  await w.clock.advance(1000);

  await two.backup();
  w.b.failNext('private', new BackendError('changed'), { match: ARCHIVE_NAME });
  const info = await one.backup();
  assert.equal(info.sources, 2, 'the source only the other device follows is kept');
  assert.equal((await w.archiveFiles()).length, 2, 'the losing try trashed its chunk, the old chunk is swept');
});

test('a backup keeps archived sources this device has not synced, and keeps unfollowed ones marked', async () => {
  const w = world();
  await w.put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a1', 'x', t0)]);
  await w.put('folder-bravo', 'ops-d-1.jsonl.gz', [link('b1', 'x', t0)]);
  const one = await w.device('dev1', [drive('folder-alpha'), drive('folder-bravo')]);
  const two = await w.device('dev2', [drive('folder-alpha')]);
  for (const d of [one, two]) await d.engine.use(d.list);
  await w.clock.advance(1000);
  await one.backup();
  const archived = async () => {
    let seeds: ArchivedSource[] = [];
    await new Archive(w.owner(), 'dev3', w.clock.now).restore({ dump: () => [], seed: async d => { seeds = d as ArchivedSource[]; return []; } },
      [drive('folder-alpha'), drive('folder-bravo')].map(target => ({ source: sourceId(target), target })));
    return Object.fromEntries(seeds.map(s => [s.id, [s.records.length, !!s.unfollowed]]));
  };

  await two.backup(['drive:folder-alpha', 'drive:folder-bravo']);
  assert.deepEqual(await archived(), { 'drive:folder-alpha': [1, false], 'drive:folder-bravo': [1, false] }, 'followed but not synced here');
  await two.backup(['drive:folder-alpha']);
  assert.deepEqual(await archived(), { 'drive:folder-alpha': [1, false], 'drive:folder-bravo': [1, KEEP_UNFOLLOWED] });
});

test('a large archive splits into chunks under the decode limits and restores whole', async () => {
  const w = world();
  const SOURCES = 300;
  const LINKS = 500;
  const sources: ArchivedSource[] = [];
  for (let s = 0; s < SOURCES; s++) {
    const target = drive(`folder-${String(s).padStart(4, '0')}`);
    const records = Array.from({ length: LINKS }, (_, i) =>
      link(`s${s}/link-number-${i}`, 'games retro tools', t0 + i, { title: `Source ${s} link ${i}, a title of typical length` }));
    sources.push({ id: sourceId(target), target, listing: [], listedAt: t0, changedAt: t0, covered: [], records, past: [], vanished: false });
  }
  const chunks = packChunks(sources);
  const raw = chunks.reduce((n, c) => n + c.length, 0);
  assert.ok(chunks.length > 1, `${chunks.length} chunks for ${raw} bytes`);
  for (const c of chunks) assert.ok(c.length <= ARCHIVE.chunkBytes && c.length <= LIMITS.fileBytes);

  const engine = {
    dump: () => sources.map(({ past: _past, ...d }) => d),
    seed: async () => [],
  };
  const archive = new Archive(w.owner(), 'dev1', w.clock.now);
  const started = Date.now();
  const info = await archive.backup(engine, new Set(sources.map(s => s.id)));
  assert.equal(info.records, SOURCES * LINKS);
  assert.equal(info.chunks, chunks.length);
  const files: FileMeta[] = await w.b.owner.listPrivate();
  for (const f of files) assert.ok(f.size <= LIMITS.compressedBytes, `${f.name} ${f.size} bytes`);

  let seeded = 0;
  const restoring = new Archive(w.owner(), 'dev2', w.clock.now);
  await restoring.restore({ dump: () => [], seed: async d => { seeded = d.reduce((n, s) => n + s.records.length, 0); return []; } },
    sources.map(s => ({ source: s.id, target: s.target })));
  assert.equal(seeded, SOURCES * LINKS);
  console.log(`archive ${SOURCES}x${LINKS}: ${chunks.length} chunks, ${Math.round(raw / 1e6)} MB raw, `
    + `${Math.round(info.bytes / 1e6 * 10) / 10} MB gzip, backup+restore ${Date.now() - started} ms`);
});

test('archive view: an edit at the same timestamp, as a plain-URL source makes, beats the archived version', () => {
  const target: FollowTarget = { kind: 'url', url: 'https://site.example/trove.jsonl' };
  const id = sourceId(target);
  const edited = link('a', 'x', t0, { id: 'aaaaaaaa', title: 'edited' });
  const archived = link('a', 'x', t0, { id: 'zzzzzzzz', title: 'archived' });
  const dump = [{ id, target, listing: [], listedAt: t0, changedAt: t0, covered: [], records: [edited], vanished: false }];
  const f = archiveFold(dump, new Map([[id, [archived]]]));
  assert.equal(f.entries.get(U('a'))?.get(id)?.rec.title, 'edited');
});
