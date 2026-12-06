import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps, encodeOps } from '../../src/net/core/codec';
import { formatOps, type AliasRec } from '../../src/net/core/records';
import { PlainUrlBackend, troveToRecords } from '../../src/net/backend/plainurl';
import { BackendError, sha256Hex } from '../../src/net/backend/types';
import { entryFor, fakeSite, HEADER, INDEX_URL, indexBody, sibling } from './backend-fakesite';

const TROVE = [
  { url: 'https://example.com/a?utm_source=x', added: '2026-01-29T18:32:37.238807+00:00', title: 'A', tags: 'games Retro bad/tag', notes: 'kim: nice', thumbnail: 'https://example.com/a.png' },
  { url: 'https://example.com/b', added: '2026-02-01T00:00:00+00:00' },
  { url: 'javascript:alert(1)', added: '2026-02-01T00:00:00+00:00', title: 'evil' },
  { url: 'https://example.com/c', added: '2026-02-02T00:00:00+00:00', title: 'x'.repeat(600), thumbnail: 'data:image/png;base64,AA' },
].map(l => JSON.stringify(l)).join('\n') + '\nnot json\n';

test('trove.jsonl lines become link records; bad URLs and lines drop, bad tags drop one by one', async () => {
  const recs = await troveToRecords(TROVE);
  assert.deepEqual(recs.map(r => [r.url, r.tags, r.ts]), [
    ['https://example.com/a', 'games retro', Date.parse('2026-01-29T18:32:37.238Z')],
    ['https://example.com/b', '', Date.parse('2026-02-01T00:00:00Z')],
    ['https://example.com/c', '', Date.parse('2026-02-02T00:00:00Z')],
  ]);
  assert.deepEqual({ ...recs[0], id: '' }, {
    type: 'link', id: '', ts: recs[0].ts, url: 'https://example.com/a', tags: 'games retro',
    title: 'A', desc: 'kim: nice', thumb: 'https://example.com/a.png',
  });
  assert.equal(recs[2].title!.length, 500, 'long titles are clipped, not dropped');
  assert.equal(recs[2].thumb, undefined);
});

test('op IDs are stable across reads, so a re-import folds as the same links', async () => {
  const [a, b] = [await troveToRecords(TROVE), await troveToRecords(TROVE)];
  assert.deepEqual(a.map(r => r.id), b.map(r => r.id));
  assert.equal(new Set(a.map(r => r.id)).size, a.length);
  assert.ok(a.every(r => /^[A-Za-z0-9_-]{22}$/.test(r.id)));
});

test('editing a line\'s title, tags, or notes gives it a new op ID', async () => {
  const line = { url: 'https://example.com/a', added: '2026-01-01T00:00:00Z', title: 'A', tags: 'games', notes: 'n' };
  const idOf = async (l: object) => (await troveToRecords(JSON.stringify(l)))[0].id;
  const base = await idOf(line);
  for (const edit of [{ title: 'B' }, { tags: 'games retro' }, { notes: 'm' }]) assert.notEqual(await idOf({ ...line, ...edit }), base);
  assert.equal(await idOf({ ...line }), base);
});

