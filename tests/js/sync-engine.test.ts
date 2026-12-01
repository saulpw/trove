import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { FakeBackend } from '../../src/net/backend/fake';
import { BackendError, type Backend } from '../../src/net/backend/types';
import { encodeOps, exportKey, generateKey } from '../../src/net/core/codec';
import { liveEntries } from '../../src/net/core/fold';
import type { Rec } from '../../src/net/core/records';
import { BLOCKED_NOTICE, POLICY, SyncEngine, type SyncEvent, type SyncPolicy } from '../../src/net/sync';
import { link, U } from './core-fixtures';
import { TestClock, foldOf } from './sync-clock';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const drive = (folderId: string) => ({ kind: 'drive', folderId } as const);

function setup(policy: Partial<SyncPolicy> = {}, reuse?: { store: ReturnType<typeof memoryStore>; b: FakeBackend }) {
  const clock = new TestClock();
  const store = reuse?.store ?? memoryStore();
  const b = reuse?.b ?? new FakeBackend({ now: clock.now, sleep: clock.sleep });
  const cache = new Cache(store);
  const inflight = { now: 0, max: 0 };
  const backend: Backend = {
    owner: null,
    listSource: s => b.listSource(s),
    readFile: async (s, f) => {
      inflight.max = Math.max(inflight.max, ++inflight.now);
      try { return await b.readFile(s, f); } finally { inflight.now--; }
    },
  };
  const engine = new SyncEngine({ backend, cache, clock, policy: { ...POLICY, emitDelayMs: 0, ...policy } });
  const folded = foldOf(engine);
  const events: SyncEvent[] = [];
  engine.subscribe(e => events.push(e));
  const urls = () => [...folded().entries.keys()].filter(u => liveEntries(folded(), u).length).sort();
  const reads = () => b.calls.filter(c => c.op === 'read').map(c => c.target);
  const put = async (folder: string, name: string, recs: Rec[], modified = clock.t, key?: CryptoKey) =>
    b.addFile(folder, name, await encodeOps(recs, key), modified);
  return { clock, b, cache, store, engine, events, urls, reads, inflight, put };
}

const t0 = Date.UTC(2026, 10, 30);

test('start folds the cache and emits before any network call, then lists due sources and fetches only unseen files', async () => {
  const one = setup();
  await one.put('folder-a', 'snapshot-1.jsonl.gz', [link('a', 'games', t0)]);
  await one.engine.start();
  await one.engine.follow(drive('folder-a'));
  await one.clock.advance(1000);
  assert.deepEqual(one.urls(), [U('a')]);
  one.engine.stop();

  const two = setup({}, one);
  two.clock.t = one.clock.t + HOUR;
  const sent = one.b.calls.length;
  await two.put('folder-a', 'ops-d1-2.jsonl.gz', [link('b', 'books', t0)]);
  const seen: [string[], number][] = [];
  two.engine.subscribe(e => { if (e.type === 'fold') seen.push([[...e.folded.entries.keys()], two.b.calls.length - sent]); });
  await two.engine.start();
  assert.deepEqual(seen, [[[U('a')], 0]], 'cache folded and emitted before any network call');
  await two.clock.advance(1000);
  assert.deepEqual(two.urls(), [U('a'), U('b')]);
  assert.deepEqual(two.b.calls.slice(sent).map(c => c.op), ['list', 'read'], 'one listing, one download of the new file');
});

test('downloads respect the concurrency cap and favour the most recently changed source', async () => {
  const { clock, b, engine, inflight, reads, put } = setup({ downloads: 2 });
  const old = [], fresh = [];
  for (let i = 0; i < 3; i++) old.push((await put('folder-old', `ops-d-${i}.jsonl.gz`, [link(`o${i}`, 'x', t0)], t0 - 60 * DAY)).id);
  for (let i = 0; i < 3; i++) fresh.push((await put('folder-new', `ops-d-${i}.jsonl.gz`, [link(`n${i}`, 'x', t0)], t0 - i)).id);
  b.blockFor(60_000);
  await engine.start();
  await engine.follow(drive('folder-old'));
  await engine.follow(drive('folder-new'));
  await clock.advance(10);
  assert.equal(engine.status().queued, 6);
  const tried = reads().length;
  b.latencyMs = op => (op === 'read' ? 1000 : 0);
  inflight.max = 0;
  await clock.advance(60_000);
  await clock.advance(10_000);
  assert.equal(inflight.max, 2);
  assert.deepEqual(reads().slice(tried), [...fresh, ...old]);
  assert.equal(engine.status().queued, 0);
});

test('a Google block defers downloads, emits the notice, and they resume when it lifts', async () => {
  const { clock, b, engine, events, urls, put } = setup();
  await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  const start = clock.t;
  b.blockFor(30 * 60_000);
  await engine.start();
  await engine.follow(drive('folder-a'));
  await clock.advance(1000);
  const st = engine.status();
  assert.equal(st.notice, BLOCKED_NOTICE);
  assert.equal(st.blockedUntil, start + 30 * 60_000);
  assert.equal(st.queued, 1);
  assert.ok(events.some(e => e.type === 'status' && e.status.notice === BLOCKED_NOTICE), 'subscribers saw it');
  assert.deepEqual(urls(), []);
  await clock.advance(30 * 60_000 - 1000);
  assert.deepEqual(urls(), [U('a')]);
  assert.equal(engine.status().notice, null);
});

