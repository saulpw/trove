import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError } from '../../src/net/backend/types';
import { COMPACT_AT, IDLE_MS, OwnTrove, type OwnOptions } from '../../src/net/own';
import { memoryQueue } from '../../src/net/queue';
import { account, followerView, memKV, urls } from './own-helpers';
import { settle, TestClock } from './sync-clock';

const PUB = { kind: 'drive', folderId: 'fake-published-folder' } as const;

/** One browser: a device ID, a queue, and a clock that only moves when told, which Drive's file times follow. */
function browser(start?: number) {
  const clock = new TestClock(start);
  let tick = 0;
  const acct = account(() => clock.now() + ++tick);
  const kv = memKV();
  const queue = memoryQueue();
  const open = (opts: OwnOptions = {}, owner = acct.owner.device()) =>
    OwnTrove.open(owner, true, { storage: kv, clock, now: clock.now, queue, ...opts });
  /** a tab that will close before its idle write */
  const closing = (owner = acct.owner.device()) => open({ idleMs: Infinity }, owner);
  const published = async () => urls((await followerView(acct.b, PUB)).values());
  const writes = () => acct.b.calls.filter(c => c.op === 'write').length;
  const kinds = async () => ({
    pub: (await acct.b.listSource(PUB)).map(f => f.kind),
    priv: (await acct.owner.listPrivate()).map(f => f.kind),
  });
  return { acct, clock, kv, queue, open, closing, published, writes, kinds };
}

const local = (day: number, h: number, m = 0): number => new Date(2026, 11, day, h, m).getTime();

test('nothing is written while ops keep arriving; the write comes 5 min after the last', async () => {
  const { clock, open, published, writes } = browser();
  const me = await open();
  for (let i = 0; i < 10; i++) {
    me.addLink({ url: `https://${i}.example/`, tags: 'x' });
    await clock.advance(IDLE_MS - 1000);
  }
  assert.equal(writes(), 0, 'each op restarts the wait');
  assert.equal(me.pending(), 10);
  await clock.advance(999);
  assert.equal(writes(), 0);
  await clock.advance(1);
  await settle();
  assert.equal(me.pending(), 0);
  assert.equal(writes(), 1, 'one file for the burst');
  assert.equal((await published()).length, 10);
});

test('every kind of change resets the idle timer', async () => {
  const { clock, open, writes } = browser();
  const me = await open();
  const changes = [
    () => me.addLink({ url: 'https://a.example/', tags: 'x' }),
    () => me.meta({ url: 'https://a.example/', title: 'A' }),
    () => me.vote('https://a.example/', 'x', 1),
    () => me.save({ url: 'https://b.example/', via: 'drive' }),
    () => me.alias('vidya', 'games', 1),
    () => me.follow({ kind: 'drive', folderId: 'alice-folder-0001' }),
    () => me.setSetting('theme', 'dark'),
    () => me.rename('drive:alice-folder-0001', 'alice'),
  ];
  for (const change of changes) {
    change();
    assert.deepEqual(clock.pending(), [IDLE_MS]);
    await clock.advance(IDLE_MS / 2);
  }
  assert.equal(writes(), 0);
  await clock.advance(IDLE_MS / 2);
  assert.equal(me.pending(), 0);
});

test('every op is queued durably as it is made, and leaves the queue only once Drive has it', async () => {
  const { acct, queue, open } = browser();
  const me = await open();
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  me.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  await settle();
  assert.deepEqual([...queue.rows.values()].map(r => r.space).sort(), ['priv', 'pub']);
  assert.ok([...queue.rows.values()].every(r => r.who === `me@example.com ${me.device}`));
  acct.b.failNext('write', new BackendError('http'));
  await assert.rejects(me.flush());
  await settle();
  assert.equal(queue.rows.size, 1, 'the private file landed; the published one stays queued');
  await me.flush();
  assert.equal(queue.rows.size, 0);
});

