import './domstub';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../../src/net/core/records';
import { BackendError } from '../../src/net/backend/types';
import { basic, NC_AUTH_KEY, ncServer, ncShare, NextcloudBackend, PastedAuth, PopupAuth, TOKEN_LIFETIME_MS } from '../../src/net/backend/nextcloud';
import { memKV } from './own-helpers';
import { addUser, fakeNCFetch, fakeWindow, newNC, putFile, routeFetch, share, type FakeNC } from './backend-fakedav';

const BASE = 'https://nc.test';
const errCode = (code: string) => (e: unknown) => e instanceof BackendError && e.code === code;
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');

function seed(d: FakeNC, n: number, uid = 'pat') {
  addUser(d, uid, 'pw');
  putFile(d, uid, 'trove/published/notes.txt', bytes('not ours'));
  for (let i = 0; i < n; i++) putFile(d, uid, `trove/published/ops-dev${i}-2026.jsonl.gz`, bytes(`file ${i}`), `SHA256:${hex(`file ${i}`)}`);
  const s = share(d, uid, 'trove/published');
  return { kind: 'nc', base: BASE, token: s.token } as const;
}

test('ncServer normalizes a typed address and refuses non-http ones', () => {
  assert.equal(ncServer('cloud.example.com'), 'https://cloud.example.com');
  assert.equal(ncServer(' https://cloud.example.com/ '), 'https://cloud.example.com');
  assert.equal(ncServer('http://cloud.example.com:8080/nextcloud/index.php/apps/files/?dir=/x#y'), 'http://cloud.example.com:8080/nextcloud');
  assert.equal(ncServer('https://cloud.example.com/nextcloud/'), 'https://cloud.example.com/nextcloud');
  assert.equal(ncServer('https://cloud.example.com/s/abcdefgh'), 'https://cloud.example.com');
  assert.equal(ncServer('https://cloud.example.com/remote.php/dav/files/me/'), 'https://cloud.example.com');
  assert.equal(ncServer('https://cloud.example.com/login'), 'https://cloud.example.com');
  for (const bad of ['', 'ftp://x.example', 'javascript:alert(1)', 'https://user:pw@x.example', 'not a url at all']) assert.equal(ncServer(bad), null, bad);
});

test('listSource reads the public share over public.php/dav with no auth header, ops and snapshot files only, the owner\'s sha256, unique ids', async () => {
  const d = newNC();
  const src = seed(d, 3);
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  const files = await nc.listSource(src);
  assert.deepEqual(files.map(f => f.name), [0, 1, 2].map(i => `ops-dev${i}-2026.jsonl.gz`));
  assert.ok(files.every((f, i) => f.kind === 'ops' && f.size === 6 && f.modified > 0 && f.sha256 === hex(`file ${i}`)), 'Nextcloud 35 lists oc:checksums publicly');
  const node = d.nodes.get('pat:trove/published/ops-dev0-2026.jsonl.gz')!;
  assert.equal(files[0].id, `nc:${BASE}:${node.fileid}:${node.etag}`);
  assert.ok(d.requests.every(r => r.url.pathname.startsWith(`/public.php/dav/files/${src.token}/`) && !r.auth));
  assert.equal(d.requests.length, 2, 'one probe, one listing');
  assert.equal(text(await nc.readFile(src, files[1])), 'file 1');
  assert.equal(d.requests.length, 3, 'the endpoint is remembered');
  await nc.listSource(src);
  assert.equal(d.requests.length, 4);
});

test('an old server without public.php/dav is read over public.php/webdav with the token as Basic user', async () => {
  const d = newNC();
  d.oldServer = true;
  const src = seed(d, 2);
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  const files = await nc.listSource(src);
  assert.equal(files.length, 2);
  assert.equal(text(await nc.readFile(src, files[0])), 'file 0');
  const legacy = d.requests.filter(r => r.url.pathname.startsWith('/public.php/webdav/'));
  assert.equal(legacy.length, 3);
  assert.ok(legacy.every(r => r.auth === basic(src.token, '')));
  assert.equal(d.requests[0].url.pathname, `/public.php/dav/files/${src.token}/`, 'the new endpoint is tried first');
});