test('the block notice stays through failed probes; the first download that lands releases every waiting one', async () => {
  const { clock, b, engine, urls, put } = setup({ downloads: 1 });
  const a = await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)], t0);
  const bf = await put('folder-b', 'ops-d-1.jsonl.gz', [link('b', 'x', t0)], t0 - DAY);
  const blocked = (ms: number) => new BackendError('blocked', 'block', { retryAfterMs: ms });
  b.failNext('read', blocked(30 * 60_000), { match: a.id });
  b.failNext('read', blocked(10 * 60_000), { match: a.id });
  b.failNext('read', blocked(60 * 60_000), { match: bf.id });
  await engine.start();
  await engine.follow(drive('folder-a'));
  await engine.follow(drive('folder-b'));
  await clock.advance(1000);
  await clock.advance(30 * 60_000);
  assert.equal(engine.status().notice, BLOCKED_NOTICE, 'a probe failed: still blocked');
  assert.deepEqual(urls(), []);
  await clock.advance(10 * 60_000);
  assert.deepEqual(urls(), [U('a'), U('b')], 'b went as soon as a landed, not after its hour');
  assert.equal(engine.status().notice, null);
});

test('throttled reads wait for the budget without counting as failures', async () => {
  const { clock, b, engine, urls, put } = setup();
  const f = await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  b.failNext('read', new BackendError('throttled', 'spent', { retryAfterMs: 10 * 60_000 }), { match: f.id });
  await engine.start();
  await engine.follow(drive('folder-a'));
  await clock.advance(10 * 60_000 - 1);
  assert.deepEqual(urls(), []);
  assert.equal(engine.status().sources[0].lastError, undefined);
  assert.equal(engine.status().notice, null);
  await clock.advance(1);
  assert.deepEqual(urls(), [U('a')]);
});

test('a failing download retries with backoff, then waits for the next listing', async () => {
  const { clock, b, engine, urls, reads, put } = setup({ retryMs: 1000, fileTries: 3 });
  const f = await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  b.failNext('read', new BackendError('network'), { times: 3, match: f.id });
  await engine.start();
  await engine.follow(drive('folder-a'));
  await clock.advance(1000 + 4000 - 1);
  assert.equal(reads().length, 2, 'tries at 0 and +1 s; the third waits 4 s');
  await clock.advance(1);
  assert.equal(reads().length, 3);
  assert.equal(engine.status().sources[0].lastError?.code, 'network');
  await clock.advance(HOUR - 5000 - 1);
  assert.equal(reads().length, 3, 'given up until the next listing');
  await clock.advance(1);
  assert.deepEqual(urls(), [U('a')]);
});

test('polling: active sources hourly, quiet ones daily, dormant ones monthly; failed listings back off', async () => {
  const { clock, b, engine, put } = setup({ retryMs: 60_000 });
  await put('folder-act', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)], clock.t - DAY);
  await put('folder-mid', 'ops-d-1.jsonl.gz', [link('m', 'x', t0)], clock.t - 10 * DAY);
  await put('folder-old', 'ops-d-1.jsonl.gz', [link('o', 'x', t0)], clock.t - 90 * DAY);
  b.failNext('list', new BackendError('network'), { times: 2, match: 'folder-bad' });
  b.folder('folder-bad');
  await engine.start();
  for (const f of ['folder-act', 'folder-mid', 'folder-old', 'folder-bad']) await engine.follow(drive(f));
  await clock.advance(10);
  const next = Object.fromEntries(engine.status().sources.map(s => [s.id, s.nextPollAt - s.listedAt]));
  assert.equal(next['drive:folder-act'], HOUR);
  assert.equal(next['drive:folder-mid'], DAY);
  assert.equal(next['drive:folder-old'], 30 * DAY);
  const bad = () => engine.status().sources.find(s => s.id === 'drive:folder-bad')!;
  assert.equal(bad().failures, 1);
  assert.equal(bad().lastError?.code, 'network');
  await clock.advance(60_000);
  assert.equal(bad().failures, 2, 'retried after retryMs');
  await clock.advance(4 * 60_000);
  assert.equal(bad().failures, 0, 'then after 4 x retryMs, and recovered');

  const lists = () => b.calls.filter(c => c.op === 'list' && c.target === 'folder-act').length;
  assert.equal(lists(), 1);
  await clock.advance(HOUR);
  assert.equal(lists(), 2);
  await put('folder-old', 'ops-d-2.jsonl.gz', [link('o2', 'x', t0)]);
  await engine.checkNow('drive:folder-old');
  const old = engine.status().sources.find(s => s.id === 'drive:folder-old')!;
  assert.equal(old.changedAt, clock.t, 'a manual check notices the change');
  assert.equal(old.nextPollAt - clock.t, HOUR, 'and the source is active again');
});

