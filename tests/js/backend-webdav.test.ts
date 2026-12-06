import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../../src/net/core/records';
import { BackendError } from '../../src/net/backend/types';
import { DavClient, DavOwner, parseMultistatus, XML_CAP, type DavAuth } from '../../src/net/backend/webdav';
import { basic } from '../../src/net/backend/nextcloud';
import { addUser, fakeNCFetch, mkdir, newNC, putFile } from './backend-fakedav';

const errCode = (code: string) => (e: unknown) => e instanceof BackendError && e.code === code;
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

const SAMPLE = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:response><d:href>/remote.php/dav/files/trovetest/trove/published/</d:href><d:propstat><d:prop><d:getetag>&quot;6b13472cf01f4&quot;</d:getetag><d:getlastmodified>Fri, 04 Dec 2026 23:05:16 GMT</d:getlastmodified><oc:fileid>154</oc:fileid><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getcontentlength/><oc:checksums/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response><d:response><d:href>/remote.php/dav/files/trovetest/trove/published/ops-a%20b.jsonl.gz</d:href><d:propstat><d:prop><d:getetag>&quot;ea279c54&quot;</d:getetag><d:getlastmodified>Fri, 04 Dec 2026 23:05:17 GMT</d:getlastmodified><oc:fileid>155</oc:fileid><d:resourcetype/><d:getcontentlength>43</d:getcontentlength><oc:checksums><oc:checksum>MD5:0123 SHA1:4567 SHA256:${'AB'.repeat(32)}</oc:checksum></oc:checksums></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;

test('parseMultistatus: Nextcloud\'s listing gives decoded hrefs, collection flag, size, etag, date, fileid, and the SHA256 token', () => {
  const [dir, file] = parseMultistatus(SAMPLE);
  assert.deepEqual(dir, { href: '/remote.php/dav/files/trovetest/trove/published/', collection: true, size: 0, etag: '6b13472cf01f4', modified: Date.parse('Fri, 04 Dec 2026 23:05:16 GMT'), fileId: '154' });
  assert.deepEqual(file, { href: '/remote.php/dav/files/trovetest/trove/published/ops-a b.jsonl.gz', collection: false, size: 43, etag: 'ea279c54', modified: Date.parse('Fri, 04 Dec 2026 23:05:17 GMT'), fileId: '155', sha256: 'ab'.repeat(32) });
});