test('an unknown share is notfound (a modern server\'s 503-wrapped NotFound, or neither endpoint knowing it); a deleted share is notfound on the next listing; offline is network', async () => {
  const d = newNC();
  const src = seed(d, 1);
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  await assert.rejects(nc.listSource({ ...src, token: 'nosuchtoken0001' }), (e: BackendError) => e.code === 'notfound' && e.extra.status === 503);
  assert.equal(d.requests.length, 1, 'the 503 names the token unknown, so the old endpoint is not asked');
  d.oldServer = true;
  await assert.rejects(nc.listSource({ ...src, token: 'nosuchtoken0002' }), errCode('notfound'));
  assert.equal(d.requests.length, 3, 'an old server: both endpoints asked');
  d.oldServer = false;
  assert.equal((await nc.listSource(src)).length, 1);
  d.shares = [];
  await assert.rejects(nc.listSource(src), errCode('notfound'));
  d.offline = true;
  await assert.rejects(nc.listSource(src), errCode('network'));
  await assert.rejects(new NextcloudBackend({ fetch: fakeNCFetch(d) }).listSource(src), errCode('network'), 'offline never looks like a missing share');
});

test('an empty share lists as []; a non-nc source is refused', async () => {
  const d = newNC();
  addUser(d, 'pat', 'pw');
  putFile(d, 'pat', 'trove/published/readme.md', bytes('hi'));
  const s = share(d, 'pat', 'trove/published');
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  assert.deepEqual(await nc.listSource({ kind: 'nc', base: BASE, token: s.token }), []);
  await assert.rejects(nc.listSource({ kind: 'drive', folderId: 'x' }), errCode('http'));
});

test('readFile refuses bytes that differ from the listed size or a listed sha256 as checksum, and a too-large file before fetching', async () => {
  const d = newNC();
  const src = seed(d, 2);
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  const [f, g] = await nc.listSource(src);
  d.nodes.get('pat:trove/published/ops-dev0-2026.jsonl.gz')!.bytes = bytes('tampered!');
  await assert.rejects(nc.readFile(src, f), errCode('checksum'));
  await assert.rejects(nc.readFile(src, { ...g, sha256: 'ab'.repeat(32) }), errCode('checksum'));
  const sent = d.requests.length;
  await assert.rejects(nc.readFile(src, { ...g, size: LIMITS.compressedBytes + 1 }), errCode('toolarge'));
  assert.equal(d.requests.length, sent);
  await nc.readFile(src, g);
});

test('listings over LIMITS.files or LIMITS.sourceBytes are toolarge', async () => {
  const d = newNC();
  const src = seed(d, 1);
  const nc = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  d.nodes.get('pat:trove/published/ops-dev0-2026.jsonl.gz')!.bytes = new Uint8Array(LIMITS.sourceBytes + 1);
  await assert.rejects(nc.listSource(src), errCode('toolarge'));
  const d2 = newNC();
  const src2 = seed(d2, LIMITS.files + 1);
  await assert.rejects(new NextcloudBackend({ fetch: fakeNCFetch(d2) }).listSource(src2), errCode('toolarge'));
});

test('file ids differ across servers even when fileids and etags collide', async () => {
  const a = newNC('https://a.test');
  const b = newNC('https://b.test');
  const sa = seed(a, 1);
  const sb = seed(b, 1);
  const nc = new NextcloudBackend({ fetch: routeFetch({ 'a.test': fakeNCFetch(a), 'b.test': fakeNCFetch(b) }) });
  const [fa] = await nc.listSource({ ...sa, base: 'https://a.test' });
  const [fb] = await nc.listSource({ ...sb, base: 'https://b.test' });
  assert.equal(fa.id.split(':').slice(3).join(':'), fb.id.split(':').slice(3).join(':'), 'same fileid and etag');
  assert.notEqual(fa.id, fb.id);
});

const popupMessage = (login = 'pat', token = 'apptoken', uid = login) =>
  ({ type: 'webapppassword', loginName: login, token, webdavUrl: `${BASE}/remote.php/dav/files/${encodeURIComponent(uid)}/` });

