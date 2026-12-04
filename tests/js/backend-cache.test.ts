import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cache, memoryStore, requestPersist, type SourceState } from '../../src/net/backend/cache';
import type { FileMeta } from '../../src/net/backend/types';

const meta = (id: string, sha256?: string): FileMeta => ({ id, name: `ops-${id}.jsonl.gz`, kind: 'ops', size: 3, modified: 0, ...(sha256 ? { sha256 } : {}) });
const bytes = (s: string) => new TextEncoder().encode(s);

const state = (id: string): SourceState => ({
  id, target: { kind: 'drive', folderId: id.replace('drive:', '') }, listing: [meta('f1')],
  listedAt: 1, changedAt: 1, nextPollAt: 2, failures: 0,
});

test('files are kept by ID; a listing with another checksum for the same ID is a miss', async () => {
  const c = new Cache(memoryStore());
  assert.equal(await c.file(meta('f1')), null);
  await c.putFile('drive:A', meta('f1', 'aa'), bytes('one'));
  await c.putFile('drive:A', meta('f2'), bytes('two'));
  assert.deepEqual(await c.file(meta('f1', 'aa')), bytes('one'));
  assert.deepEqual(await c.file(meta('f1')), bytes('one'), 'no listed checksum: trust the ID');
  assert.equal(await c.file(meta('f1', 'bb')), null);
  assert.deepEqual(await c.file(meta('f2', 'cc')), bytes('two'), 'no kept checksum: trust the ID');
});

test('cached bytes are copies: changing what was put or got leaves the cache alone', async () => {
  const c = new Cache(memoryStore());
  const b = bytes('one');
  await c.putFile('drive:A', meta('f1'), b);
  b[0] = 0;
  const got = (await c.file(meta('f1')))!;
  got[1] = 0;
  assert.deepEqual(await c.file(meta('f1')), bytes('one'));
});

test('prune drops only that source\'s files missing from its listing; dropSource clears state and files', async () => {
  const c = new Cache(memoryStore());
  for (const [src, id] of [['drive:A', 'a1'], ['drive:A', 'a2'], ['drive:B', 'b1']]) await c.putFile(src, meta(id), bytes(id));
  assert.deepEqual(await c.prune('drive:A', new Set(['a2'])), ['a1']);
  assert.deepEqual((await c.filesOf()).map(f => f.id).sort(), ['a2', 'b1']);
  assert.deepEqual((await c.filesOf('drive:B')).map(f => f.id), ['b1']);

  await c.putSource(state('drive:A'));
  await c.putSource(state('drive:B'));
  assert.deepEqual(await c.source('drive:A'), state('drive:A'));
  await c.dropSource('drive:A');
  assert.equal(await c.source('drive:A'), undefined);
  assert.deepEqual((await c.sources()).map(s => s.id), ['drive:B']);
  assert.deepEqual((await c.filesOf()).map(f => f.id), ['b1']);
});

test('requestPersist is false where the browser has no storage manager', async () => {
  assert.equal(await requestPersist(), false);
});
