import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NC_AUTH_KEY } from '../../src/net/backend/nextcloud';
import { forgetAccount, IMPORTED_KEY, PROVIDER_KEY, providerLabel, rememberedProvider, rememberedTags, rememberedUser, rememberProvider, rememberTags } from '../../src/net/session';
import { memKV } from './own-helpers';

test('sign-out forgets the account, its tags, and the ratings-import mark, and keeps the device ID', () => {
  const kv = memKV();
  rememberedUser(kv).onUser({ sub: 's1', email: 'a@example.com' });
  rememberTags(kv, ['games']);
  kv.setItem(IMPORTED_KEY, '1');
  kv.setItem('trove-net-device', 'device-0001');
  forgetAccount(kv);
  assert.equal(rememberedUser(kv).user, null);
  assert.deepEqual(rememberedTags(kv), []);
  assert.ok(!kv.getItem(IMPORTED_KEY));
  assert.equal(kv.getItem('trove-net-device'), 'device-0001');
});

test('the login provider round-trips, odd values read as none, and sign-out forgets it with the Nextcloud credentials', () => {
  const kv = memKV();
  assert.equal(rememberedProvider(kv), null);
  rememberProvider(kv, { kind: 'google' });
  assert.deepEqual(rememberedProvider(kv), { kind: 'google' });
  const nc = { kind: 'nc', base: 'https://nc.test', mode: 'popup' } as const;
  rememberProvider(kv, nc);
  assert.deepEqual(rememberedProvider(kv), nc);
  for (const bad of ['{', '{"kind":"nc","base":"javascript:x","mode":"popup"}', '{"kind":"nc","base":"https://nc.test","mode":"other"}', '{"kind":"s3"}']) {
    kv.setItem(PROVIDER_KEY, bad);
    assert.equal(rememberedProvider(kv), null, bad);
  }
  rememberProvider(kv, nc);
  kv.setItem(NC_AUTH_KEY, '{"secret":"x"}');
  forgetAccount(kv);
  assert.equal(rememberedProvider(kv), null);
  assert.ok(!kv.getItem(NC_AUTH_KEY));
});

test('provider labels name the storage and the account, never a secret', () => {
  assert.equal(providerLabel({ kind: 'google' }, 'a@example.com'), 'Google Drive as a@example.com');
  assert.equal(providerLabel({ kind: 'nc', base: 'https://nc.test:8443/sub', mode: 'pasted' }, 'pat'), 'Nextcloud at nc.test:8443 as pat, app password');
  assert.equal(providerLabel({ kind: 'nc', base: 'https://nc.test', mode: 'popup' }, 'pat'), 'Nextcloud at nc.test as pat, logged in through Nextcloud');
  assert.match(providerLabel({ kind: 'nc', base: 'https://nc.test', mode: 'popup' }, 'pat', Date.UTC(2026, 11, 5)), /logged in through Nextcloud until \S/);
});
