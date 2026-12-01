import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps, encodeOps } from '../../src/net/core/codec';
import { DriveBackend } from '../../src/net/backend/drive';
import type { TokenSource } from '../../src/net/backend/google';
import { RATE, type RateConfig } from '../../src/net/backend/rate';
import { BackendError, type FileMeta } from '../../src/net/backend/types';
import { fakeDriveFetch, KEY, newDrive, put, sharedFolder, type FakeDrive } from './backend-fakedrive';
import { link } from './core-fixtures';

const FOLDER = 'sharedfolder0001';
const SRC = { kind: 'drive', folderId: FOLDER } as const;
const bytes = (s: string) => new TextEncoder().encode(s);

function tokens(login = 'sam'): TokenSource & { drops: number } {
  return { user: { sub: `sub-${login}`, email: `${login}@example.com` }, drops: 0, async token() { return `ya29.${login}`; }, drop() { this.drops++; } };
}

function setup(opts: { rate?: Partial<RateConfig>; owner?: boolean } = {}) {
  const d = newDrive();
  const clock = { t: Date.UTC(2026, 11, 1) };
  const rate = { ...RATE, ...opts.rate };
  const tok = tokens();
  const drive = new DriveBackend({
    config: async () => ({ driveKey: KEY, googleClientId: 'gcid' }),
    fetch: fakeDriveFetch(d), now: () => clock.t, rate, ...(opts.owner ? { tokens: tok } : {}),
  });
  return { d, drive, clock, rate, tok };
}

const errCode = (code: string) => (e: unknown) => e instanceof BackendError && e.code === code;

function seed(d: FakeDrive, n: number): void {
  const files: Record<string, Uint8Array> = { 'notes.txt': bytes('not ours') };
  for (let i = 0; i < n; i++) files[`ops-dev${i}-2026.jsonl.gz`] = bytes(`file ${i}`);
  sharedFolder(d, FOLDER, files);
}

test('listSource lists by key without a token, follows pages, and keeps only ops and snapshot files', async () => {
  const { d, drive } = setup();
  seed(d, 5);
  d.maxPage = 2;
  const files = await drive.listSource(SRC);
  assert.deepEqual(files.map(f => f.name), [0, 1, 2, 3, 4].map(i => `ops-dev${i}-2026.jsonl.gz`));
  assert.ok(files.every(f => f.kind === 'ops' && f.sha256 && f.size === 6 && f.modified > 0));
  const lists = d.requests.filter(r => r.url.pathname === '/drive/v3/files');
  assert.equal(lists.length, 3);
  assert.ok(lists.every(r => r.url.searchParams.get('key') === KEY && !r.auth));
  assert.equal(lists[0].url.searchParams.get('q'), `'${FOLDER}' in parents and trashed=false`);
});

test('listSource of a missing folder is notfound; a refused key is auth', async () => {
  const { drive } = setup();
  await assert.rejects(drive.listSource(SRC), errCode('notfound'));
  const bad = new DriveBackend({ config: async () => ({ driveKey: 'wrong', googleClientId: '' }), fetch: fakeDriveFetch(newDrive()) });
  await assert.rejects(bad.listSource(SRC), errCode('auth'));
});

test('usercontent passes its feature check and serves every read; no key reads are spent', async () => {
  const { d, drive } = setup();
  seed(d, 6);
  const files = await drive.listSource(SRC);
  const got = await Promise.all(files.map(f => drive.readFile(SRC, f)));
  assert.deepEqual(got.map(b => new TextDecoder().decode(b)), files.map((_, i) => `file ${i}`));
  assert.equal(drive.uc, 'ok');
  assert.equal(d.ucReads.length, 6);
  assert.equal(d.keyReads.length, 0);
});

for (const mode of ['html', 'cors', 'mismatch'] as const) {
  test(`usercontent failing its feature check (${mode}) is off for the session; reads go by key`, async () => {
    const { d, drive } = setup();
    seed(d, 3);
    d.uc = mode;
    const files = await drive.listSource(SRC);
    for (const f of files) await drive.readFile(SRC, f);
    assert.equal(drive.uc, 'off');
    assert.equal(d.keyReads.length, 3);
    assert.ok(d.ucReads.length <= 1, 'one usercontent try, the check');
  });
}

test('usercontent that passed falls back to key per file, and turns off after ucMaxFailures in a row', async () => {
  const { d, drive, rate } = setup();
  seed(d, 6);
  const files = await drive.listSource(SRC);
  await drive.readFile(SRC, files[0]);
  d.uc = 'html';
  for (const f of files.slice(1, 1 + rate.ucMaxFailures)) await drive.readFile(SRC, f);
  assert.equal(drive.uc, 'off');
  assert.equal(d.keyReads.length, rate.ucMaxFailures);
});