test('a plain-URL source lists as one snapshot whose ID follows the body, and reads as ops', async () => {
  let body = TROVE;
  let gets = 0;
  const fetchFn = (async (url: string) => {
    gets++;
    return url.endsWith('/missing') ? new Response('', { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;
  const plain = new PlainUrlBackend(fetchFn);
  const src = { kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' } as const;
  const [f] = await plain.listSource(src);
  assert.equal(f.kind, 'snapshot');
  assert.match(f.id, /^url:[0-9a-f]{32}$/);
  const { records } = await decodeOps(await plain.readFile(src, f));
  assert.equal(records.length, 3);
  assert.equal(gets, 1, 'the listing already holds the bytes');
  body += JSON.stringify({ url: 'https://example.com/d', added: '2026-03-01T00:00:00Z' }) + '\n';
  const [g] = await plain.listSource(src);
  assert.notEqual(g.id, f.id);
  await assert.rejects(plain.readFile(src, f), (e: BackendError) => e.code === 'notfound');
  await assert.rejects(plain.listSource({ kind: 'url', url: 'https://x.test/missing' }), (e: BackendError) => e.code === 'notfound');
});

test('a plain URL may serve an ops file: gzipped passes through, uncompressed is re-encoded', async () => {
  const recs: AliasRec[] = [{ type: 'alias', id: 'vocab-alias-1', ts: 1, from: 'open-source', to: 'oss', v: 1 }];
  const gz = await encodeOps(recs);
  for (const body of [gz, formatOps(recs)]) {
    const plain = new PlainUrlBackend((async () => new Response(body)) as unknown as typeof fetch);
    const src = { kind: 'url', url: 'https://trove.saul.pw/net/vocab/trove.jsonl.gz' } as const;
    const [f] = await plain.listSource(src);
    const bytes = await plain.readFile(src, f);
    if (typeof body !== 'string') assert.deepEqual(bytes, gz, 'served bytes untouched');
    assert.deepEqual((await decodeOps(bytes)).records, recs);
  }
});

test('the site linkset parses: every line a link, all tagged goodlinks', async () => {
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync('src/_site.jsonl', 'utf8').trim().split('\n');
  const recs = await troveToRecords(lines.join('\n'));
  assert.equal(recs.length, lines.length);
  assert.ok(recs.every(r => r.tags.split(' ').includes('goodlinks')));
});

const ops = (id: string): AliasRec[] => [{ type: 'alias', id, ts: 1, from: 'open-source', to: 'oss', v: 1 }];
const SRC = { kind: 'url', url: INDEX_URL } as const;

test('an index lists its sibling published files, content-addressed; each reads as the bytes served', async () => {
  const snap = await encodeOps(ops('index-snap-01'));
  const op = await encodeOps(ops('index-ops-001'));
  const site = fakeSite({
    [INDEX_URL]: indexBody([
      await entryFor('snapshot-20261204T120000000Z.jsonl.gz', snap, { modified: '2026-12-04T12:00:00Z' }),
      await entryFor('ops-laptop-20261204T130000000Z.jsonl.gz', op, { modified: 'yesterday', extra: 'ignored' }),
    ]),
    [sibling('snapshot-20261204T120000000Z.jsonl.gz')]: snap,
    [sibling('ops-laptop-20261204T130000000Z.jsonl.gz')]: op,
  });
  const files = await site.plain.listSource(SRC);
  assert.deepEqual(files.map(f => [f.kind, f.name, f.size, f.modified]), [
    ['snapshot', 'snapshot-20261204T120000000Z.jsonl.gz', snap.length, Date.parse('2026-12-04T12:00:00Z')],
    ['ops', 'ops-laptop-20261204T130000000Z.jsonl.gz', op.length, 0],
  ]);
  assert.equal(files[0].id, `url:${(await sha256Hex(snap)).slice(0, 32)}`);
  assert.equal(site.gets.length, 1, 'listing downloads only the index');
  assert.deepEqual(await site.plain.readFile(SRC, files[1]), op, 'served bytes untouched');
  assert.deepEqual((await decodeOps(await site.plain.readFile(SRC, files[0]))).records, ops('index-snap-01'));
  assert.deepEqual(site.gets.slice(1), [sibling('ops-laptop-20261204T130000000Z.jsonl.gz'), sibling('snapshot-20261204T120000000Z.jsonl.gz')]);
});

test('a file the last index lacked relists once; one still unlisted is notfound; a dropped file 404s', async () => {
  const a = await encodeOps(ops('index-ops-00a'));
  const b = await encodeOps(ops('index-ops-00b'));
  const [ea, eb] = [await entryFor('ops-x-1.jsonl.gz', a), await entryFor('ops-x-2.jsonl.gz', b)];
  const site = fakeSite({ [INDEX_URL]: indexBody([ea]), [sibling('ops-x-1.jsonl.gz')]: a, [sibling('ops-x-2.jsonl.gz')]: b });
  const [fa] = await site.plain.listSource(SRC);
  site.files[INDEX_URL] = indexBody([ea, eb]);
  const fb = { ...fa, id: `url:${eb.sha256.slice(0, 32)}`, name: 'ops-x-2.jsonl.gz', size: b.length, sha256: eb.sha256 };
  assert.deepEqual(await site.plain.readFile(SRC, fb), b);
  assert.deepEqual(site.gets, [INDEX_URL, INDEX_URL, sibling('ops-x-2.jsonl.gz')]);
  await assert.rejects(site.plain.readFile(SRC, { ...fb, id: 'url:' + '0'.repeat(32) }), (e: BackendError) => e.code === 'notfound');
  site.files[INDEX_URL] = indexBody([eb]);
  delete site.files[sibling('ops-x-1.jsonl.gz')];
  await assert.rejects(site.plain.readFile(SRC, fa), (e: BackendError) => e.code === 'notfound');
  const [fb2] = await site.plain.listSource(SRC);
  delete site.files[sibling('ops-x-2.jsonl.gz')];
  await assert.rejects(site.plain.readFile(SRC, fb2), (e: BackendError) => e.code === 'notfound' && e.extra.status === 404);
});

test('indexed bytes must match the entry: another body or another length is a checksum error', async () => {
  const a = await encodeOps(ops('index-ops-00a'));
  const b = await encodeOps(ops('index-ops-00b'));
  const ea = await entryFor('ops-x-1.jsonl.gz', a);
  const eb = await entryFor('ops-x-2.jsonl.gz', b, { size: b.length + 1 });
  const site = fakeSite({
    [INDEX_URL]: indexBody([ea, eb, { ...eb, name: 'ops-x-3.jsonl.gz' }]),
    [sibling('ops-x-1.jsonl.gz')]: b, [sibling('ops-x-2.jsonl.gz')]: b, [sibling('ops-x-3.jsonl.gz')]: b,
  });
  const files = await site.plain.listSource(SRC);
  assert.deepEqual(files.map(f => f.name), ['ops-x-1.jsonl.gz', 'ops-x-2.jsonl.gz'], 'a repeated sha256 keeps its first entry');
  await assert.rejects(site.plain.readFile(SRC, files[0]), (e: BackendError) => e.code === 'checksum');
  await assert.rejects(site.plain.readFile(SRC, files[1]), (e: BackendError) => e.code === 'checksum');
});

test('an index of another version is refused; entries missing a field, or repeating a name, are skipped', async () => {
  const a = await encodeOps(ops('index-ops-00a'));
  const ea = await entryFor('ops-x-1.jsonl.gz', a);
  const v2 = fakeSite({ [INDEX_URL]: indexBody([ea], { trove: 'index', v: 2 }) });
  await assert.rejects(v2.plain.listSource(SRC), (e: BackendError) => e.code === 'http' && /unsupported index version 2/.test(e.message));
  const site = fakeSite({ [INDEX_URL]: indexBody([
    { name: 'ops-x-0.jsonl.gz', sha256: ea.sha256 },
    { name: 'ops-x-0.jsonl.gz', size: 3 },
    { size: 3, sha256: ea.sha256 },
    ea,
    { ...ea, sha256: 'f'.repeat(64) },
    'not json', '',
  ]) });
  assert.deepEqual((await site.plain.listSource(SRC)).map(f => f.sha256), [ea.sha256]);
});

test('a body that only mentions an index is still one file', async () => {
  const text = JSON.stringify({ url: 'https://example.com/index', added: '2026-01-01T00:00:00Z', title: 'trove index' }) + '\n' + JSON.stringify(HEADER) + '\n';
  const site = fakeSite({ [INDEX_URL]: text });
  const files = await site.plain.listSource(SRC);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, INDEX_URL);
  assert.equal((await decodeOps(await site.plain.readFile(SRC, files[0]))).records.length, 1);
});