test('parseMultistatus: any prefix or the default namespace, self-closing tags, CDATA, comments, entities, W/ etags', () => {
  const variants = [
    `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/a/x&amp;y.gz</D:href><D:propstat><D:prop><D:getcontentlength>7</D:getcontentlength><D:getetag>W/"e1"</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
    `<multistatus xmlns="DAV:"><!-- c --><response><href><![CDATA[/a/x&y.gz]]></href><propstat><prop><getcontentlength>7</getcontentlength><getetag>&#34;e1&#x22;</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
    `<ns0:multistatus xmlns:ns0="DAV:"><ns0:response><ns0:href>/a/x%26y.gz</ns0:href><ns0:propstat><ns0:prop><ns0:getcontentlength>7</ns0:getcontentlength><ns0:getetag>"e1"</ns0:getetag></ns0:prop><ns0:status>HTTP/1.1 200 OK</ns0:status></ns0:propstat></ns0:response></ns0:multistatus>`,
    `<d:multistatus><d:response><d:href>/a/x&amp;y.gz</d:href><d:propstat><d:prop><d:getcontentlength>7</d:getcontentlength><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
  ];
  for (const xml of variants) {
    assert.deepEqual(parseMultistatus(xml), [{ href: '/a/x&y.gz', collection: false, size: 7, etag: 'e1', modified: 0 }], xml.slice(0, 40));
  }
});

test('parseMultistatus: props under a non-2xx propstat, unknown elements, and missing props are ignored or default', () => {
  const xml = `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>/a/</d:href><d:propstat><d:prop><d:getcontentlength>99</d:getcontentlength><oc:checksums><oc:checksum>SHA256:${'0'.repeat(64)}</oc:checksum></oc:checksums></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><oc:checksums><oc:checksum>MD5:abc</oc:checksum></oc:checksums><x:thing xmlns:x="urn:x">1</x:thing></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/b</d:href></d:response></d:multistatus>`;
  assert.deepEqual(parseMultistatus(xml), [
    { href: '/a/', collection: true, size: 0, etag: '', modified: 0 },
    { href: '/b', collection: false, size: 0, etag: '', modified: 0 },
  ]);
});

test('parseMultistatus: hostile input -- DOCTYPE entities never expand, deep nesting and garbage are http, huge bodies and too many responses are toolarge', () => {
  const lol = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]><d:multistatus xmlns:d="DAV:"><d:response><d:href>/&lol3;</d:href></d:response></d:multistatus>`;
  assert.equal(parseMultistatus(lol)[0].href, '/&lol3;');
  const ext = `<!DOCTYPE x SYSTEM "http://evil/x.dtd"><d:multistatus xmlns:d="DAV:"><d:response><d:href>/&ext;</d:href></d:response></d:multistatus>`;
  assert.equal(parseMultistatus(ext)[0].href, '/&ext;');
  const deep = `<d:multistatus xmlns:d="DAV:">${'<d:x>'.repeat(100)}${'</d:x>'.repeat(100)}</d:multistatus>`;
  assert.throws(() => parseMultistatus(deep), errCode('http'));
  for (const garbage of ['', 'not xml at all', '<html><body>404</body></html>', '<d:error xmlns:d="DAV:"/>', '<<<>>>', '<d:multistatus xmlns:d="DAV:"']) {
    assert.throws(() => parseMultistatus(garbage), errCode('http'), JSON.stringify(garbage));
  }
  assert.throws(() => parseMultistatus('x'.repeat(XML_CAP + 1)), errCode('toolarge'));
  const many = `<d:multistatus xmlns:d="DAV:">${'<d:response><d:href>/f</d:href></d:response>'.repeat(LIMITS.files + 2)}</d:multistatus>`;
  assert.throws(() => parseMultistatus(many), errCode('toolarge'));
  const enough = `<d:multistatus xmlns:d="DAV:">${'<d:response><d:href>/f</d:href></d:response>'.repeat(LIMITS.files + 1)}</d:multistatus>`;
  assert.equal(parseMultistatus(enough).length, LIMITS.files + 1);
});

test('parseMultistatus: bad percent sequences stay raw, odd bytes and control characters pass through as text', () => {
  const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/a/%ZZ%E9.gz</d:href></d:response><d:response><d:href>/a/%C3%A9\u0001�.gz</d:href></d:response><d:response><d:href>&#1114112;&#xFFFFFFF;&bogus;</d:href></d:response></d:multistatus>`;
  assert.deepEqual(parseMultistatus(xml).map(e => e.href), ['/a/%ZZ%E9.gz', '/a/é\u0001�.gz', '&#1114112;&#xFFFFFFF;&bogus;']);
});

function auth(login = 'pat', password = 'pw'): DavAuth & { drops: number; renews: number; lapsed: boolean } {
  return {
    drops: 0, renews: 0, lapsed: false,
    user: { loginName: login, uid: login },
    async header() { return basic(login, password); },
    cached() { return this.lapsed ? null : basic(login, password); },
    drop() { this.drops++; },
    async renew() { this.renews++; },
  };
}

function setup(opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  const d = newNC();
  addUser(d, 'pat', 'pw');
  const a = auth();
  const clock = { t: Date.UTC(2026, 11, 1) };
  const client = new DavClient({ root: 'https://nc.test/remote.php/dav/files/pat/', auth: () => a.header(false), fetch: fakeNCFetch(d) });
  const shared: string[] = [];
  const owner = new DavOwner({ client, auth: a, now: opts.now ?? (() => clock.t), sleep: opts.sleep, share: async folder => { shared.push(folder); return { kind: 'nc', base: 'https://nc.test', token: `tok-${folder}` }; } });
  return { d, a, client, owner, clock, shared };
}

const paths = (d: ReturnType<typeof newNC>) => [...d.nodes.keys()].map(k => k.slice(4)).sort();

test('connect makes trove/published, shares it, and names the account by login and host; a pinned folder is used when it exists', async () => {
  const { d, owner, shared } = setup();
  const acct = await owner.connect(true);
  assert.deepEqual(acct, { email: 'pat@nc.test', folderId: 'trove/published', target: { kind: 'nc', base: 'https://nc.test', token: 'tok-trove/published' } });
  assert.deepEqual(paths(d), ['', 'trove', 'trove/published']);
  assert.deepEqual(await owner.connect(false), acct);
  assert.deepEqual(shared, ['trove/published', 'trove/published']);
  assert.equal((await owner.connect(false, 'trove/elsewhere')).folderId, 'trove/published', 'a missing pin falls back');
  mkdir(d, 'pat', 'trove/other');
  assert.equal((await owner.connect(false, 'trove/other')).folderId, 'trove/other');
  putFile(d, 'pat', 'trove/afile', bytes('x'));
  assert.equal((await owner.connect(false, 'trove/afile')).folderId, 'trove/published', 'a file is not a folder');
});

test('appendOps and writeSnapshot PUT immutable files with If-None-Match and OC-Checksum; the listing reports the checksum back', async () => {
  const { d, owner, clock } = setup();
  await owner.connect(true);
  const ops = await owner.appendOps('dev1', bytes('ops'));
  await assert.rejects(owner.appendOps('dev1', bytes('again')), errCode('changed'), 'same millisecond, same name');
  clock.t += 1;
  const snap = await owner.writeSnapshot(bytes('snap'));
  assert.equal(ops.id, 'trove/published/ops-dev1-20261201T000000000Z.jsonl.gz');
  assert.equal(snap.id, 'trove/published/snapshot-20261201T000000001Z.jsonl.gz');
  assert.deepEqual([ops.kind, ops.size, snap.kind, snap.size], ['ops', 3, 'snapshot', 4]);
  const puts = d.requests.filter(r => r.method === 'PUT');
  assert.equal(puts.length, 3, 'two files and the refused duplicate');
  assert.equal(puts[0].headers.get('if-none-match'), '*');
  assert.equal(puts[0].headers.get('oc-checksum'), `SHA256:${ops.sha256}`);
  assert.equal(puts[0].headers.get('authorization'), basic('pat', 'pw'));
  putFile(d, 'pat', 'trove/published/notes.txt', bytes('not ours'));
  const listed = await owner.listPublished();
  assert.deepEqual(listed.map(f => [f.id, f.kind, f.sha256, f.size]), [[ops.id, 'ops', ops.sha256, 3], [snap.id, 'snapshot', snap.sha256, 4]]);
  assert.ok(listed.every(f => f.modified > 0));
  assert.equal(text(await owner.readPublished(ops.id)), 'ops');
  await owner.trash(ops.id);
  assert.deepEqual((await owner.listPublished()).map(f => f.id), [snap.id]);
  await assert.rejects(owner.readPublished(ops.id), errCode('notfound'));
  await assert.rejects(owner.trash(ops.id), errCode('notfound'));
  await assert.rejects(owner.appendOps('bad/device', bytes('')), errCode('http'));
});

test('newPublished makes trove/published-<stamp>, shares it, and writes go there; trashing a folder removes its files', async () => {
  const { d, owner, clock } = setup();
  await owner.connect(true);
  clock.t = Date.UTC(2026, 11, 2, 10);
  const second = await owner.newPublished();
  assert.equal(second.folderId, 'trove/published-20261202T100000000Z');
  assert.deepEqual(second.target, { kind: 'nc', base: 'https://nc.test', token: 'tok-trove/published-20261202T100000000Z' });
  const ops = await owner.appendOps('dev1', bytes('x'));
  assert.ok(ops.id.startsWith(`${second.folderId}/`));
  assert.equal((await owner.connect(false)).folderId, 'trove/published');
  assert.deepEqual((await owner.listPublished()), []);
  await owner.trash(second.folderId);
  assert.ok(!paths(d).some(p => p.startsWith('trove/published-')));
});

test('private files: create under trove/private, rewrite by ETag, refuse a changed or same-named file with what is there', async () => {
  const { d, owner } = setup();
  const v1 = await owner.writePrivate('private.json', bytes('{"v":1}'));
  assert.equal(v1.id, 'trove/private/private.json');
  assert.deepEqual(paths(d), ['', 'trove', 'trove/private', 'trove/private/private.json']);
  await assert.rejects(owner.writePrivate('private.json', bytes('{"v":9}')),
    (e: BackendError) => e.code === 'changed' && e.extra.current?.id === v1.id && e.extra.current.sha256 === v1.sha256);
  const etag1 = d.nodes.get('pat:trove/private/private.json')!.etag;
  const v2 = await owner.writePrivate('private.json', bytes('{"v":2}'), { id: v1.id, sha256: v1.sha256! });
  assert.equal(v2.id, v1.id);
  assert.equal(d.requests.at(-1)!.headers.get('if-match'), `"${etag1}"`);
  await assert.rejects(owner.writePrivate('private.json', bytes('{"v":3}'), { id: v1.id, sha256: v1.sha256! }),
    (e: BackendError) => e.code === 'changed' && e.extra.current?.sha256 === v2.sha256);
  assert.equal(text(await owner.readPrivate(v1.id)), '{"v":2}');
  assert.deepEqual((await owner.listPrivate()).map(f => [f.name, f.sha256]), [['private.json', v2.sha256]]);
  d.nodes.delete('pat:trove/private/private.json');
  const v3 = await owner.writePrivate('private.json', bytes('{"v":3}'), { id: v1.id, sha256: v2.sha256! });
  assert.equal(v3.id, v1.id, 'a gone file is made again');
  assert.equal(text(await owner.readPrivate(v3.id)), '{"v":3}');
});

test('a PUT that loses the If-Match race is changed with the server\'s current bytes; a file without a stored checksum is hashed', async () => {
  const { d, owner } = setup();
  const v1 = await owner.writePrivate('p.json', bytes('a'));
  delete d.nodes.get('pat:trove/private/p.json')!.checksum;
  d.script.push(m => (m === 'PUT' ? new Response('<d:error xmlns:d="DAV:"/>', { status: 412 }) : null));
  await assert.rejects(owner.writePrivate('p.json', bytes('b'), { id: v1.id, sha256: v1.sha256! }),
    (e: BackendError) => e.code === 'changed' && e.extra.current?.sha256 === v1.sha256);
  const listed = await owner.listPrivate();
  assert.equal(listed[0].sha256, undefined, 'no checksum stored');
});

test('a 423 (overlapping writes to one file) is retried with growing waits; past the retries it is http', async () => {
  const waits: number[] = [];
  const { d, owner: o } = setup({ sleep: async ms => { waits.push(ms); } });
  const v1 = await o.writePrivate('p.json', bytes('a'));
  d.locked = 2;
  const v2 = await o.writePrivate('p.json', bytes('b'), { id: v1.id, sha256: v1.sha256! });
  assert.equal(text(await o.readPrivate(v2.id)), 'b');
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 100 && waits[0] < 200 && waits[1] >= 200 && waits[1] < 400, String(waits));
  d.locked = 99;
  await assert.rejects(o.appendOps('dev1', bytes('x')), (e: BackendError) => e.code === 'http' && e.extra.status === 423);
  assert.equal(waits.length, 2 + 5);
});

