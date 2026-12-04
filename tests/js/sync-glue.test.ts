import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { FakeBackend } from '../../src/net/backend/fake';
import { encodeOps, exportKey, generateKey } from '../../src/net/core/codec';
import { liveEntries } from '../../src/net/core/fold';
import type { Rec } from '../../src/net/core/records';
import { handOver, LocalFollows } from '../../src/net/follows';
import { OwnTrove } from '../../src/net/own';
import { POLICY, SELF, SyncEngine } from '../../src/net/sync';
import { link, U } from './core-fixtures';
import { memKV } from './own-helpers';
import { TestClock, foldOf } from './sync-clock';

const t0 = Date.UTC(2026, 10, 30);
const drive = (folderId: string, key?: string) => (key ? { kind: 'drive', folderId, key } as const : { kind: 'drive', folderId } as const);

async function setup(store = memoryStore(), clock = new TestClock(), b?: FakeBackend) {
  b ??= new FakeBackend({ now: clock.now, sleep: clock.sleep });
  const engine = new SyncEngine({ backend: b, cache: new Cache(store), clock, policy: { ...POLICY, emitDelayMs: 0 } });
  const folded = foldOf(engine);
  const put = async (folder: string, name: string, recs: Rec[], key?: CryptoKey) =>
    b.addFile(folder, name, await encodeOps(recs, key), clock.t);
  const authors = (url: string) => liveEntries(folded(), url).map(e => e.author).sort();
  const urls = () => [...folded().entries.keys()].filter(u => liveEntries(folded(), u).length).sort();
  const reads = () => b.calls.filter(c => c.op === 'read' || c.op === 'readown').map(c => c.target);
  return { clock, b, store, engine, folded, put, authors, urls, reads };
}

async function ownOf(b: FakeBackend, clock: TestClock): Promise<OwnTrove> {
  b.owner.signedIn = true;
  return OwnTrove.open(b.owner, true, { storage: memKV(), now: clock.now, idleMs: 60_000 });
}

test('own records fold as author self from memory, and follows come from the own trove', async () => {
  const { clock, b, engine, folded, put, authors, reads } = await setup();
  await put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a', 'games', t0)]);
  const own = await ownOf(b, clock);
  own.addLink({ url: U('mine'), title: 'mine', tags: 'books' });
  own.follow(drive('folder-alpha'));
  await engine.start();
  await engine.use(own);
  await clock.advance(1000);
  assert.deepEqual(authors(U('mine')), [SELF]);
  assert.deepEqual(authors(U('a')), ['drive:folder-alpha']);
  const readsBefore = reads().length;

  own.addLink({ url: U('a'), title: 'a', tags: 'games' });
  own.vote(U('a'), 'games', 1);
  await clock.advance(10);
  assert.deepEqual(authors(U('a')), ['drive:folder-alpha', SELF], 'an own write re-folds');
  assert.equal(folded().votes.get(U('a'))?.get(SELF)?.get('games')?.v, 1);
  assert.equal(reads().length, readsBefore, 'own records never download');

  own.unfollow(drive('folder-alpha'));
  await clock.advance(10);
  assert.deepEqual(engine.status().sources, []);
  assert.deepEqual(authors(U('a')), [SELF]);
  await own.flush();
});

test('a source cached from before but not in the follow list is dropped at start', async () => {
  const first = await setup();
  await first.put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  await first.put('folder-bravo', 'ops-d-1.jsonl.gz', [link('b', 'x', t0)]);
  await first.engine.start();
  await first.engine.follow(drive('folder-alpha'));
  await first.engine.follow(drive('folder-bravo'));
  await first.clock.advance(1000);
  first.engine.stop();

  const two = await setup(first.store, first.clock, first.b);
  const list = { follows: () => [{ target: drive('folder-bravo') }], subscribe: () => () => {} };
  await two.engine.use(list);
  await two.engine.start();
  assert.deepEqual(two.engine.status().sources.map(s => s.id), ['drive:folder-bravo']);
  assert.deepEqual(two.urls(), [U('b')], 'folded from cache, folder-alpha gone');
});

