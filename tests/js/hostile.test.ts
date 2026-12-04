import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAutocomplete } from '../../src/autocomplete';
import { Archive, packChunks, type ArchivedSource } from '../../src/net/archive';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { DriveBackend } from '../../src/net/backend/drive';
import { FakeBackend } from '../../src/net/backend/fake';
import { PlainUrlBackend, troveToRecords } from '../../src/net/backend/plainurl';
import { RATE } from '../../src/net/backend/rate';
import { renderNetCards } from '../../src/net/cards';
import { decodeOps, encodeOps, gzip } from '../../src/net/core/codec';
import { fold, liveEntries } from '../../src/net/core/fold';
import { checkRecord, LIMITS, parseOps, type Rec } from '../../src/net/core/records';
import { parseFollow } from '../../src/net/core/share';
import { LocalFollows, FOLLOWS_KEY } from '../../src/net/follows';
import { myVotes, netLinks } from '../../src/net/model';
import { checkPrivate } from '../../src/net/own';
import { storage } from '../../src/net/session';
import { SyncEngine, POLICY } from '../../src/net/sync';
import { fakeDriveFetch, KEY, newDrive, sharedFolder } from './backend-fakedrive';
import { link, src, U } from './core-fixtures';
import { TestClock, foldOf } from './sync-clock';

const NOW = Date.UTC(2026, 11, 1);
const enc = (s: string) => new TextEncoder().encode(s);
const line = (r: object) => JSON.stringify(r);
const base = { id: 'hostile0001', ts: NOW - 1000 };
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

async function withLimits<T>(over: Partial<typeof LIMITS>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...LIMITS };
  Object.assign(LIMITS, over);
  try { return await fn(); } finally { Object.assign(LIMITS, saved); }
}

const SCHEMES = ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', '\tjavascript:alert(1)', 'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)', 'file:///etc/passwd', 'https://user:pass@a.example/'];

test('URLs: javascript:, data:, vbscript:, and credentialed links are rejected; such thumbnails are dropped', () => {
  for (const url of SCHEMES) {
    for (const type of ['link', 'vote', 'save', 'delete', 'meta']) {
      const c = checkRecord({ ...base, type, url, tags: '', tag: '', v: 1, via: 'drive:x' }, NOW);
      assert.equal(c.ok, false, `${type} ${url}`);
    }
    const c = checkRecord({ ...base, type: 'link', url: 'https://a.example/', tags: '', thumb: url }, NOW);
    assert.ok(c.ok && !('thumb' in c.rec), `thumb ${url}`);
  }
});

test('trove.jsonl lines with hostile schemes are dropped', async () => {
  const text = SCHEMES.map(url => line({ url, added: '2026-01-01', title: 'x', thumbnail: SCHEMES[0] })).join('\n');
  const recs = await troveToRecords(text + '\n' + line({ url: 'https://ok.example/', thumbnail: 'javascript:alert(1)' }), NOW);
  assert.deepEqual(recs.map(r => [r.url, r.thumb]), [['https://ok.example/', undefined]]);
});

test('malformed follow links are refused everywhere they enter', () => {
  const bad = ['#follow=javascript:alert(1)', '#follow=data:text/html,x', '#follow=vbscript:x', '#follow=%ZZ', '#follow=' + 'a'.repeat(500),
    '#follow=abcdefghij.notakey', '#follow=<script>', 'javascript:alert(1)', '#follow=file%3A%2F%2F%2Fetc%2Fpasswd'];
  for (const b of bad) assert.equal(parseFollow(b), null, b);
  for (const b of bad) assert.equal(checkPrivate({ type: 'follow', id: 'privop0001', ts: 1, src: b, v: 1 }), null, b);
  localStorage.setItem(FOLLOWS_KEY, JSON.stringify([...bad, 42, null, { a: 1 }, 'https://ok.example/trove.jsonl']));
  assert.deepEqual(new LocalFollows(localStorage).follows().map(f => f.source), ['url:https://ok.example/trove.jsonl']);
  localStorage.setItem(FOLLOWS_KEY, '{not json');
  assert.deepEqual(new LocalFollows(localStorage).follows(), []);
});

test('absurd timestamps are rejected', () => {
  for (const ts of [NOW + 2 * 86_400_000, 1e20, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER]) {
    assert.equal(checkRecord({ ...base, ts, type: 'delete', url: 'https://a.example/' }, NOW).ok, false, String(ts));
  }
  assert.ok(checkRecord({ ...base, ts: 0, type: 'delete', url: 'https://a.example/' }, NOW).ok, 'the epoch is old, not absurd');
});

test('deep and giant JSON lines are rejected without throwing', async () => {
  const deep = '['.repeat(8000) + ']'.repeat(8000);
  const deeper = '['.repeat(400_000) + ']'.repeat(400_000);
  const giant = line({ ...base, type: 'link', url: 'https://a.example/', tags: '', title: 'x'.repeat(LIMITS.line) });
  const good = line({ ...base, type: 'delete', url: 'https://a.example/' });
  const r = await parseOps([deep, deeper, giant, '{"a":' + '{"a":'.repeat(5000), good].join('\n'), NOW);
  assert.equal(r.records.length, 1);
  assert.equal(r.rejected, 4);
});

