import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps, importKey } from '../../src/net/core/codec';
import type { Rec } from '../../src/net/core/records';
import type { FollowTarget } from '../../src/net/core/share';
import { NextcloudBackend, PastedAuth } from '../../src/net/backend/nextcloud';
import { OwnTrove, type OwnOptions } from '../../src/net/own';
import { memKV, T0, urls } from './own-helpers';
import { addUser, fakeNCFetch, newNC, type FakeNC } from './backend-fakedav';

const BASE = 'https://nc.test';

/** One Nextcloud account with a pasted app password; every device shares the server and the ticking clock. */
async function account() {
  const d = newNC();
  addUser(d, 'pat', 'app-pw');
  const clock = { t: T0 };
  const now = () => (clock.t += 1000);
  const fetch = fakeNCFetch(d);
  const backend = async () => {
    const auth = new PastedAuth(BASE, memKV(), { fetch, now });
    await auth.login('pat', 'app-pw');
    return new NextcloudBackend({ base: BASE, auth, fetch, now });
  };
  return { d, clock, now, backend };
}

async function device(acct: Awaited<ReturnType<typeof account>>, opts: OwnOptions = {}) {
  const b = await acct.backend();
  return OwnTrove.open(b.owner!, true, { storage: memKV(), now: acct.now, idleMs: 60_000, ...opts });
}

async function followerView(d: FakeNC, t: FollowTarget): Promise<Map<string, Rec>> {
  const b = new NextcloudBackend({ fetch: fakeNCFetch(d) });
  const key = t.kind === 'nc' && t.key ? await importKey(t.key) : undefined;
  const out = new Map<string, Rec>();
  for (const f of await b.listSource(t)) {
    for (const r of (await decodeOps(await b.readFile(t, f), key)).records) out.set(r.id, r);
  }
  return out;
}

const published = (d: FakeNC, folder = 'trove/published') => [...d.nodes.keys()].filter(k => k.startsWith(`pat:${folder}/`)).map(k => k.slice(k.lastIndexOf('/') + 1)).sort();

test('open connects over Nextcloud: trove/published shared by link, the follow link is the share, private state under trove/private', async () => {
  const acct = await account();
  const me = await device(acct);
  assert.equal(me.account.email, 'pat@nc.test');
  assert.equal(me.account.folderId, 'trove/published');
  assert.deepEqual(me.target, { kind: 'nc', base: BASE, token: acct.d.shares[0].token });
  assert.equal(me.followLink('https://app.example/'), `https://app.example/#follow=${encodeURIComponent(`nc:${BASE}/s/${acct.d.shares[0].token}`)}`);
  assert.deepEqual(await followerView(acct.d, me.target), new Map());
  me.follow({ kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  await me.flush();
  assert.deepEqual([...acct.d.nodes.keys()].filter(k => k.includes('/private/')).length, 1);
});

test('a link added on one device is read by followers and by a second device; compaction leaves one snapshot', async () => {
  const acct = await account();
  const me = await device(acct);
  me.addLink({ url: 'https://a.example/', title: 'A', tags: 'games' });
  me.vote('https://a.example/', 'games', 1);
  assert.equal(me.pending(), 2);
  await me.flush();
  assert.equal(me.pending(), 0);
  assert.match(published(acct.d)[0], new RegExp(`^ops-${me.device}-\\d{8}T\\d{9}Z\\.jsonl\\.gz$`));
  const seen = await followerView(acct.d, me.target);
  assert.deepEqual([...seen.values()].map(r => r.type), ['link', 'vote']);
  const other = await device(acct);
  assert.deepEqual(urls(other.records()), ['https://a.example/']);
  other.addLink({ url: 'https://b.example/', tags: 'games' });
  await other.flush();
  assert.equal(published(acct.d).length, 2);
  assert.equal(await me.compact(), true);
  assert.deepEqual(published(acct.d).map(n => n.split('-')[0]), ['snapshot']);
  assert.deepEqual(urls((await followerView(acct.d, me.target)).values()), ['https://a.example/', 'https://b.example/']);
  await me.refresh();
  assert.deepEqual(urls(me.records()), ['https://a.example/', 'https://b.example/']);
});

test('rotate republishes to trove/published-<stamp> behind a new share with a key; the other device follows the pin', async () => {
  const acct = await account();
  const me = await device(acct);
  me.addLink({ url: 'https://a.example/', tags: 'games' });
  await me.flush();
  const before = me.target;
  const target = await me.rotate(true);
  assert.equal(target.kind, 'nc');
  assert.ok(target.kind === 'nc' && target.key && target.token !== (before.kind === 'nc' && before.token));
  assert.match(me.account.folderId, /^trove\/published-\d{8}T\d{9}Z$/);
  assert.equal(me.account.target?.kind === 'nc' && me.account.target.key, undefined, 'the follow link carries the key; the account keeps none');
  assert.equal(acct.d.shares.length, 2);
  assert.deepEqual(urls((await followerView(acct.d, target)).values()), ['https://a.example/']);
  await assert.rejects(followerView(acct.d, { ...target, key: undefined }), 'the new folder is encrypted');
  assert.deepEqual(urls((await followerView(acct.d, before)).values()), ['https://a.example/'], 'the old folder stays until retired');
  const other = await device(acct);
  assert.deepEqual(other.target, target);
  assert.deepEqual(urls(other.records()), ['https://a.example/']);
  acct.clock.t += 31 * 60_000;
  await other.refresh();
  assert.ok(!acct.d.nodes.has('pat:trove/published'), 'the retired folder is deleted once the pin is old');
  assert.equal(acct.d.shares.length, 1, 'its share went with it');
});