test('two devices rewriting one private file in the same second: one wins, the other is changed (Nextcloud ETags are mtime second + inode + size)', async () => {
  const { d, owner, client, a } = setup();
  const other = new DavOwner({ client, auth: a, now: () => Date.UTC(2026, 11, 1), share: async () => ({ kind: 'nc', base: 'https://nc.test', token: 't' }) });
  const v1 = await owner.writePrivate('p.json', bytes('a'));
  d.second = Date.UTC(2026, 11, 2) / 1000;
  putFile(d, 'pat', v1.id, bytes('a'), `SHA256:${v1.sha256}`);
  const held = { id: v1.id, sha256: v1.sha256! };
  const r = await Promise.allSettled([owner.writePrivate('p.json', bytes('b'), held), other.writePrivate('p.json', bytes('c'), held)]);
  assert.deepEqual(r.map(x => x.status).sort(), ['fulfilled', 'rejected'], 'without a fresh mtime both If-Match PUTs pass and one write is lost');
  const lost = r.find(x => x.status === 'rejected') as PromiseRejectedResult;
  assert.equal((lost.reason as BackendError).code, 'changed');
  assert.equal((lost.reason as BackendError).extra.current?.sha256, (await (r.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<{ sha256?: string }>).value).sha256);
  assert.ok(d.requests.filter(q => q.method === 'PUT' && q.headers.get('if-match')).every(q => Number(q.headers.get('x-oc-mtime')) === d.second! + 1));
});