test('re-following a source with a key re-decodes the files already downloaded', async () => {
  const { clock, b, engine, put, urls, reads } = await setup();
  const key = await generateKey();
  await put('folder-sealed', 'ops-d-1.jsonl.gz', [link('s', 'x', t0)], key);
  const own = await ownOf(b, clock);
  own.follow(drive('folder-sealed'));
  await engine.start();
  await engine.use(own);
  await clock.advance(1000);
  assert.deepEqual(urls(), []);
  assert.equal(engine.status().sources[0].unreadable, 1);
  const n = reads().length;

  own.follow(drive('folder-sealed', await exportKey(key)));
  await clock.advance(10);
  assert.deepEqual(urls(), [U('s')]);
  assert.equal(engine.status().sources[0].unreadable, 0);
  assert.equal(reads().length, n, 'decoded from cache, not downloaded again');
  await own.flush();
});

test('a listed file that 404s triggers a relist instead of a failure', async () => {
  const { clock, b, engine, put, urls } = await setup();
  const ops = await put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  b.latencyMs = op => (op === 'read' ? 1000 : 0);
  await engine.start();
  await engine.follow(drive('folder-alpha'));
  await clock.advance(10);
  b.removeFile('folder-alpha', ops.id);
  await put('folder-alpha', 'snapshot-2.jsonl.gz', [link('a', 'x', t0), link('b', 'x', t0)]);
  await clock.advance(5000);
  const st = engine.status().sources[0];
  assert.equal(st.lastError, undefined);
  assert.equal(st.failures, 0);
  assert.equal(b.calls.filter(c => c.op === 'list').length, 2, 'listed again at once');
  assert.deepEqual(urls(), [U('a'), U('b')]);
});

test('files a listing dropped stay folded until every listed file is downloaded', async () => {
  const { clock, b, engine, put, urls, store } = await setup();
  const o1 = await put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  const o2 = await put('folder-alpha', 'ops-d-2.jsonl.gz', [link('b', 'x', t0)]);
  await engine.start();
  await engine.follow(drive('folder-alpha'));
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a'), U('b')]);

  b.removeFile('folder-alpha', o1.id);
  b.removeFile('folder-alpha', o2.id);
  await put('folder-alpha', 'snapshot-3.jsonl.gz', [link('a', 'x', t0), link('b', 'x', t0), link('c', 'x', t0)]);
  b.blockFor(30 * 60_000);
  await engine.checkNow();
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a'), U('b')], 'no gap while the snapshot waits');
  const cached = async () => (await new Cache(store).filesOf('drive:folder-alpha')).map(f => f.id).sort();
  assert.deepEqual(await cached(), [o1.id, o2.id].sort());

  await clock.advance(30 * 60_000);
  assert.deepEqual(urls(), [U('a'), U('b'), U('c')]);
  assert.equal((await cached()).length, 1, 'pruned once the listing is complete');
  assert.equal(engine.status().sources[0].have, 1);
});

