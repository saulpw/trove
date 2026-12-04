import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps, encodeOps } from '../../src/net/core/codec';
import { formatOps, type AliasRec } from '../../src/net/core/records';
import { PlainUrlBackend, troveToRecords } from '../../src/net/backend/plainurl';
import { BackendError } from '../../src/net/backend/types';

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

test('the site linkset parses: every line a link, internal ones under _ tags', async () => {
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync('src/_site.jsonl', 'utf8').trim().split('\n');
  const recs = await troveToRecords(lines.join('\n'));
  assert.equal(recs.length, lines.length);
  assert.ok(recs.every(r => r.tags.split(' ').some(t => t.startsWith('_'))));
});