test('PopupAuth: opens the app at the server with this origin, takes only the server\'s message, keeps the token for 24 h', async () => {
  const kv = memKV();
  const win = fakeWindow('https://goodlinks.pw');
  const clock = { t: Date.UTC(2026, 11, 1) };
  const auth = new PopupAuth(BASE, kv, { win, now: () => clock.t, pollMs: 5 });
  assert.equal(auth.cached(), null);
  assert.equal(auth.user, null);
  await assert.rejects(auth.header(false), errCode('auth'));
  assert.equal(win.opened.length, 0);
  const pending = auth.header(true);
  assert.equal(win.opened[0].url, `${BASE}/index.php/apps/webapppassword/?target-origin=${encodeURIComponent('https://goodlinks.pw')}`);
  assert.equal(win.opened[0].name, 'trove-nc');
  win.post('https://evil.test', popupMessage('mallory', 'stolen'));
  win.post('https://goodlinks.pw', popupMessage('self', 'x'));
  assert.equal(auth.cached(), null, 'other origins are ignored');
  win.post(BASE, popupMessage('pat', 'apptoken', 'p@t'));
  assert.equal(await pending, basic('pat', 'apptoken'));
  assert.deepEqual(auth.user, { loginName: 'pat', uid: 'p@t' });
  assert.deepEqual(JSON.parse(kv.map.get(NC_AUTH_KEY)!), { base: BASE, mode: 'popup', loginName: 'pat', uid: 'p@t', secret: 'apptoken', expires: clock.t + TOKEN_LIFETIME_MS });
  assert.equal(win.listeners.size, 0);
  clock.t += TOKEN_LIFETIME_MS - 31 * 60_000;
  assert.equal(auth.cached(), basic('pat', 'apptoken'));
  clock.t += 2 * 60_000;
  assert.equal(auth.cached(), null, 'expired half an hour early');
  await assert.rejects(auth.header(false), errCode('auth'));
  const again = auth.renew();
  assert.ok(win.opened[1].url.endsWith('&expected-uid=p%40t'));
  win.post(BASE, popupMessage('pat', 'newtoken', 'p@t'));
  await again;
  assert.equal(auth.cached(), basic('pat', 'newtoken'));
  const restored = new PopupAuth(BASE, kv, { win, now: () => clock.t });
  assert.equal(restored.cached(), basic('pat', 'newtoken'));
  assert.equal(new PopupAuth('https://other.test', kv, { win, now: () => clock.t }).cached(), null, 'stored for another server');
  auth.drop();
  assert.equal(auth.cached(), null);
  assert.equal(kv.map.get(NC_AUTH_KEY), '');
});

test('PopupAuth: an error message, a closed window, or a blocked popup is auth', async () => {
  const win = fakeWindow();
  const auth = new PopupAuth(BASE, memKV(), { win, pollMs: 5 });
  const p1 = auth.header(true);
  win.post(BASE, { type: 'webapppassword-error', message: 'origin not allowed' });
  await assert.rejects(p1, (e: BackendError) => e.code === 'auth' && /origin not allowed/.test(e.message));
  const p2 = auth.header(true);
  win.opened[1].closed = true;
  await assert.rejects(p2, (e: BackendError) => e.code === 'auth' && /closed/.test(e.message));
  assert.equal(win.listeners.size, 0);
  const blocked = { ...win, open: () => null };
  await assert.rejects(new PopupAuth(BASE, memKV(), { win: blocked }).header(true), errCode('auth'));
  assert.equal(auth.cached(), null);
});

test('PastedAuth: learns the uid from current-user-principal; a wrong password is auth; renew holds only after a login', async () => {
  const d = newNC();
  addUser(d, 'Pat Login', 'app-pass-word', 'pat@uid');
  const kv = memKV();
  const auth = new PastedAuth(BASE, kv, { fetch: fakeNCFetch(d) });
  await assert.rejects(auth.header(false), errCode('auth'));
  await assert.rejects(auth.login('Pat Login', 'wrong'), (e: BackendError) => e.code === 'auth' && /wrong login name or app password/.test(e.message));
  await auth.login('Pat Login', 'app-pass-word');
  assert.deepEqual(auth.user, { loginName: 'Pat Login', uid: 'pat@uid' });
  assert.equal(await auth.header(false), basic('Pat Login', 'app-pass-word'));
  assert.equal(d.requests.at(-1)!.url.pathname, '/remote.php/dav/');
  assert.equal(d.requests.at(-1)!.headers.get('depth'), '0');
  assert.deepEqual(JSON.parse(kv.map.get(NC_AUTH_KEY)!), { base: BASE, mode: 'pasted', loginName: 'Pat Login', uid: 'pat@uid', secret: 'app-pass-word' });
  await auth.renew();
  auth.drop();
  await assert.rejects(auth.renew(), errCode('auth'));
  await auth.login('Pat Login', 'app-pass-word');
  const nc = NextcloudBackend.fromStored(kv, { fetch: fakeNCFetch(d) })!;
  assert.ok(nc.owner);
  assert.equal((await nc.owner.connect(false)).email, 'Pat Login@nc.test');
  nc.signOut();
  assert.equal(NextcloudBackend.fromStored(kv), null);
  assert.equal(NextcloudBackend.fromStored(memKV()), null);
  kv.setItem(NC_AUTH_KEY, '{"base":1}');
  assert.equal(NextcloudBackend.fromStored(kv), null);
});

