import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetAccount, IMPORTED_KEY, rememberedTags, rememberedUser, rememberTags } from '../../src/net/session';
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
