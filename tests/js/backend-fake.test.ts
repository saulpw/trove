import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps } from '../../src/net/core/codec';
import { demoBackend, FakeBackend } from '../../src/net/backend/fake';
import { createBackend } from '../../src/net/backend/index';
import { BackendError } from '../../src/net/backend/types';

const bytes = (s: string) => new TextEncoder().encode(s);
const SRC = { kind: 'drive', folderId: 'folder-alice' } as const;

function fake() {
  const clock = { t: 1_000_000 };
  const slept: number[] = [];
  const b = new FakeBackend({ now: () => clock.t, sleep: async ms => { slept.push(ms); clock.t += ms; } });
  return { b, clock, slept };
}

test('fake lists and reads its folders, with scripted latency per call', async () => {
  const { b, slept } = fake();
  await b.addFile('folder-alice', 'ops-d1-1.jsonl.gz', bytes('one'));
  await b.addFile('folder-alice', 'readme.txt', bytes('skip'));
  b.latencyMs = (op, target) => (op === 'read' ? 200 : target === 'folder-alice' ? 50 : 0);
  const files = await b.listSource(SRC);
  assert.deepEqual(files.map(f => f.name), ['ops-d1-1.jsonl.gz']);
  assert.equal(new TextDecoder().decode(await b.readFile(SRC, files[0])), 'one');
  assert.deepEqual(slept, [50, 200]);
  assert.deepEqual(b.calls, [{ op: 'list', target: 'folder-alice' }, { op: 'read', target: files[0].id }]);
  await assert.rejects(b.listSource({ kind: 'drive', folderId: 'nobody-here' }), (e: BackendError) => e.code === 'notfound');
});

test('fake failures fire for their op and match, the given number of times', async () => {
  const { b } = fake();
  const f = await b.addFile('folder-alice', 'ops-d1-1.jsonl.gz', bytes('one'));
  b.failNext('read', new BackendError('network'), { times: 2, match: f.id });
  b.failNext('list', new BackendError('http'), { match: 'other' });
  await b.listSource(SRC);
  for (let i = 0; i < 2; i++) await assert.rejects(b.readFile(SRC, f), (e: BackendError) => e.code === 'network');
  await b.readFile(SRC, f);
});

test('fake block latches reads, not listings, and reports the time left', async () => {
  const { b, clock } = fake();
  const f = await b.addFile('folder-alice', 'ops-d1-1.jsonl.gz', bytes('one'));
  b.blockFor(60_000);
  clock.t += 20_000;
  await b.listSource(SRC);
  await assert.rejects(b.readFile(SRC, f), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === 40_000);
  clock.t += 40_000;
  await b.readFile(SRC, f);
});

test('fake owner: sign-in gate, published files readable as a source, private files with checksum precondition', async () => {
  const { b } = fake();
  const owner = b.owner;
  await assert.rejects(owner.appendOps('d1', bytes('x')), (e: BackendError) => e.code === 'auth');
  await assert.rejects(owner.connect(false), (e: BackendError) => e.code === 'auth');
  const { folderId } = await owner.connect(true);
  const ops = await owner.appendOps('d1', bytes('x'));
  const snap = await owner.writeSnapshot(bytes('y'));
  const src = { kind: 'drive', folderId } as const;
  assert.deepEqual((await b.listSource(src)).map(f => f.id).sort(), [ops.id, snap.id].sort());
  await owner.trash(ops.id);
  assert.deepEqual((await owner.listPublished()).map(f => f.id), [snap.id]);

  const p1 = await owner.writePrivate('private.json', bytes('1'));
  await assert.rejects(owner.writePrivate('private.json', bytes('2')), (e: BackendError) => e.code === 'changed');
  const p2 = await owner.writePrivate('private.json', bytes('2'), { id: p1.id, sha256: p1.sha256! });
  await assert.rejects(owner.writePrivate('private.json', bytes('3'), { id: p1.id, sha256: p1.sha256! }), (e: BackendError) => e.code === 'changed');
  assert.equal(p2.id, p1.id);
  assert.equal(new TextDecoder().decode(await owner.readPrivate(p1.id)), '2');
  assert.deepEqual((await owner.listPrivate()).map(f => f.name), ['private.json']);
});

test('?backend=fake gives the demo backend, whose sources decode as ops', async () => {
  const b = await createBackend('?backend=fake');
  assert.ok(b instanceof FakeBackend);
  (b as FakeBackend).latencyMs = 0;
  const demo = await demoBackend();
  assert.deepEqual([...demo.folders.keys()], [...(b as FakeBackend).folders.keys()]);
  const src = { kind: 'drive', folderId: 'fake-alice-folder' } as const;
  const [f] = await b.listSource(src);
  const { records, rejected } = await decodeOps(await b.readFile(src, f));
  assert.equal(rejected, 0);
  assert.equal(records.length, 3);
});

test('a trashed published folder: followers get notfound, the owner lists it as empty, as on Drive', async () => {
  const { b } = fake();
  b.owner.signedIn = true;
  const { folderId } = await b.owner.connect(false);
  await b.owner.appendOps('dev', bytes('one'));
  await b.owner.newPublished();
  const stale = Object.assign(b.owner.device(), { signedIn: true });
  await stale.connect(false, folderId);
  await b.owner.trash(folderId);
  await assert.rejects(b.listSource({ kind: 'drive', folderId }), (e: BackendError) => e.code === 'notfound');
  assert.deepEqual(await stale.listPublished(), []);
});
