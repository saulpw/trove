import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Rec } from '../../src/net/core/records';
import { fold, liveEntries } from '../../src/net/core/fold';
import { BackendError } from '../../src/net/backend/types';
import { troveToRecords } from '../../src/net/backend/plainurl';
import { checkPrivate, compactRecords, deviceId, foldPrivate, NAME_MAX, type KV, type PrivRec } from '../../src/net/own';
import { account, device, followerView, memKV, urls } from './own-helpers';

const PUB = { kind: 'drive', folderId: 'fake-published-folder' } as const;

test('device id persists in storage and survives storage that throws', () => {
  const kv = memKV();
  const id = deviceId(kv);
  assert.match(id, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(deviceId(kv), id);
  const blocked: KV = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.notEqual(deviceId(blocked), deviceId(blocked));
  assert.match(deviceId(null), /^[A-Za-z0-9_-]{12}$/);
});

test('connect publishes the folder and the follow link names it', async () => {
  const acct = account();
  const me = await device(acct);
  assert.equal(me.account.email, 'me@example.com');
  assert.deepEqual(me.target, PUB);
  assert.equal(me.followLink('https://app.example/net/'), 'https://app.example/net/#follow=fake-published-folder');
  assert.deepEqual(await acct.b.listSource(PUB), []);
});

test('writes batch into one op file per flush, readable by a follower', async () => {
  const acct = account();
  const me = await device(acct);
  me.addLink({ url: 'https://a.example/?utm_source=x', title: 'A', tags: 'Games retro' });
  me.vote('https://a.example/', 'games', 1);
  me.alias('vidya', 'games', 1);
  me.save({ url: 'https://b.example/', via: 'drive:someone' });
  me.meta({ url: 'https://b.example/', title: 'B' });
  me.deleteLink('https://c.example/');
  assert.equal(me.pending(), 6);
  assert.throws(() => me.addLink({ url: 'javascript:alert(1)', tags: '' }), /bad link: url/);
  await me.flush();
  assert.equal(me.pending(), 0);
  const files = await acct.b.listSource(PUB);
  assert.equal(files.length, 1);
  assert.match(files[0].name, new RegExp(`^ops-${me.device}-\\d{8}T\\d{9}Z\\.jsonl\\.gz$`));
  const seen = await followerView(acct.b, PUB);
  assert.deepEqual([...seen.values()].map(r => r.type), ['link', 'vote', 'alias', 'save', 'meta', 'delete']);
  const link = [...seen.values()][0] as Extract<Rec, { type: 'link' }>;
  assert.equal(link.url, 'https://a.example/');
  assert.equal(link.tags, 'games retro');
});

test('writes flush by themselves after the idle wait, in one file', async () => {
  const acct = account();
  const me = await device(acct, { idleMs: 20 });
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  me.addLink({ url: 'https://b.example/', tags: 'x' });
  me.follow({ kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  assert.equal((await acct.b.listSource(PUB)).length, 0);
  await new Promise(r => setTimeout(r, 60));
  assert.equal((await acct.b.listSource(PUB)).length, 1);
  assert.equal((await acct.owner.listPrivate()).length, 1);
  assert.equal(me.pending(), 0);
});

test('a failed write stays queued, reports through onError, and goes out on the next flush', async () => {
  const acct = account();
  const errors: unknown[] = [];
  const me = await device(acct, { idleMs: 5, onError: e => errors.push(e) });
  acct.b.failNext('write', new BackendError('auth'));
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal((errors[0] as BackendError).code, 'auth');
  assert.equal(me.pending(), 1);
  await me.flush();
  assert.deepEqual(urls((await followerView(acct.b, PUB)).values()), ['https://a.example/']);
});

test('a write refused for sign-in stalls background saves until a flush gets through; other failures do not', async () => {
  const acct = account();
  const errors: unknown[] = [];
  const me = await device(acct, { idleMs: 5, onError: e => errors.push(e) });
  const writes = () => acct.b.calls.filter(c => c.op === 'write').length;
  acct.b.failNext('write', new BackendError('http'));
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(me.stalled, false);
  acct.b.failNext('write', new BackendError('auth'));
  me.addLink({ url: 'https://b.example/', tags: 'x' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(me.stalled, true);
  const sent = writes();
  me.addLink({ url: 'https://c.example/', tags: 'x' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(writes(), sent, 'no blind retry while stalled');
  assert.deepEqual(errors.map(e => (e as BackendError).code), ['http', 'auth']);
  assert.equal(me.pending(), 3);
  await me.flush();
  assert.equal(me.stalled, false);
  assert.deepEqual(urls((await followerView(acct.b, PUB)).values()), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
  me.addLink({ url: 'https://d.example/', tags: 'x' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(me.pending(), 0, 'background saves run again');
});

test('follows live in appDataFolder: follow and unfollow, latest wins', async () => {
  const acct = account();
  const me = await device(acct);
  const alice = { kind: 'drive', folderId: 'alice-folder-0001', key: 'k'.repeat(43) } as const;
  const plain = { kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' } as const;
  assert.equal(me.follow(alice).source, 'drive:alice-folder-0001');
  me.follow(plain);
  me.unfollow(plain);
  me.setSetting('theme', 'dark');
  await me.flush();
  assert.deepEqual(me.follows().map(f => f.target), [alice]);
  assert.equal(me.setting('theme'), 'dark');
  assert.deepEqual(await acct.b.listSource(PUB), []);
  const files = await acct.owner.listPrivate();
  assert.equal(files.length, 1);
  assert.match(files[0].name, /^ops-/);
});

test('private records drop anything malformed', () => {
  const ok: PrivRec = { type: 'follow', id: 'abcdefgh', ts: 1, src: '#follow=alice-folder-0001', v: 1 };
  const { follows } = foldPrivate([ok, { ...ok, id: 'abcdefgi', ts: 2, src: '#follow=javascript:x' } as PrivRec]);
  assert.deepEqual(follows.map(f => f.source), ['drive:alice-folder-0001']);
});

test('compaction keeps what folds the same: superseded ops go, deletes stay unless re-added', () => {
  const r = (type: string, ts: number, extra: object) => ({ type, id: `op${String(ts).padStart(6, '0')}`, ts, ...extra }) as Rec;
  const recs = [
    r('link', 1, { url: 'https://a/', tags: 'x' }),
    r('link', 2, { url: 'https://a/', tags: 'y' }),
    r('delete', 3, { url: 'https://a/' }),
    r('link', 4, { url: 'https://b/', tags: 'x' }),
    r('delete', 5, { url: 'https://b/' }),
    r('link', 6, { url: 'https://b/', tags: 'z' }),
    r('delete', 7, { url: 'https://gone/' }),
    r('vote', 8, { url: 'https://a/', tag: 'x', v: 1 }),
    r('vote', 9, { url: 'https://a/', tag: 'x', v: 0 }),
  ];
  assert.deepEqual(compactRecords(recs).map(x => x.ts).sort((a, b) => a - b), [2, 3, 6, 7, 9]);
  const view = (rs: Rec[]) => {
    const f = fold([{ author: 'me', source: 's', records: rs }]);
    return [...f.entries.keys()].map(u => [u, liveEntries(f, u).map(e => e.rec.ts)]);
  };
  assert.deepEqual(view(compactRecords(recs)), view(recs));
});

test('past N op files a refresh writes a snapshot, then trashes the files it covers; a flush never does', async () => {
  const acct = account();
  const me = await device(acct, { compactAt: { files: 3, bytes: 1 << 20 } });
  for (let i = 0; i < 3; i++) {
    me.addLink({ url: `https://${i}.example/`, tags: 'x' });
    await me.flush();
  }
  await me.refresh();
  assert.equal((await acct.b.listSource(PUB)).length, 3);
  me.deleteLink('https://0.example/');
  me.addLink({ url: 'https://1.example/', tags: 'y' });
  await me.flush();
  assert.equal((await acct.b.listSource(PUB)).length, 4);
  await me.refresh();
  const files = await acct.b.listSource(PUB);
  assert.deepEqual(files.map(f => f.kind), ['snapshot']);
  const seen = await followerView(acct.b, PUB);
  assert.deepEqual([...seen.values()].map(r => `${r.type} ${'url' in r ? r.url : ''}`).sort(), [
    'delete https://0.example/', 'link https://0.example/', 'link https://1.example/', 'link https://2.example/',
  ]);
});

test('compaction by size, and of the private space', async () => {
  const acct = account();
  const me = await device(acct, { compactAt: { files: 100, bytes: 50 } });
  me.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  me.addLink({ url: 'https://a.example/', title: 'x'.repeat(200), tags: 'x' });
  await me.flush();
  await me.refresh();
  assert.deepEqual((await acct.b.listSource(PUB)).map(f => f.kind), ['snapshot']);
  assert.deepEqual((await acct.owner.listPrivate()).map(f => f.kind), ['snapshot']);
  assert.equal(me.follows().length, 1);
});

test('a file listed but gone mid-read is a compaction race: relist rather than fail', async () => {
  const acct = account();
  const me = await device(acct);
  me.addLink({ url: 'https://a.example/', tags: 'x' });
  await me.flush();
  const other = await device(acct);
  me.addLink({ url: 'https://b.example/', tags: 'x' });
  await me.flush();
  const [, second] = await acct.b.listSource(PUB);
  acct.b.failNext('readown', new BackendError('notfound'), { match: second.id });
  await other.refresh();
  assert.deepEqual(urls(other.records()), ['https://a.example/', 'https://b.example/']);
});

test('nicknames are private records per source: latest wins, empty clears, other devices see them', async () => {
  const acct = account();
  const me = await device(acct);
  me.rename('drive:alice-folder-0001', '  Alice   K ');
  me.rename('url:https://trove.saul.pw/trove.jsonl', 'saul');
  me.rename('url:https://trove.saul.pw/trove.jsonl', '');
  assert.throws(() => me.rename('drive:bob-folder-0001', 'x'.repeat(NAME_MAX + 1)));
  await me.flush();
  assert.deepEqual([...me.names()], [['drive:alice-folder-0001', 'Alice K']]);
  assert.deepEqual(await acct.b.listSource(PUB), [], 'nicknames are not published');
  const other = await device(acct);
  assert.deepEqual([...other.names()], [['drive:alice-folder-0001', 'Alice K']]);
});

test('nickname records: bad source ids, long or control-character names are dropped', () => {
  const ok = { type: 'name', id: 'abcdefgh', ts: 1, src: 'drive:alice-folder-0001', name: 'alice' };
  assert.deepEqual(checkPrivate(ok), ok);
  for (const bad of [{ src: 'alice' }, { src: 'drive:' }, { src: 'drive:a b' }, { name: 'x'.repeat(NAME_MAX + 1) }, { name: 'a\u0007b' }, { name: 7 }]) {
    assert.equal(checkPrivate({ ...ok, ...bad }), null, JSON.stringify(bad));
  }
});

test('importLinks keeps trove.jsonl dates and skips what the trove holds', async () => {
  const acct = account();
  const me = await device(acct);
  const recs = await troveToRecords([
    '{"url": "https://a.example/", "added": "2023-01-29T18:32:37+00:00", "title": "A", "tags": "games retro"}',
    '{"url": "https://b.example/", "added": "2023-02-01T00:00:00+00:00"}',
  ].join('\n'));
  assert.equal(me.importLinks(recs), 2);
  assert.equal(me.importLinks(recs), 0);
  await me.flush();
  const a = me.records().find(r => r.type === 'link' && r.url === 'https://a.example/');
  assert.equal(a?.ts, Date.parse('2023-01-29T18:32:37+00:00'));
  assert.equal(me.pending(), 0);
});