test('keepalive PUTs with the cached header and no digest first; null without a header or before the space is known', async () => {
  const { d, owner, a } = setup();
  assert.equal(owner.keepalive('published', 'ops-d-1.jsonl.gz', bytes('x')), null, 'no folder yet');
  await owner.connect(true);
  assert.equal(owner.keepalive('private', 'ops-d-1.jsonl.gz', bytes('x')), null, 'private space untouched');
  const sent = owner.keepalive('published', 'ops-d-1.jsonl.gz', bytes('xyz'))!;
  const req = d.requests.at(-1)!;
  assert.equal(req.method, 'PUT');
  assert.equal(req.keepalive, true);
  assert.equal(req.headers.get('oc-checksum'), null);
  assert.equal(req.headers.get('authorization'), basic('pat', 'pw'));
  const meta = await sent;
  assert.deepEqual([meta.id, meta.size, meta.kind], ['trove/published/ops-d-1.jsonl.gz', 3, 'ops']);
  assert.ok(meta.sha256);
  await owner.listPrivate();
  assert.ok(owner.keepalive('private', 'ops-d-2.jsonl.gz', bytes('x')));
  await assert.rejects(owner.keepalive('published', 'ops-d-1.jsonl.gz', bytes('x'))!, errCode('changed'));
  a.lapsed = true;
  assert.equal(owner.keepalive('published', 'ops-d-3.jsonl.gz', bytes('x')), null);
});

