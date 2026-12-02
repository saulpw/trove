import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps } from '../../src/net/core/codec';
import { parseFollow } from '../../src/net/core/share';
import { BackendError } from '../../src/net/backend/types';
import { OwnTrove, RETIRE_AFTER_MS } from '../../src/net/own';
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

test('encryption toggle rotates: new folder and key, old folder kept a while, other devices follow along', async () => {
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
  assert.deepEqual(urls((await followerView(acct.b, old)).values()), ['https://a.example/'], 'the old folder stays until the pin is old');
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

test('the old folder is trashed once the pin is RETIRE_AFTER_MS old; a failed trash is retried by the next refresh', async () => {
  const acct = account();
  const laptop = await device(acct);
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  await laptop.flush();
  const old = laptop.target;
  await laptop.rotate(true);
  await laptop.refresh();
  assert.deepEqual(urls((await followerView(acct.b, old)).values()), ['https://a.example/']);
  acct.clock.t += RETIRE_AFTER_MS;
  acct.b.failNext('write', new BackendError('network'), { match: 'fake-published-folder' });
  await assert.rejects(laptop.refresh(), (e: BackendError) => e.code === 'network');
  assert.deepEqual(urls((await followerView(acct.b, old)).values()), ['https://a.example/']);
  await laptop.refresh();
  await assert.rejects(acct.b.listSource(old), /no folder/);
});

test('rotation first reads what other devices wrote since its last load', async () => {
  const acct = account();
  const laptop = await device(acct);
  const phone = await device(acct);
  phone.addLink({ url: 'https://phone.example/', tags: 'x' });
  await phone.flush();
  const t = await laptop.rotate(true);
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://phone.example/']);
});

test('a device that wrote to the old folder before noticing the rotation carries those records over', async () => {
  const acct = account();
  const laptop = await device(acct);
  const phone = await device(acct);
  const t = await laptop.rotate(false);
  phone.addLink({ url: 'https://late.example/', tags: 'x' });
  await phone.flush();
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), []);
  await phone.refresh();
  await phone.flush();
  assert.deepEqual(phone.target, t);
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://late.example/']);
});

test('a rotation check before a flush reports private changes from other devices', async () => {
  const acct = account();
  const laptop = await device(acct);
  const phone = await device(acct);
  let told = 0;
  phone.subscribe(() => told++);
  laptop.follow({ kind: 'drive', folderId: 'alice-folder-0001' });
  await laptop.flush();
  acct.clock.t += 11 * 60_000;
  await phone.flush();
  assert.equal(told, 1);
  assert.equal(phone.follows().length, 1);
});

test('append mode reads only private state, writes to the pinned folder, and never downloads published files', async () => {
  const acct = account();
  const laptop = await device(acct);
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  await laptop.flush();
  const t = await laptop.rotate(true);
  const calls = acct.b.calls.length;
  const popup = await OwnTrove.openToAppend(acct.owner.device(), true, { storage: memKV(), now: acct.now, idleMs: 60_000 });
  assert.deepEqual(popup.target, t);
  popup.addLink({ url: 'https://b.example/', tags: 'y' });
  await popup.flush();
  assert.deepEqual(acct.b.calls.slice(calls).filter(c => c.op === 'readown'), []);
  assert.deepEqual(urls((await followerView(acct.b, t)).values()), ['https://a.example/', 'https://b.example/']);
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
  assert.equal(acct.b.calls.slice(calls).filter(c => c.op === 'private' && c.target === 'list').length, 0, 'no re-check within ten minutes');
});

/** A laptop holding one link rotates while `fail` breaks: the republish, the pin write, the pin write after it lands, or the republish and every read after it. */
async function brokenRotation(fail: 'republish' | 'pin' | 'pin-landed' | 'offline') {
  const acct = account();
  const owner = acct.owner.device();
  const laptop = await OwnTrove.open(owner, true, { storage: memKV(), now: acct.now, idleMs: 60_000 });
  laptop.addLink({ url: 'https://a.example/', tags: 'x' });
  await laptop.flush();
  const phone = await device(acct);
  const old = laptop.target;
  let made = '';
  const newPublished = owner.newPublished.bind(owner);
  owner.newPublished = async () => {
    const a = await newPublished();
    made = a.folderId;
    if (fail === 'offline') acct.b.failNext('private', new BackendError('network'), { match: 'list' });
    return a;
  };
  if (fail === 'republish' || fail === 'offline') acct.b.failNext('write', new BackendError('network'), { match: laptop.device });
  else {
    const writePrivate = owner.writePrivate.bind(owner);
    owner.writePrivate = async (...args) => {
      owner.writePrivate = writePrivate;
      if (fail === 'pin-landed') await writePrivate(...args);
      throw new BackendError('network');
    };
  }
  const result = await laptop.rotate(true).catch((e: unknown) => e);
  return { acct, laptop, phone, old, made, result };
}

for (const fail of ['republish', 'pin'] as const) {
  test(`a rotation whose ${fail} fails leaves every device on the old folder and trashes the unpinned one`, async () => {
    const { acct, laptop, phone, old, made, result } = await brokenRotation(fail);
    assert.ok(result instanceof BackendError && result.code === 'network');
    assert.deepEqual(laptop.target, old);
    assert.equal(laptop.pending(), 0, 'nothing the old folder holds is queued again');
    await assert.rejects(acct.b.listSource({ kind: 'drive', folderId: made }), /no folder/);
    laptop.addLink({ url: 'https://b.example/', tags: 'y' });
    await laptop.flush();
    await phone.refresh();
    assert.deepEqual(phone.target, old);
    assert.deepEqual(urls(phone.records()), ['https://a.example/', 'https://b.example/']);
    assert.deepEqual((await device(acct)).target, old);
  });
}

test('a pin write that lands but reports failure still completes the rotation on every device', async () => {
  const { acct, laptop, phone, made, result } = await brokenRotation('pin-landed');
  assert.deepEqual(result, laptop.target);
  assert.ok(laptop.encrypted && laptop.target.kind === 'drive' && laptop.target.folderId === made);
  await phone.refresh();
  assert.deepEqual(phone.target, laptop.target);
  assert.deepEqual(urls((await followerView(acct.b, laptop.target)).values()), ['https://a.example/']);
});

test('a device that cannot settle after a failed rotation settles before its next write', async () => {
  const { laptop, phone, old, result } = await brokenRotation('offline');
  assert.ok(result instanceof BackendError && result.code === 'network');
  laptop.addLink({ url: 'https://b.example/', tags: 'y' });
  await laptop.flush();
  assert.deepEqual(laptop.target, old);
  await phone.refresh();
  assert.deepEqual(urls(phone.records()), ['https://a.example/', 'https://b.example/']);
});