test('key budget: keyPerWindow reads per window, then throttled with the wait until a slot frees', async () => {
  const { d, drive, clock } = setup({ rate: { ucEnabled: false, keyPerWindow: 2, windowMs: 60_000 } });
  seed(d, 3);
  const files = await drive.listSource(SRC);
  await drive.readFile(SRC, files[0]);
  clock.t += 10_000;
  await drive.readFile(SRC, files[1]);
  await assert.rejects(drive.readFile(SRC, files[2]), (e: BackendError) => e.code === 'throttled' && e.retryAfterMs === 50_000);
  assert.equal(d.keyReads.length, 2, 'a throttled read sends nothing');
  assert.deepEqual(drive.budgetState(), { keyLeft: 0, nextKeyAt: clock.t + 50_000, blockedUntil: 0, uc: 'unknown' });
  clock.t += 50_000;
  await drive.readFile(SRC, files[2]);
});

test("Google's block page is blocked; key reads then stop for blockBackoffMs without touching the network", async () => {
  const { d, drive, clock, rate } = setup({ rate: { ucEnabled: false } });
  seed(d, 2);
  const files = await drive.listSource(SRC);
  d.sorry = true;
  await assert.rejects(drive.readFile(SRC, files[0]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs);
  const sent = d.requests.length;
  clock.t += 60_000;
  await assert.rejects(drive.readFile(SRC, files[1]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs - 60_000);
  assert.equal(d.requests.length, sent);
  d.sorry = false;
  clock.t += rate.blockBackoffMs;
  await drive.readFile(SRC, files[1]);
  assert.equal((await drive.listSource(SRC)).length, 2, 'listing is never latched');
});

test('a key read with no response after key reads worked is the block page without CORS, and latches', async () => {
  const { d, drive, clock, rate } = setup({ rate: { ucEnabled: false } });
  seed(d, 3);
  const files = await drive.listSource(SRC);
  d.sorryNoCors = true;
  await assert.rejects(drive.readFile(SRC, files[0]), errCode('network'), 'no key read has worked yet: plain network error');
  d.sorryNoCors = false;
  await drive.readFile(SRC, files[0]);
  d.sorryNoCors = true;
  await assert.rejects(drive.readFile(SRC, files[1]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs);
  const sent = d.requests.length;
  await assert.rejects(drive.readFile(SRC, files[2]), errCode('blocked'));
  assert.equal(d.requests.length, sent, 'latched: nothing sent');
  d.sorryNoCors = false;
  clock.t += rate.blockBackoffMs;
  await drive.readFile(SRC, files[2]);
});

test('usercontent that went off is checked again after ucRetryMs', async () => {
  const { d, drive, clock, rate } = setup();
  seed(d, 4);
  const files = await drive.listSource(SRC);
  d.uc = 'html';
  await drive.readFile(SRC, files[0]);
  assert.equal(drive.uc, 'off');
  d.uc = 'ok';
  clock.t += rate.ucRetryMs - 1;
  await drive.readFile(SRC, files[1]);
  assert.equal(d.ucReads.length, 1, 'still off: no usercontent try');
  clock.t += 1;
  await drive.readFile(SRC, files[2]);
  assert.equal(drive.uc, 'ok');
  assert.equal(d.ucReads.length, 2);
});

test('key read whose bytes differ from the listed checksum is a checksum error', async () => {
  const { d, drive } = setup({ rate: { ucEnabled: false } });
  seed(d, 1);
  const [f] = await drive.listSource(SRC);
  d.files.set(f.id, bytes('tampered'));
  await assert.rejects(drive.readFile(SRC, f), errCode('checksum'));
});

test('connect makes trove/published once, shares it anyone-with-link once, and the folder lists by key', async () => {
  const { d, drive } = setup({ owner: true });
  const owner = drive.owner!;
  const a = await owner.connect(true);
  assert.equal(a.email, 'sam@example.com');
  const folder = d.meta.get(a.folderId)!;
  assert.equal(folder.name, 'published');
  assert.equal(d.meta.get(folder.parents[0])!.name, 'trove');
  assert.deepEqual(d.perms, [{ id: a.folderId, type: 'anyone', role: 'reader' }]);
  assert.deepEqual(await owner.connect(false), a);
  assert.equal(d.perms.length, 1);
  assert.equal([...d.meta.values()].filter(f => f.mimeType === 'application/vnd.google-apps.folder').length, 2);
});

test('two first connects converge on the oldest folders; the newer ones are trashed', async () => {
  const { d, drive } = setup({ owner: true });
  const [a, b] = await Promise.all([drive.owner!.connect(true), drive.owner!.connect(true)]);
  assert.equal(a.folderId, b.folderId);
  assert.ok([...d.meta.values()].some(f => f.trashed), 'the race made a duplicate');
  for (const name of ['trove', 'published']) {
    assert.equal([...d.meta.values()].filter(f => f.name === name && !f.trashed).length, 1, name);
  }
});

test('sharing: a policy 403 is sharing_refused, a sharing rate limit is blocked', async () => {
  let { d, drive } = setup({ owner: true });
  d.policy = 'publishOutNotPermitted';
  await assert.rejects(drive.owner!.connect(true), errCode('sharing_refused'));
  ({ d, drive } = setup({ owner: true }));
  d.policy = 'sharingRateLimitExceeded';
  await assert.rejects(drive.owner!.connect(true), errCode('blocked'));
});

test('appendOps and writeSnapshot write new immutable files that a follower reads back by key', async () => {
  const { d, drive, clock } = setup({ owner: true });
  const owner = drive.owner!;
  const { folderId } = await owner.connect(true);
  const recs = [link('a', 'games', 1000)];
  const ops = await owner.appendOps('dev1', await encodeOps(recs));
  clock.t += 1;
  const snap = await owner.writeSnapshot(await encodeOps(recs));
  assert.match(ops.name, /^ops-dev1-20261201T000000000Z\.jsonl\.gz$/);
  assert.match(snap.name, /^snapshot-20261201T000000001Z\.jsonl\.gz$/);
  assert.equal(d.meta.get(ops.id)!.mimeType, 'application/octet-stream');
  const src = { kind: 'drive', folderId } as const;
  const listed = await drive.listSource(src);
  assert.deepEqual(listed.map(f => [f.id, f.kind, f.sha256]), [[ops.id, 'ops', ops.sha256], [snap.id, 'snapshot', snap.sha256]]);
  assert.deepEqual((await decodeOps(await drive.readFile(src, listed[0]))).records, recs);
  assert.deepEqual((await owner.listPublished()).map(f => f.id), [ops.id, snap.id]);
  await owner.trash(ops.id);
  assert.deepEqual((await drive.listSource(src)).map(f => f.id), [snap.id]);
  await assert.rejects(owner.appendOps('bad/device', new Uint8Array()), errCode('http'));
});

test('private files: create, rewrite under the held checksum, refuse a changed or same-named file', async () => {
  const { d, drive } = setup({ owner: true });
  const owner = drive.owner!;
  const v1 = await owner.writePrivate('private.json', bytes('{"v":1}'));
  assert.deepEqual(d.meta.get(v1.id)!.parents, ['appDataFolder']);
  await assert.rejects(owner.writePrivate('private.json', bytes('{"v":9}')), (e: BackendError) => e.code === 'changed' && e.extra.current?.id === v1.id);
  const v2 = await owner.writePrivate('private.json', bytes('{"v":2}'), { id: v1.id, sha256: v1.sha256! });
  assert.equal(v2.id, v1.id);
  await assert.rejects(owner.writePrivate('private.json', bytes('{"v":3}'), { id: v1.id, sha256: v1.sha256! }), errCode('changed'));
  assert.equal(new TextDecoder().decode(await owner.readPrivate(v1.id)), '{"v":2}');
  assert.deepEqual((await owner.listPrivate()).map((f: FileMeta) => f.name), ['private.json']);
  d.meta.get(v1.id)!.trashed = true;
  const v3 = await owner.writePrivate('private.json', bytes('{"v":3}'), { id: v1.id, sha256: v2.sha256! });
  assert.notEqual(v3.id, v1.id, 'a trashed file is made again');
});

test('a 401 drops the token and retries once', async () => {
  const { d, drive, tok } = setup({ owner: true });
  d.expire.add('ya29.sam');
  await drive.owner!.writePrivate('x.json', bytes('{}'));
  assert.equal(tok.drops, 1);
});

test('private files of another account are not found', async () => {
  const { d, drive } = setup({ owner: true });
  const other = put(d, { name: 'private.json', parents: ['appDataFolder'], owner: 'kim' }, bytes('{}'));
  await assert.rejects(drive.owner!.readPrivate(other.id), errCode('notfound'));
  assert.deepEqual(await drive.owner!.listPrivate(), []);
});

test('newPublished makes a second shared folder that writes go to; connect pins a live folder, else looks one up', async () => {
  const { d, drive } = setup({ owner: true });
  const owner = drive.owner!;
  const first = await owner.connect(true);
  const second = await owner.newPublished();
  assert.notEqual(second.folderId, first.folderId);
  assert.equal(d.meta.get(second.folderId)!.anyone, true);
  const ops = await owner.appendOps('dev1', bytes('x'));
  assert.deepEqual(d.meta.get(ops.id)!.parents, [second.folderId]);
  assert.equal(new TextDecoder().decode(await owner.readPublished(ops.id)), 'x');
  assert.equal((await owner.connect(false)).folderId, first.folderId);
  assert.equal((await owner.connect(false, second.folderId)).folderId, second.folderId);
  await owner.trash(second.folderId);
  assert.equal((await owner.connect(false, second.folderId)).folderId, first.folderId);
});
