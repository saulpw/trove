import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps } from '../../src/net/core/codec';
import { parseFollow } from '../../src/net/core/share';
import { BackendError } from '../../src/net/backend/types';
import { account, device, followerView, memKV, urls } from './own-helpers';

test('second device: two devices append concurrently, a third recovers both, merged by op ID', async () => {
  const acct = account();
  const laptop = await device(acct);
  const phone = await device(acct);
  assert.notEqual(laptop.device, phone.device);

  laptop.addLink({ url: 'https://laptop.example/', tags: 'x' });
  laptop.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  phone.addLink({ url: 'https://phone.example/', tags: 'y' });
  phone.vote('https://laptop.example/', 'x', 1);
  phone.follow({ kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  phone.setSetting('theme', 'dark');
  await Promise.all([laptop.flush(), phone.flush()]);

  const pubFiles = await acct.b.listSource(laptop.target);
  assert.equal(pubFiles.length, 2);
  const dup = pubFiles[0];
  const bytes = await acct.b.readFile(laptop.target, dup);
  await acct.b.addFile(laptop.account.folderId, dup.name.replace('ops-', 'snapshot-'), bytes);

  const fresh = await device(acct);
  assert.deepEqual(urls(fresh.records()), ['https://laptop.example/', 'https://phone.example/']);
  assert.equal(fresh.records().length, 3);
  assert.deepEqual(fresh.follows().map(f => f.source).sort(), ['drive:alice-folder-0001', 'url:https://trove.saul.pw/trove.jsonl']);
  assert.equal(fresh.setting('theme'), 'dark');

  await laptop.refresh();
  assert.deepEqual(urls(laptop.records()), ['https://laptop.example/', 'https://phone.example/']);
  assert.equal(laptop.follows().length, 2);
});

test('a device ID sticks to its browser across sessions', async () => {
  const acct = account();
  const first = await device(acct);
  const kv = memKV();
  const a = await device(acct, {}, kv);
  const b = await device(acct, {}, kv);
  assert.equal(a.device, b.device);
  assert.notEqual(a.device, first.device);
});

test('encryption toggle rotates: new folder and key, old folder trashed, other devices follow along', async () => {
  const acct = account();
  const laptop = await device(acct);
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  laptop.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  await laptop.flush();
  const phone = await device(acct);
  const old = laptop.target;

  const t = await laptop.rotate(true);
  assert.equal(laptop.encrypted, true);
  assert.ok(t.kind === 'drive' && t.key && t.folderId !== (old.kind === 'drive' && old.folderId));
  await assert.rejects(acct.b.listSource(old), /no folder/);
  assert.deepEqual(parseFollow(laptop.followLink('https://app.example/')), t);

  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://a.example/']);
  const [file] = await acct.b.listSource(t);
  await assert.rejects(decodeOps(await acct.b.readFile(t, file)), /encrypted/);

  phone.addLink({ url: 'https://b.example/', tags: 'y' });
  await phone.refresh();
  assert.deepEqual(phone.target, t);
  await phone.flush();
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://a.example/', 'https://b.example/']);

  const fresh = await device(acct);
  assert.deepEqual(fresh.target, t);
  assert.deepEqual(urls(fresh.records()), ['https://a.example/', 'https://b.example/']);
  assert.equal(fresh.follows().length, 1);

  const plain = await fresh.rotate(false);
  assert.equal(plain.kind === 'drive' && plain.key, undefined);
  assert.deepEqual(urls((await followerView(acct.b, plain)).values()), ['https://a.example/', 'https://b.example/']);
});

test('own reads use the owner token, so Google blocking anonymous downloads does not stop recovery', async () => {
  const acct = account();
  const laptop = await device(acct);
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  await laptop.flush();
  acct.b.blockFor(3_600_000);
  await assert.rejects(followerView(acct.b, laptop.target), /rate-limiting/);
  assert.deepEqual(urls((await device(acct)).records()), ['https://a.example/']);
});

test('rotation keeps the old folder until the new one is pinned; a failed trash is finished by the next refresh', async () => {
  const acct = account();
  const laptop = await device(acct);
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  await laptop.flush();
  const old = laptop.target;
  acct.b.failNext('write', new BackendError('network'), { match: 'fake-published-folder' });
  await assert.rejects(laptop.rotate(true), (e: BackendError) => e.code === 'network');
  assert.deepEqual(urls((await followerView(acct.b, old)).values()), ['https://a.example/']);
  assert.deepEqual(urls((await followerView(acct.b, laptop.target)).values()), ['https://a.example/']);
  const phone = await device(acct);
  assert.deepEqual(phone.target, laptop.target);
  await assert.rejects(acct.b.listSource(old), /no folder/);
});

test('a stale device notices a rotation before a flush, at most every ten minutes', async () => {
  const acct = account();
  const laptop = await device(acct);
  const phone = await device(acct);
  const t = await laptop.rotate(true);
  phone.addLink({ url: 'https://phone.example/', tags: 'x' });
  acct.clock.t += 11 * 60_000;
  await phone.flush();
  assert.deepEqual(phone.target, t);
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://phone.example/']);
  const calls = acct.b.calls.length;
  phone.addLink({ url: 'https://phone2.example/', tags: 'x' });
  await phone.flush();
  assert.equal(acct.b.calls.slice(calls).filter(c => c.op === 'private' && c.target === 'list').length, 1);
});
