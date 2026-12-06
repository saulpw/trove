import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackend, loginLine, loginNextcloud, RoutedBackend, useGoogle } from '../../src/net/backend/index';
import { NC_AUTH_KEY } from '../../src/net/backend/nextcloud';
import { BackendError } from '../../src/net/backend/types';
import { PROVIDER_KEY, rememberedProvider, rememberProvider } from '../../src/net/session';
import { memKV } from './own-helpers';
import { addUser, fakeNCFetch, fakeWindow, newNC } from './backend-fakedav';

const BASE = 'https://nc.test';

async function routed(kv: ReturnType<typeof memKV>): Promise<RoutedBackend> {
  const b = await createBackend('', {}, kv);
  assert.ok(b instanceof RoutedBackend);
  return b;
}

test('createBackend: Drive owns by default; a remembered Nextcloud login owns instead, and nc sources still read through the public reader', async () => {
  const kv = memKV();
  const drive = await routed(kv);
  assert.equal(drive.ncOwner, null);
  assert.equal(drive.owner, drive.drive.owner);
  assert.deepEqual(drive.provider, { kind: 'google' });

  rememberProvider(kv, { kind: 'nc', base: BASE, mode: 'pasted' });
  kv.setItem(NC_AUTH_KEY, JSON.stringify({ base: BASE, mode: 'pasted', loginName: 'pat', uid: 'pat', secret: 'pw' }));
  const nc = await routed(kv);
  assert.ok(nc.ncOwner);
  assert.equal(nc.owner, nc.ncOwner.owner);
  assert.notEqual(nc.nc, nc.ncOwner, 'reads of followed shares stay anonymous');
  assert.deepEqual(nc.provider, { kind: 'nc', base: BASE, mode: 'pasted' });
  assert.equal(loginLine(nc, 'pat@nc.test'), 'Nextcloud at nc.test as pat, app password');
  assert.equal(loginLine(await createBackend('?backend=fake'), 'me@example.com'), '', 'the demo shows no provider');
});

test('loginNextcloud with an app password: checked against the server, then the owner; a wrong one changes nothing; a stalled login takes it again on the same owner', async () => {
  const d = newNC();
  addUser(d, 'pat', 'app-pw');
  const kv = memKV();
  const b = await routed(kv);
  const p = { kind: 'nc', base: BASE, mode: 'pasted' } as const;
  const deps = { fetch: fakeNCFetch(d) };
  await assert.rejects(loginNextcloud(b, kv, p, { loginName: 'pat', password: 'wrong' }, deps), (e: BackendError) => e.code === 'auth' && !e.message.includes('wrong@'));
  assert.equal(b.ncOwner, null);
  assert.equal(rememberedProvider(kv), null);
  await loginNextcloud(b, kv, p, { loginName: 'pat', password: 'app-pw' }, deps);
  assert.deepEqual(rememberedProvider(kv), p);
  assert.equal(JSON.parse(kv.getItem(NC_AUTH_KEY)!).secret, 'app-pw');
  const owner = b.ncOwner;
  assert.equal((await b.owner!.connect(false)).email, 'pat@nc.test');
  owner!.deps.auth!.drop();
  await assert.rejects(b.owner!.reconnect(), (e: BackendError) => e.code === 'auth');
  await loginNextcloud(b, kv, p, { loginName: 'pat', password: 'app-pw' }, deps);
  assert.equal(b.ncOwner, owner, 'same owner, so a stalled trove carries on');
  await b.owner!.reconnect();

  useGoogle(b, kv);
  assert.equal(b.ncOwner, null);
  assert.equal(b.owner, b.drive.owner);
  assert.deepEqual(rememberedProvider(kv), { kind: 'google' });
  assert.equal(kv.getItem(NC_AUTH_KEY), '');
  assert.equal(loginLine(b, 'me@example.com'), 'Google Drive as me@example.com');
});

test('loginNextcloud through the popup opens it before anything awaits, and the settings line says until when', async () => {
  const kv = memKV();
  const b = await routed(kv);
  const win = fakeWindow('https://goodlinks.pw');
  const p = { kind: 'nc', base: BASE, mode: 'popup' } as const;
  const signing = loginNextcloud(b, kv, p, undefined, { win, pollMs: 5 });
  assert.equal(win.opened.length, 1, 'opened inside the click');
  win.post(BASE, { type: 'webapppassword', loginName: 'pat', token: 'tok', webdavUrl: `${BASE}/remote.php/dav/files/pat/` });
  await signing;
  assert.deepEqual(b.provider, p);
  assert.match(loginLine(b, 'pat@nc.test'), /^Nextcloud at nc\.test as pat, logged in through Nextcloud until .+/);
  assert.ok(!kv.getItem(PROVIDER_KEY)!.includes('tok'), 'the provider holds no secret');
});