test('local follows persist in storage, notify, and move into the own trove with their keys', async () => {
  const kv = memKV();
  const local = new LocalFollows(kv);
  let told = 0;
  local.subscribe(() => told++);
  local.follow(drive('folder-alpha'));
  local.follow({ kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  local.follow(drive('folder-alpha', 'k'.repeat(43)));
  local.unfollow({ kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  assert.equal(told, 4);
  assert.deepEqual(new LocalFollows(kv).follows(), [{ source: 'drive:folder-alpha', target: drive('folder-alpha', 'k'.repeat(43)) }]);
  kv.setItem('trove-net-follows', '{not json');
  assert.deepEqual(new LocalFollows(kv).follows(), []);

  const clock = new TestClock();
  const b = new FakeBackend({ now: clock.now });
  const own = await ownOf(b, clock);
  own.follow(drive('folder-alpha'));
  own.follow(drive('folder-bravo'));
  local.follow(drive('folder-alpha', 'k'.repeat(43)));
  local.follow(drive('folder-bravo'));
  clock.t += 1000;
  local.moveInto(own);
  assert.deepEqual(local.follows(), []);
  assert.deepEqual(own.follows().map(f => f.target), [drive('folder-bravo'), drive('folder-alpha', 'k'.repeat(43))]);
  await own.flush();
});

test('local nicknames and vocabulary marks move into the own trove without overwriting its own', async () => {
  const kv = memKV();
  const local = new LocalFollows(kv);
  local.rename('drive:folder-alpha', 'alpha');
  local.rename('drive:folder-bravo', 'bravo');
  local.rename('drive:folder-bravo', '');
  local.rename('drive:folder-charlie', 'charlie');
  assert.deepEqual([...new LocalFollows(kv).names()], [['drive:folder-alpha', 'alpha'], ['drive:folder-charlie', 'charlie']]);
  kv.setItem('trove-net-names', '[1]');
  assert.deepEqual([...local.names()], []);
  local.rename('drive:folder-alpha', 'alpha');
  local.rename('drive:folder-charlie', 'charlie');

  const clock = new TestClock();
  const b = new FakeBackend({ now: clock.now });
  const own = await ownOf(b, clock);
  own.follow(drive('folder-alpha', 'k'.repeat(43)));
  own.rename('drive:folder-charlie', 'chuck');
  local.follow({ ...drive('folder-alpha'), vocab: true });
  clock.t += 1000;
  local.moveInto(own);
  assert.deepEqual(own.follows().map(f => f.target), [{ ...drive('folder-alpha', 'k'.repeat(43)), vocab: true }]);
  assert.deepEqual([...own.names()].sort(), [['drive:folder-alpha', 'alpha'], ['drive:folder-charlie', 'chuck']]);
  assert.deepEqual([...local.names()], []);
  await own.flush();
});

test('signed-out votes fold as the owner\'s, then move into the own trove at login', async () => {
  const { clock, b, engine, folded } = await setup();
  const kv = memKV();
  const local = new LocalFollows(kv);
  local.vote(U('a'), '', 1, 'A');
  local.vote(U('a'), 'games', -1);
  local.vote(U('b'), '', 1);
  local.vote(U('b'), '', 0);
  local.vote(U('a'), '', -1, 'A');
  assert.deepEqual(new LocalFollows(kv).records().map(r => [r.url, r.tag, r.v]), [[U('a'), 'games', -1], [U('a'), '', -1]]);
  await engine.use({ follows: () => [], subscribe: fn => local.subscribe(fn), records: () => local.records() });
  await engine.start();
  await clock.advance(1000);
  assert.equal(folded().votes.get(U('a'))?.get(SELF)?.get('')?.v, -1);

  const own = await ownOf(b, clock);
  assert.equal(await handOver(engine, local, own), true);
  assert.deepEqual(local.records(), []);
  assert.deepEqual(own.records().flatMap(r => (r.type === 'vote' ? [[r.url, r.tag, r.v, r.title]] : [])),
    [[U('a'), 'games', -1, undefined], [U('a'), '', -1, 'A']]);
  assert.equal(await handOver(engine, local, own), false, 'nothing left to move');
  await own.flush();
});

test('connecting Drive after following while signed out keeps the downloaded files', async () => {
  const { clock, b, engine, put, urls, reads } = await setup();
  await put('folder-alpha', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  const local = new LocalFollows(memKV());
  local.follow(drive('folder-alpha'));
  await engine.use(local);
  await engine.start();
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a')]);
  const n = reads().length;

  const own = await ownOf(b, clock);
  assert.equal(await handOver(engine, local, own), true);
  await engine.use(own);
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a')]);
  assert.equal(reads().length, n, 'nothing downloads again');
  assert.deepEqual(local.follows(), []);
  await own.flush();
});