test('fromStored with a popup login rebuilds a PopupAuth whose owner connects silently while the token lasts', async () => {
  const d = newNC();
  const u = addUser(d, 'pat', 'pw');
  u.passwords.add('apptoken');
  const kv = memKV();
  const clock = { t: Date.UTC(2026, 11, 1) };
  kv.setItem(NC_AUTH_KEY, JSON.stringify({ base: BASE, mode: 'popup', loginName: 'pat', uid: 'pat', secret: 'apptoken', expires: clock.t + TOKEN_LIFETIME_MS }));
  const nc = NextcloudBackend.fromStored(kv, { fetch: fakeNCFetch(d), now: () => clock.t, win: fakeWindow() })!;
  const acct = await nc.owner!.connect(false);
  assert.equal(acct.target?.kind, 'nc');
  clock.t += TOKEN_LIFETIME_MS;
  await assert.rejects(nc.owner!.listPublished(), errCode('auth'));
});

function ownerSetup() {
  const d = newNC();
  addUser(d, 'pat', 'pw');
  const nc = new NextcloudBackend({ base: BASE, fetch: fakeNCFetch(d), auth: {
    user: { loginName: 'pat', uid: 'pat' }, async header() { return basic('pat', 'pw'); }, cached: () => basic('pat', 'pw'), drop() {}, async renew() {},
  } });
  return { d, nc, owner: nc.owner! };
}

test('share: an existing plain read-by-link share is reused, else one is made through the app\'s API', async () => {
  const { d, owner } = ownerSetup();
  const acct = await owner.connect(true);
  assert.equal(d.shares.length, 1);
  assert.deepEqual(acct.target, { kind: 'nc', base: BASE, token: d.shares[0].token });
  assert.deepEqual(d.shares[0], { ...d.shares[0], uid: 'pat', path: '/trove/published', share_type: 3 });
  const post = d.requests.find(r => r.method === 'POST')!;
  assert.equal(post.url.pathname, '/index.php/apps/webapppassword/api/v1/shares');
  assert.equal(post.headers.get('ocs-apirequest'), 'true');
  assert.equal(post.headers.get('authorization'), basic('pat', 'pw'));
  const posts = d.requests.filter(r => r.method === 'POST').length;
  assert.deepEqual((await owner.connect(false)).target, acct.target);
  assert.equal(d.requests.filter(r => r.method === 'POST').length, posts, 'reused');
  assert.equal(d.requests.at(-1)!.url.searchParams.get('path'), '/trove/published');
  const files = await new NextcloudBackend({ fetch: fakeNCFetch(d) }).listSource(acct.target!);
  assert.deepEqual(files, []);
  await owner.appendOps('dev1', bytes('x'));
  assert.equal((await new NextcloudBackend({ fetch: fakeNCFetch(d) }).listSource(acct.target!)).length, 1, 'followers read what the owner wrote');
});

test('share: a protected or expiring share is not reused; refused links are sharing_refused; a missing app is setup; auth and network map too', async () => {
  const { d, owner } = ownerSetup();
  share(d, 'pat', 'trove/published', { password: 'hashed' });
  share(d, 'pat', 'trove/published', { expiration: '2027-01-01 00:00:00' });
  share(d, 'pat', 'trove/published', { share_type: 0, token: '' });
  await owner.connect(true);
  assert.equal(d.shares.length, 4);
  d.linksDisabled = true;
  await assert.rejects(owner.newPublished(), (e: BackendError) => e.code === 'sharing_refused' && /disabled by the administrator/.test(e.message));
  d.linksDisabled = false;
  d.appMissing = true;
  await assert.rejects(owner.newPublished(), (e: BackendError) => e.code === 'setup' && /webapppassword/.test(e.message));
  d.appMissing = false;
  await assert.rejects(ncShare(BASE, basic('pat', 'nope'), 'trove/published', fakeNCFetch(d)), errCode('auth'));
  await assert.rejects(ncShare(BASE, basic('pat', 'pw'), 'trove/nowhere', fakeNCFetch(d)), errCode('sharing_refused'));
  d.offline = true;
  await assert.rejects(ncShare(BASE, basic('pat', 'pw'), 'trove/published', fakeNCFetch(d)), (e: BackendError) => e.code === 'network' && /allowed origins/.test(e.message));
});