test('a 401 drops the header and retries once; a second 401 is auth; reconnect renews', async () => {
  const { d, owner, a } = setup();
  d.expire.add(basic('pat', 'pw'));
  await owner.connect(true);
  assert.equal(a.drops, 1);
  d.users.get('pat')!.passwords.clear();
  await assert.rejects(owner.listPublished(), errCode('auth'));
  assert.equal(a.drops, 2);
  await owner.reconnect();
  assert.equal(a.renews, 1);
});

test('error mapping: offline is network with a CORS hint, 507 is quota, 404 notfound, 403 auth, 5xx http', async () => {
  const { d, owner, client } = setup();
  await owner.connect(true);
  d.quota = true;
  await assert.rejects(owner.appendOps('dev1', bytes('x')), errCode('quota'));
  d.quota = false;
  d.offline = true;
  await assert.rejects(owner.listPublished(), (e: BackendError) => e.code === 'network' && /allowed origins/.test(e.message));
  d.offline = false;
  await assert.rejects(client.get('nowhere', 100), errCode('notfound'));
  d.script.push(() => new Response('', { status: 403 }));
  await assert.rejects(client.get('x', 100), errCode('auth'));
  d.script.push(() => new Response('', { status: 503 }));
  await assert.rejects(client.get('x', 100), (e: BackendError) => e.code === 'http' && e.extra.status === 503);
  d.script.push(() => new Response('', { status: 413 }));
  await assert.rejects(client.put('x', bytes('x')), errCode('toolarge'));
  await assert.rejects(client.delete('x'), errCode('notfound'));
  await client.mkcol('trove');
  assert.equal(d.requests.at(-1)!.method, 'MKCOL');
  assert.ok(d.requests.every(r => r.url.origin === 'https://nc.test'));
});

test('relative() strips the root path, decoding both, and leaves foreign hrefs whole', () => {
  const c = new DavClient({ root: 'https://nc.test/remote.php/dav/files/p%40t/', auth: async () => '' });
  assert.equal(c.relative('/remote.php/dav/files/p@t/trove/published/'), 'trove/published');
  assert.equal(c.relative('/remote.php/dav/files/p@t/a b.gz'), 'a b.gz');
  assert.equal(c.relative('/elsewhere/x'), '/elsewhere/x');
  assert.equal(c.url('trove/a b/ops#1.gz'), 'https://nc.test/remote.php/dav/files/p%40t/trove/a%20b/ops%231.gz');
});
