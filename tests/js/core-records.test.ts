import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRecord, LIMITS, LimitError, newOpId, normUrl, parseOps } from '../../src/net/core/records';

const NOW = 1_800_000_000_000;
const ok = (raw: unknown) => {
  const c = checkRecord(raw, NOW);
  assert.ok(c.ok, `expected ok: ${JSON.stringify(raw)} -> ${!c.ok && c.error}`);
  return c.rec;
};
const rejects = (raw: unknown, error?: string) => {
  const c = checkRecord(raw, NOW);
  assert.equal(c.ok, false, `expected reject: ${JSON.stringify(raw)}`);
  if (error && !c.ok) assert.equal(c.error, error);
};
const base = { id: 'abcdefgh1234', ts: NOW - 1000 };

test('op ids are 22-char base64url and unique', () => {
  const a = newOpId();
  assert.match(a, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(a, newOpId());
});

test('normUrl keeps http(s) only and strips tracking params', () => {
  assert.equal(normUrl('https://a.com/x?utm_source=z&q=1&fbclid=9#frag'), 'https://a.com/x?q=1#frag');
  assert.equal(normUrl('https://a.com/x?utm_medium=z'), 'https://a.com/x');
  assert.equal(normUrl('HTTP://A.COM'), 'http://a.com/');
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,x',
    'file:///etc/passwd', 'ftp://a.com/', 'a.com', '', 'https://user:pw@a.com/', 'https://a.com/' + 'x'.repeat(LIMITS.url)]) {
    assert.equal(normUrl(bad), null, bad);
  }
});

test('each record type validates and drops unknown fields', () => {
  const l = ok({ ...base, type: 'link', url: 'https://a.com/?utm_x=1', tags: 'Games  retro games', title: 'A', evil: '<script>' });
  assert.deepEqual(l, { type: 'link', ...base, url: 'https://a.com/', tags: 'games retro', title: 'A' });
  ok({ ...base, type: 'save', url: 'https://a.com/', via: 'drive:abc' });
  assert.deepEqual(ok({ ...base, type: 'vote', url: 'https://a.com/', tag: '', v: -1 }),
    { type: 'vote', ...base, url: 'https://a.com/', tag: '', v: -1 });
  assert.deepEqual(ok({ ...base, type: 'alias', from: 'vidya', to: 'games vidya computers', v: 1 }),
    { type: 'alias', ...base, from: 'vidya', to: 'games computers', v: 1 });
  ok({ ...base, type: 'delete', url: 'https://a.com/' });
  ok({ ...base, type: 'meta', url: 'https://a.com/', title: 'T' });
});

test('invalid thumbnail is dropped, not fatal', () => {
  const r = ok({ ...base, type: 'link', url: 'https://a.com/', tags: '', thumb: 'javascript:alert(1)' });
  assert.equal('thumb' in r, false);
});

test('invalid records are rejected', () => {
  rejects(null, 'not an object');
  rejects([], 'not an object');
  rejects({ ...base, type: 'bogus' }, 'type');
  rejects({ ...base, id: 'short', type: 'delete', url: 'https://a.com/' }, 'id');
  rejects({ ...base, id: 'has space!', type: 'delete', url: 'https://a.com/' }, 'id');
  rejects({ ...base, ts: 1.5, type: 'delete', url: 'https://a.com/' }, 'ts');
  rejects({ ...base, ts: '1', type: 'delete', url: 'https://a.com/' }, 'ts');
  rejects({ ...base, ts: NOW + LIMITS.futureMs + 1, type: 'delete', url: 'https://a.com/' }, 'ts in the future');
  rejects({ ...base, type: 'link', url: 'javascript:alert(1)', tags: '' }, 'url');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: 'a/b' }, 'tags');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: 'x'.repeat(LIMITS.tag + 1) }, 'tags');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: Array.from({ length: LIMITS.tags + 1 }, (_, i) => `t${i}`).join(' ') }, 'tags');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: ['games'] }, 'tags');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: '', title: 'x'.repeat(LIMITS.title + 1) }, 'title');
  rejects({ ...base, type: 'link', url: 'https://a.com/', tags: '', desc: 'x'.repeat(LIMITS.desc + 1) }, 'desc');
  rejects({ ...base, type: 'vote', url: 'https://a.com/', tag: 'x', v: 2 }, 'v');
  rejects({ ...base, type: 'vote', url: 'https://a.com/', tag: 'a b', v: 1 }, 'tag');
  rejects({ ...base, type: 'alias', from: 'x', to: 'x', v: 1 }, 'to');
  rejects({ ...base, type: 'alias', from: 'x', to: '', v: 1 }, 'to');
  rejects({ ...base, type: 'save', url: 'https://a.com/' }, 'via');
});

test('parseOps skips bad lines and enforces record and line limits', async () => {
  const good = JSON.stringify({ ...base, type: 'delete', url: 'https://a.com/' });
  const longLine = JSON.stringify({ ...base, type: 'link', url: 'https://a.com/', tags: '', pad: 'x'.repeat(LIMITS.line) });
  const { records, rejected } = await parseOps([good, '{not json', '', JSON.stringify({ type: 'link' }), longLine, good].join('\n'), NOW);
  assert.equal(records.length, 2);
  assert.equal(rejected, 3);
  await assert.rejects(parseOps(Array(LIMITS.records + 1).fill('{}').join('\n'), NOW), LimitError);
});

test('a link record keeps empty fields (they clear on edit) and leaves out absent ones', () => {
  const base = { type: 'link', id: 'abcdefgh12', ts: 1, url: 'https://a.example/' };
  assert.deepEqual(ok({ ...base, title: '', desc: '', thumb: '', tags: '' }), { ...base, title: '', desc: '', thumb: '', tags: '' });
  assert.deepEqual(ok({ ...base, title: 'T' }), { ...base, title: 'T' });
  assert.deepEqual(ok({ ...base, ts: 5, added: 2 }), { ...base, ts: 5, added: 2 });
  rejects({ ...base, ts: 5, added: 9 }, 'added');
});