test('a huge Drive file is refused from its listed size before any download; a lying size stops at the cap', async () => {
  const d = newDrive();
  sharedFolder(d, 'hostilefolder1', { 'ops-a-1.jsonl.gz': new Uint8Array(LIMITS.compressedBytes + 1) });
  const drive = new DriveBackend({ config: async () => ({ driveKey: KEY, googleClientId: '' }), fetch: fakeDriveFetch(d), now: () => NOW });
  const srcT = { kind: 'drive', folderId: 'hostilefolder1' } as const;
  const [f] = await drive.listSource(srcT);
  await assert.rejects(drive.readFile(srcT, f), code('toolarge'));
  assert.equal(d.keyReads.length, 0);
  assert.equal(drive.budget.state().keyLeft, RATE.keyPerWindow, 'no budget spent');
  await assert.rejects(drive.readFile(srcT, { ...f, size: 10 }), code('toolarge'));
});

test('a plain-URL source over the byte cap is refused while streaming', async () => {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) { pulled++; c.enqueue(new Uint8Array(1024 * 1024)); },
  });
  const plain = new PlainUrlBackend(async () => new Response(body));
  await assert.rejects(plain.listSource({ kind: 'url', url: 'https://big.example/trove.jsonl' }), code('toolarge'));
  assert.ok(pulled <= LIMITS.fileBytes / (1024 * 1024) + 2, `stopped pulling (${pulled} MB)`);
});

test('a gzip bomb, a record flood, and a slow file all fail as toolarge', async () => {
  await assert.rejects(decodeOps(await gzip(enc(' '.repeat(LIMITS.fileBytes + 1)))), code('toolarge'));
  const flood = await gzip(enc(Array.from({ length: 2001 }, () => '{}').join('\n')));
  await withLimits({ records: 2000 }, () => assert.rejects(decodeOps(flood), code('toolarge')));
  const many = Array.from({ length: 5000 }, (_, i) => line({ ...base, id: `slowfile${i}`, type: 'delete', url: `https://a.example/${i}` }));
  const slow = await gzip(enc(many.join('\n')));
  await withLimits({ parseMs: 0 }, () => assert.rejects(decodeOps(slow), code('toolarge')));
});

test('long parses yield to the page between slices', async () => {
  const many = Array.from({ length: 20_000 }, (_, i) => line({ ...base, id: `yieldfile${i}`, type: 'delete', url: `https://a.example/${i}` })).join('\n');
  let ticked = false;
  setTimeout(() => { ticked = true; }, 0);
  await withLimits({ sliceMs: 0 }, async () => {
    const parsing = parseOps(many, NOW);
    await new Promise(r => setTimeout(r, 0));
    assert.ok(ticked, 'a timer ran while parsing');
    assert.equal((await parsing).records.length, 20_000);
  });
});

test('a dup-ID flood folds to one record, and a hostile source cannot shadow another author by reusing op IDs', async () => {
  const flood: Rec[] = Array.from({ length: 50_000 }, (_, i) => ({ ...link('x', 'spam', NOW - i), id: 'sameid0001' }));
  const alice = [link('a', 'games', NOW - 10)];
  const mallory = [{ ...link('m', 'spam', NOW), id: alice[0].id }, ...flood];
  const f = fold([src('alice', alice), src('mallory', mallory)]);
  assert.equal(f.entries.get(U('x'))?.size, 1);
  assert.equal(liveEntries(f, U('a')).length, 1, "alice's link survives mallory reusing its op ID");
});

test('a source past the file, byte, or record limits fails its listing or its files, and other sources still sync', async () => {
  const clock = new TestClock(NOW);
  const b = new FakeBackend({ now: clock.now, sleep: clock.sleep });
  const engine = new SyncEngine({ backend: b, cache: new Cache(memoryStore()), clock, policy: { ...POLICY, emitDelayMs: 0 } });
  const folded = foldOf(engine);
  await b.addFile('good', 'ops-a-1.jsonl.gz', await encodeOps([link('good', 'x', NOW - 1)]));
  for (let i = 0; i < 3; i++) await b.addFile('wide', `ops-a-${i}.jsonl.gz`, await encodeOps([link(`w${i}`, 'x', NOW - 1)]));
  for (let i = 0; i < 2; i++) {
    await b.addFile('heavy', `ops-a-${i}.jsonl.gz`, await encodeOps(Array.from({ length: 3 }, (_, j) => link(`h${i}-${j}`, 'x', NOW - 1))));
  }
  await withLimits({ files: 2, records: 4 }, async () => {
    await engine.start();
    for (const folderId of ['good', 'wide', 'heavy']) await engine.follow({ kind: 'drive', folderId });
    await clock.advance(1000);
  });
  const st = new Map(engine.status().sources.map(s => [s.id, s]));
  assert.equal(st.get('drive:wide')!.lastError?.code, 'toolarge');
  assert.equal(st.get('drive:heavy')!.unreadable, 1, 'the second file would pass the record cap');
  const urls = [...folded().entries.keys()];
  assert.ok(urls.includes(U('good')));
  assert.ok(!urls.some(u => u.includes('/w')));
  engine.stop();
});