test('files that leave a listing are pruned from cache and fold; a vanished source leaves the live fold but keeps its files', async () => {
  const { clock, b, engine, cache, urls, put } = setup();
  const ops = await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  await put('folder-a', 'ops-d-2.jsonl.gz', [link('b', 'x', t0)]);
  await engine.start();
  await engine.follow(drive('folder-a'));
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a'), U('b')]);
  b.removeFile('folder-a', ops.id);
  await put('folder-a', 'snapshot-2.jsonl.gz', [link('c', 'x', t0)]);
  await engine.checkNow();
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('b'), U('c')]);
  assert.equal(await cache.file(ops), null);

  b.folders.delete('folder-a');
  await engine.checkNow();
  await clock.advance(HOUR);
  assert.deepEqual(urls(), []);
  assert.equal(engine.status().sources[0].lastError?.code, 'notfound');
  assert.equal(engine.status().sources[0].vanished, true);
  const [dump] = engine.dump();
  assert.deepEqual(dump.records.map(r => (r as { url: string }).url).sort(), [U('b'), U('c')], 'the archive still gets them');
  assert.equal(dump.vanished, true);
});

test('a source vanishes only after two 404 listings an hour apart; one 404 retries within the hour', async () => {
  const { clock, b, engine, urls, put } = setup();
  await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  await engine.start();
  await engine.follow(drive('folder-a'));
  await clock.advance(1000);
  const lists = () => b.calls.filter(c => c.op === 'list').length;
  const st = () => engine.status().sources[0];

  const folder = b.folders.get('folder-a')!;
  b.folders.delete('folder-a');
  await engine.checkNow();
  const first = clock.t;
  assert.equal(st().vanished, false, 'one 404 is not enough');
  assert.deepEqual(urls(), [U('a')]);
  assert.ok(st().nextPollAt - first <= HOUR, 'a retry within the hour');
  await engine.checkNow();
  assert.equal(st().vanished, false, 'a second 404 too soon is not enough');

  b.folders.set('folder-a', folder);
  await engine.checkNow();
  b.folders.delete('folder-a');
  await engine.checkNow();
  await clock.advance(HOUR - 1);
  assert.equal(st().vanished, false, 'a listing that worked restarts the count');
  const n = lists();
  await clock.advance(1);
  assert.ok(lists() > n, 'retried by itself');
  assert.equal(st().vanished, true, '404s an hour apart');
  assert.deepEqual(urls(), []);

  b.folders.set('folder-a', folder);
  await engine.checkNow();
  assert.equal(st().vanished, false, 'a folder that comes back is live again');
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('a')]);
});

test('unfollow drops the source, its queue, and its cached files', async () => {
  const { clock, b, engine, cache, urls, put } = setup();
  b.latencyMs = op => (op === 'read' ? 1000 : 0);
  await put('folder-a', 'ops-d-1.jsonl.gz', [link('a', 'x', t0)]);
  await put('folder-b', 'ops-d-1.jsonl.gz', [link('b', 'x', t0)]);
  await engine.start();
  const a = await engine.follow(drive('folder-a'));
  await engine.follow(drive('folder-b'));
  await clock.advance(10);
  await engine.unfollow(a);
  await clock.advance(5000);
  assert.deepEqual(urls(), [U('b')]);
  assert.deepEqual((await cache.filesOf()).map(f => f.source), ['drive:folder-b']);
  assert.deepEqual((await cache.sources()).map(s => s.id), ['drive:folder-b']);
});

test('encrypted sources decode with the follow key; without it the file counts as unreadable', async () => {
  const { clock, engine, urls, put } = setup();
  const key = await generateKey();
  await put('folder-sealed', 'ops-d-1.jsonl.gz', [link('s', 'x', t0)], clock.t, key);
  await put('folder-nokey', 'ops-d-1.jsonl.gz', [link('n', 'x', t0)], clock.t, key);
  await engine.start();
  await engine.follow({ kind: 'drive', folderId: 'folder-sealed', key: await exportKey(key) });
  await engine.follow(drive('folder-nokey'));
  await clock.advance(1000);
  assert.deepEqual(urls(), [U('s')]);
  const nokey = engine.status().sources.find(s => s.id === 'drive:folder-nokey')!;
  assert.equal(nokey.have, 1);
  assert.equal(nokey.unreadable, 1);
});

test('landed files within emitDelayMs share one fold event', async () => {
  const { clock, engine, events, put } = setup({ emitDelayMs: 50 });
  for (let i = 0; i < 4; i++) await put('folder-a', `ops-d-${i}.jsonl.gz`, [link(`a${i}`, 'x', t0)]);
  await engine.start();
  events.length = 0;
  await engine.follow(drive('folder-a'));
  await clock.advance(1000);
  const folds = events.filter(e => e.type === 'fold');
  assert.equal(folds.length, 1);
  assert.equal(folds[0].type === 'fold' && folds[0].folded.entries.size, 4);
});