test('a closed tab: its unsent ops come back on the next open and go out on the idle rule', async () => {
  const { clock, open, closing, queue, published } = browser();
  const tab = await closing();
  tab.addLink({ url: 'https://a.example/', tags: 'x' });
  tab.vote('https://a.example/', 'x', 1);
  tab.setSetting('theme', 'dark');
  await clock.advance(60_000);
  assert.equal(queue.rows.size, 3);

  const next = await open();
  assert.equal(next.pending(), 3, 'restored');
  assert.deepEqual(urls(next.records()), ['https://a.example/']);
  assert.equal(next.setting('theme'), 'dark');
  assert.deepEqual(await published(), [], 'not yet: the last change was a minute ago');
  await clock.advance(IDLE_MS - 60_000);
  assert.equal(next.pending(), 0);
  assert.deepEqual(await published(), ['https://a.example/']);
  assert.equal(queue.rows.size, 0);
});

test('restored ops older than the idle wait go out at once; ones Drive already has are dropped', async () => {
  const { clock, open, closing, queue, published, writes } = browser();
  const tab = await closing();
  tab.addLink({ url: 'https://a.example/', tags: 'x' });
  tab.addLink({ url: 'https://b.example/', tags: 'x' });
  await settle();
  const [a] = [...queue.rows.values()];
  await tab.flush();
  await queue.put([a]);
  tab.addLink({ url: 'https://c.example/', tags: 'x' });
  await clock.advance(IDLE_MS);
  const sent = writes();

  const next = await open({ onError: e => assert.fail(e as Error) });
  assert.equal(next.pending(), 1, 'only the op Drive lacks');
  await clock.advance(0);
  assert.equal(writes(), sent + 1);
  assert.deepEqual(await published(), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
  assert.equal(queue.rows.size, 0);
});

test('two tabs on one device: an op one tab sent is not sent again by the other', async () => {
  const { clock, open, writes } = browser();
  const first = await open();
  first.addLink({ url: 'https://a.example/', tags: 'x' });
  await settle();
  const second = await open();
  assert.equal(second.pending(), 1);
  await second.flush();
  const sent = writes();
  await first.flush();
  assert.equal(writes(), sent, 'the first tab found it gone from the queue');
  assert.equal(first.pending(), 0);
  await clock.advance(IDLE_MS);
});

test('flushes take the lock, named for the account and device', async () => {
  const names: string[] = [];
  const { open } = browser();
  const me = await open({ lock: (name, fn) => { names.push(name); return fn(); } });
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await me.flush();
  assert.deepEqual(names, [`trove-net-flush me@example.com ${me.device}`]);
});

test('a closing page sends what was encoded ahead by keepalive; the next open finds it in Drive', async () => {
  const { acct, open, queue, published } = browser();
  const me = await open();
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  me.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  await settle();
  me.beacon();
  assert.deepEqual(acct.b.calls.filter(c => c.op === 'keepalive').length, 2);
  assert.deepEqual(await published(), ['https://a.example/']);
  await settle();
  assert.equal(me.pending(), 0);
  assert.equal(queue.rows.size, 0);

  me.addLink({ url: 'https://b.example/', tags: 'x' });
  me.beacon();
  assert.equal(acct.b.calls.filter(c => c.op === 'keepalive').length, 2, 'not encoded yet: left to the queue');
  assert.equal(me.pending(), 1);
});

test('a keepalive that never starts leaves the ops queued for the next open', async () => {
  const { acct, open, closing, queue } = browser();
  const owner = acct.owner.device();
  owner.keepaliveOff = true;
  const tab = await closing(owner);
  tab.addLink({ url: 'https://a.example/', tags: 'x' });
  tab.addLink({ url: 'https://b.example/', tags: 'x' });
  await settle();
  tab.beacon();
  await settle();
  assert.equal(queue.rows.size, 2);
  assert.equal((await open()).pending(), 2);
});

test('no compaction while every ops file is from today', async () => {
  const { clock, open, kinds } = browser(local(1, 9));
  const me = await open();
  for (let i = 0; i < 3; i++) {
    me.addLink({ url: `https://${i}.example/`, tags: 'x' });
    me.setSetting('n', i);
    await me.flush();
    await clock.advance(1000);
  }
  await me.refresh();
  await open();
  assert.deepEqual(await kinds(), { pub: ['ops', 'ops', 'ops'], priv: ['ops', 'ops', 'ops'] });
});

test('an ops file from before today: compacted in the background when the app opens, never by the add popup', async () => {
  const { acct, clock, kv, queue, open, kinds, published } = browser(local(1, 23));
  const me = await open();
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  me.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  await me.flush();
  await clock.advance(2 * 3600_000);

  const popup = await OwnTrove.openToAppend(acct.owner.device(), true, { storage: kv, clock, now: clock.now, queue });
  popup.addLink({ url: 'https://b.example/', tags: 'x' });
  await popup.flush();
  assert.deepEqual(await kinds(), { pub: ['ops', 'ops'], priv: ['ops'] });

  const next = await open();
  // open doesn't wait for the compaction; a second compact queues behind it and finds nothing due
  assert.equal(await next.compact(false), false);
  assert.deepEqual(await kinds(), { pub: ['snapshot'], priv: ['snapshot'] });
  assert.deepEqual(await published(), ['https://a.example/', 'https://b.example/']);
  assert.equal(next.follows().length, 1);
});

test('the refresh after midnight compacts what was written the day before', async () => {
  const { clock, open, kinds } = browser(local(1, 23, 55));
  const me = await open();
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await me.flush();
  await me.refresh();
  assert.deepEqual((await kinds()).pub, ['ops']);
  await clock.advance(10 * 60_000);
  await me.refresh();
  assert.deepEqual((await kinds()).pub, ['snapshot']);
  await me.refresh();
  assert.deepEqual((await kinds()).pub, ['snapshot'], 'a snapshot alone is never due');
});

test('past 50 ops files a refresh compacts them the same day; a flush never does', async () => {
  assert.equal(COMPACT_AT.files, 50);
  const { open, kinds } = browser(local(1, 9));
  const me = await open({ compactAt: undefined });
  for (let i = 0; i < 51; i++) {
    me.addLink({ url: `https://${i}.example/`, tags: 'x' });
    await me.flush();
    if (i === 49) await me.refresh();
  }
  assert.equal((await kinds()).pub.length, 51);
  await me.refresh();
  assert.deepEqual((await kinds()).pub, ['snapshot']);
});

test('forced, compaction ignores the daily rule, and counts pending changes as they go out', async () => {
  const { open, kinds } = browser(local(1, 9));
  let told = 0;
  const me = await open({ onPending: () => told++ });
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await me.flush();
  me.addLink({ url: 'https://b.example/', tags: 'x' });
  assert.equal(me.pending(), 1);
  const before = told;
  await me.flush();
  assert.equal(me.pending(), 0);
  assert.ok(told > before, 'told when the write landed');
  assert.equal(await me.compact(), true);
  assert.deepEqual((await kinds()).pub, ['snapshot']);
  assert.equal(await me.compact(), false, 'nothing left to merge');
});

test('stalled on sign-in, ops wait in the queue; reconnect sends them', async () => {
  const { acct, clock, open, queue, published } = browser();
  const me = await open({ onError: () => {} });
  acct.b.failNext('write', new BackendError('auth'), { times: 2 });
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await clock.advance(IDLE_MS);
  assert.equal(me.stalled, true);
  me.addLink({ url: 'https://b.example/', tags: 'x' });
  assert.deepEqual(clock.pending(), [], 'no idle write while stalled');
  await settle();
  assert.equal(queue.rows.size, 2);
  await assert.rejects(me.flush());
  await me.flush();
  assert.deepEqual(await published(), ['https://a.example/', 'https://b.example/']);
  assert.equal(queue.rows.size, 0);
});