test('archive chunks: absurd header times are clamped, hostile records dropped, an oversized index refused', async () => {
  const kept: ArchivedSource = {
    id: 'drive:archfolder01', target: { kind: 'drive', folderId: 'archfolder01' }, listing: [], listedAt: 1, changedAt: 1, covered: [],
    records: [link('ok', 'x', NOW - 1)], past: [], vanished: false,
  };
  const [chunk] = packChunks([kept]);
  const evil = chunk.replace('"listedAt":1', '"listedAt":1e300') + line({ ...base, type: 'link', url: 'javascript:alert(1)', tags: '' }) + '\n';
  const files = new Map<string, Uint8Array>();
  const owner = {
    listPrivate: async () => [...files.keys()].map(id => ({ id, name: id === 'ix' ? 'archive.jsonl.gz' : 'archive-d-1-0.jsonl.gz', kind: 'other' as const, size: 1, modified: NOW })),
    readPrivate: async (id: string) => files.get(id)!,
  };
  files.set('c1', await gzip(enc(evil)));
  const ix = (n: number) => line({ type: 'archive', v: 1, at: NOW, device: 'd', sources: 1, records: 1,
    chunks: Array.from({ length: n }, () => ({ id: 'c1', name: 'archive-d-1-0.jsonl.gz', sha256: '', hash: 'h', size: 1 })) });
  files.set('ix', await gzip(enc(ix(1))));
  const archive = new Archive(owner as never, 'd', () => NOW);
  const seeded: ArchivedSource[] = [];
  const engine = { dump: () => [], seed: async (d: readonly ArchivedSource[]) => { seeded.push(...d); return d.map(x => x.id); } };
  await archive.restore(engine as never, [{ source: kept.id, target: kept.target }]);
  assert.equal(seeded[0].listedAt, NOW, 'clamped to now');
  assert.deepEqual(seeded[0].records.map(r => r.type === 'link' && r.url), [U('ok')]);
  files.set('ix', await gzip(enc(ix(1000))));
  await assert.rejects(archive.restore(engine as never, []), code('toolarge'));
});

const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(1)>"\'&';

test('cards escape hostile titles, notes, tags, and source names', () => {
  const tag = '<b>"onmouseover=alert(1)';
  const f = fold([src('drive:<img>', [link('a', tag, NOW, { title: HOSTILE, desc: HOSTILE })], 'drive:<img>')]);
  const links = netLinks(f, [], { names: new Map([['drive:<img>', HOSTILE]]) });
  const html = renderNetCards(links, { votes: url => myVotes(f, url, ['']), signedIn: true });
  const markup = html.replace(/="[^"]*"/g, '=""');
  assert.doesNotMatch(markup, /<script|<img|<b>|<[^>]*\son[a-z]+=/i, 'no hostile tag or handler outside quoted attribute values');
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;b&gt;&quot;onmouseover=alert\(1\)/);
});

test('autocomplete puts hostile tags in as text, never markup', () => {
  const handlers = new Map<string, (e?: unknown) => void>();
  const made: { className: string; textContent: string }[] = [];
  const dropdown = {
    ownerDocument: { createElement: () => { const el = { className: '', textContent: '' }; made.push(el); return el; } },
    replaceChildren: () => {},
    classList: { add: () => {}, remove: () => {}, contains: () => true },
    addEventListener: () => {},
    set innerHTML(_: string) { throw new Error('innerHTML used'); },
  };
  const input = { value: '<im', selectionStart: 3, addEventListener: (t: string, fn: () => void) => handlers.set(t, fn), focus: () => {} };
  initAutocomplete(input as never, dropdown as never, () => ['<img src=x onerror=alert(1)>']);
  handlers.get('input')!();
  assert.deepEqual(made.map(m => m.textContent), ['<img src=x onerror=alert(1)>']);
});

test('a ?backend=fake link reads and writes its own storage, never the real follows', () => {
  localStorage.setItem(FOLLOWS_KEY, JSON.stringify(['https://real.example/trove.jsonl']));
  const demo = storage('?backend=fake')!;
  assert.equal(demo.getItem(FOLLOWS_KEY), null);
  new LocalFollows(demo).moveInto({ follows: () => [], names: () => new Map(), follow() {}, rename() {} } as never);
  assert.deepEqual(new LocalFollows(storage('')).follows().map(f => f.source), ['url:https://real.example/trove.jsonl']);
});
