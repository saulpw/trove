import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOps, encodeOps } from '../../src/net/core/codec';
import { BACKOFF_MS, DriveBackend, errorReason } from '../../src/net/backend/drive';
import type { TokenSource } from '../../src/net/backend/google';
import { memoryBudgetStore, RATE, type RateConfig } from '../../src/net/backend/rate';
import { BackendError, type FileMeta } from '../../src/net/backend/types';
import { fakeDriveFetch, KEY, newDrive, put, sharedFolder, type FakeDrive } from './backend-fakedrive';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { POLICY, SyncEngine } from '../../src/net/sync';
import { link } from './core-fixtures';
import { foldOf, TestClock } from './sync-clock';

const FOLDER = 'sharedfolder0001';
const SRC = { kind: 'drive', folderId: FOLDER } as const;
const bytes = (s: string) => new TextEncoder().encode(s);

function tokens(login = 'sam'): TokenSource & { drops: number } {
  return { user: { sub: `sub-${login}`, email: `${login}@example.com` }, drops: 0, async token() { return `ya29.${login}`; }, async renew() { return `ya29.${login}`; }, drop() { this.drops++; } };
}

function setup(opts: { rate?: Partial<RateConfig>; owner?: boolean; privateFolder?: string } = {}) {
  const d = newDrive();
  const clock = { t: Date.UTC(2026, 11, 1) };
  const rate = { ...RATE, ...opts.rate };
  const tok = tokens();
  const slept: number[] = [];
  const drive = new DriveBackend({
    config: async () => ({ driveKey: KEY, googleClientId: 'gcid' }),
    fetch: fakeDriveFetch(d), now: () => clock.t, rate, ...(opts.owner ? { tokens: tok } : {}),
    ...(opts.privateFolder ? { privateFolder: opts.privateFolder } : {}),
    sleep: async ms => { slept.push(ms); },
  });
  return { d, drive, clock, rate, tok, slept };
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

test('reads go by key only, verified against the listing; listing is never counted', async () => {
  const { d, drive } = setup();
  seed(d, 3);
  const files = await drive.listSource(SRC);
  const got = await Promise.all(files.map(f => drive.readFile(SRC, f)));
  assert.deepEqual(got.map(b => new TextDecoder().decode(b)), ['file 0', 'file 1', 'file 2']);
  assert.equal(d.keyReads.length, 3);
  assert.ok(d.requests.every(r => r.url.host === 'www.googleapis.com' && !r.auth));
  await drive.listSource(SRC);
  assert.equal(drive.budget.state().keyLeft, RATE.keyPerWindow - 3);
});

test('key budget: keyPerWindow reads per window, then throttled with the wait until a slot frees', async () => {
  const { d, drive, clock } = setup({ rate: { keyPerWindow: 2, windowMs: 60_000 } });
  seed(d, 3);
  const files = await drive.listSource(SRC);
  await drive.readFile(SRC, files[0]);
  clock.t += 10_000;
  await drive.readFile(SRC, files[1]);
  await assert.rejects(drive.readFile(SRC, files[2]), (e: BackendError) => e.code === 'throttled' && e.retryAfterMs === 50_000);
  assert.equal(d.keyReads.length, 2, 'a throttled read sends nothing');
  assert.deepEqual(drive.budget.state(), { keyLeft: 0, nextKeyAt: clock.t + 50_000, blocked: false, blockedUntil: 0 });
  clock.t += 50_000;
  await drive.readFile(SRC, files[2]);
});

test('tabs sharing a budget store spend from one budget and see one block', async () => {
  const d = newDrive();
  seed(d, 3);
  const clock = { t: Date.UTC(2026, 11, 1) };
  const store = memoryBudgetStore();
  const tab = () => new DriveBackend({
    config: async () => ({ driveKey: KEY, googleClientId: '' }), fetch: fakeDriveFetch(d), now: () => clock.t,
    rate: { ...RATE, keyPerWindow: 2 }, budgetStore: store,
  });
  const [a, b] = [tab(), tab()];
  const files = await a.listSource(SRC);
  await a.readFile(SRC, files[0]);
  await b.readFile(SRC, files[1]);
  await assert.rejects(a.readFile(SRC, files[2]), errCode('throttled'));
  clock.t += RATE.windowMs;
  d.sorry = true;
  await assert.rejects(a.readFile(SRC, files[2]), errCode('blocked'));
  const sent = d.requests.length;
  await assert.rejects(b.readFile(SRC, files[2]), errCode('blocked'));
  assert.equal(d.requests.length, sent, 'the other tab sends nothing while blocked');
});

test("a block: blockBackoffMs with no reads, then one probe every probeIntervalMs until one succeeds, then the reduced budget", async () => {
  const { d, drive, clock, rate } = setup({ rate: { keyPerWindowAfterBlock: 3 } });
  seed(d, 5);
  const files = await drive.listSource(SRC);
  d.sorry = true;
  await assert.rejects(drive.readFile(SRC, files[0]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs);
  const sent = d.requests.length;
  clock.t += 60_000;
  await assert.rejects(drive.readFile(SRC, files[1]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs - 60_000);
  assert.equal(d.requests.length, sent, 'latched: nothing sent');
  assert.equal((await drive.listSource(SRC)).length, 5, 'listing is never latched');

  clock.t += rate.blockBackoffMs - 60_000;
  const probe = drive.readFile(SRC, files[0]);
  await assert.rejects(drive.readFile(SRC, files[1]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.probeIntervalMs,
    'one probe at a time');
  await assert.rejects(probe, (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.probeIntervalMs);
  assert.deepEqual(drive.budget.state(), { keyLeft: 0, nextKeyAt: clock.t + rate.probeIntervalMs, blocked: true, blockedUntil: clock.t + rate.probeIntervalMs });

  d.sorry = false;
  clock.t += rate.probeIntervalMs;
  await drive.readFile(SRC, files[0]);
  assert.equal(drive.budget.state().blocked, false);
  await drive.readFile(SRC, files[1]);
  await assert.rejects(drive.readFile(SRC, files[2]), errCode('throttled'), 'the failed probe, the good one, and one more fill the reduced window');
  clock.t += rate.windowMs;
  await drive.readFile(SRC, files[2]);
  await drive.readFile(SRC, files[3]);
  await drive.readFile(SRC, files[4]);
});

test('a key read with no response is a block only when a metadata call still answers; offline does not latch', async () => {
  const { d, drive, rate } = setup();
  seed(d, 3);
  const files = await drive.listSource(SRC);
  d.offline = true;
  await assert.rejects(drive.readFile(SRC, files[0]), errCode('network'));
  assert.equal(drive.budget.state().blocked, false);
  d.offline = false;
  d.sorryNoCors = true;
  await assert.rejects(drive.readFile(SRC, files[1]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs);
  const meta = d.requests.at(-1)!.url;
  assert.equal(meta.searchParams.get('fields'), 'id');
  assert.equal(meta.searchParams.get('alt'), null);
  assert.equal(drive.budget.state().blocked, true);
});

test('key read whose bytes differ from the listed checksum, or with no checksum listed, is a checksum error and no block', async () => {
  const { d, drive } = setup();
  seed(d, 2);
  const [f, g] = await drive.listSource(SRC);
  d.files.set(f.id, bytes('tampered'));
  await assert.rejects(drive.readFile(SRC, f), errCode('checksum'));
  await assert.rejects(drive.readFile(SRC, { ...g, sha256: undefined }), errCode('checksum'));
  assert.equal(drive.budget.state().blocked, false);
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

test('sharing: a policy 403 is sharing_refused, a sharing rate limit is throttled', async () => {
  let { d, drive } = setup({ owner: true });
  d.policy = 'publishOutNotPermitted';
  await assert.rejects(drive.owner!.connect(true), errCode('sharing_refused'));
  ({ d, drive } = setup({ owner: true }));
  d.policy = 'sharingRateLimitExceeded';
  await assert.rejects(drive.owner!.connect(true), errCode('throttled'));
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

test('privateFolder: private files go to an unshared trove/<name> folder in place of appDataFolder', async () => {
  const { d, drive } = setup({ owner: true, privateFolder: 'private-test' });
  const owner = drive.owner!;
  const { folderId } = await owner.connect(true);
  const v1 = await owner.writePrivate('private.json', bytes('{"v":1}'));
  const stand = d.meta.get(d.meta.get(v1.id)!.parents[0])!;
  assert.equal(stand.name, 'private-test');
  assert.equal(stand.parents[0], d.meta.get(folderId)!.parents[0], 'beside published, under trove');
  assert.ok(!stand.anyone);
  await assert.rejects(owner.writePrivate('private.json', bytes('{"v":9}')), errCode('changed'));
  await owner.writePrivate('private.json', bytes('{"v":2}'), { id: v1.id, sha256: v1.sha256! });
  assert.deepEqual((await owner.listPrivate()).map(f => f.name), ['private.json']);
  assert.deepEqual(await owner.listPublished(), []);
  assert.ok(![...d.meta.values()].some(f => f.parents.includes('appDataFolder')));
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

test('a trashed or deleted folder lists as empty on Drive, so listSource checks the folder and reports notfound', async () => {
  const { d, drive } = setup();
  seed(d, 2);
  assert.equal((await drive.listSource(SRC)).length, 2);
  d.meta.get(FOLDER)!.trashed = true;
  await assert.rejects(drive.listSource(SRC), errCode('notfound'));
  d.meta.delete(FOLDER);
  await assert.rejects(drive.listSource(SRC), errCode('notfound'));
  sharedFolder(d, 'emptyfolder0001', {});
  assert.deepEqual(await drive.listSource({ kind: 'drive', folderId: 'emptyfolder0001' }), [], 'a live empty folder is just empty');
});

test('sync over Drive: a trashed folder vanishes after two strikes and its links are never pruned', async () => {
  const { d, drive, clock } = setup();
  sharedFolder(d, FOLDER, { 'ops-d-1.jsonl.gz': await encodeOps([link('a', 'games', clock.t)]) });
  const sync = new TestClock(clock.t);
  const engine = new SyncEngine({ backend: drive, cache: new Cache(memoryStore()), clock: sync, policy: { ...POLICY, emitDelayMs: 0 } });
  const folded = foldOf(engine);
  await engine.start();
  await engine.follow(SRC);
  await sync.advance(1000);
  const records = () => engine.dump()[0].records.length;
  assert.equal(records(), 1);
  d.meta.get(FOLDER)!.trashed = true;
  await engine.checkNow();
  assert.equal(records(), 1, 'the first empty listing prunes nothing');
  assert.equal(engine.status().sources[0].vanished, false);
  await sync.advance(POLICY.vanishAfterMs);
  await engine.checkNow();
  assert.equal(engine.status().sources[0].vanished, true);
  assert.equal(records(), 1);
  assert.equal(folded().entries.size, 0, 'a vanished source leaves the live fold');
  engine.stop();
});

const refusal = (status: number, error: object) => () => Response.json({ error }, { status });
const rateLimited = (reason: string) => refusal(403, { code: 403, errors: [{ reason }] });
const blockPage = () => new Response('<html>Sorry... automated queries</html>', { status: 403, headers: { 'content-type': 'text/html' } });

test('errorReason: errors[0].reason, else a details reason, else the status; HTML is the block page', () => {
  const body = (error: object) => JSON.stringify({ error });
  assert.equal(errorReason(body({ errors: [{ reason: 'userRateLimitExceeded' }], details: [{ reason: 'X' }], status: 'S' }), 'application/json'), 'userRateLimitExceeded');
  assert.equal(errorReason(body({ status: 'PERMISSION_DENIED', details: [{ '@type': 'ErrorInfo' }, { reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] }), 'application/json'), 'API_KEY_HTTP_REFERRER_BLOCKED');
  assert.equal(errorReason(body({ status: 'PERMISSION_DENIED' }), 'application/json'), 'PERMISSION_DENIED');
  assert.equal(errorReason('<html>Sorry</html>', 'text/html; charset=UTF-8'), 'blockPage');
  assert.equal(errorReason('not json', 'text/plain'), '');
});

test('a rate limit backs off 1, 2, 4, 8 s with jitter and then succeeds; no latch', async () => {
  const { d, drive, slept } = setup();
  seed(d, 1);
  d.script.push(rateLimited('userRateLimitExceeded'), rateLimited('rateLimitExceeded'), refusal(429, { code: 429 }), rateLimited('userRateLimitExceeded'));
  assert.equal((await drive.listSource(SRC)).length, 1);
  assert.equal(slept.length, 4);
  slept.forEach((ms, i) => assert.ok(ms >= BACKOFF_MS[i] && ms <= BACKOFF_MS[i] * 1.5, `${ms} near ${BACKOFF_MS[i]}`));
  assert.equal(drive.budget.state().blocked, false);
});

test('a rate limit that outlasts the backoff is throttled for seconds, not a 30-minute block', async () => {
  const { d, drive, slept } = setup();
  seed(d, 2);
  const files = await drive.listSource(SRC);
  for (let i = 0; i < 5; i++) d.script.push(rateLimited('userRateLimitExceeded'));
  await assert.rejects(drive.readFile(SRC, files[0]), (e: BackendError) => e.code === 'throttled' && e.retryAfterMs! < 60_000);
  assert.equal(slept.length, 4);
  assert.equal(drive.budget.state().blocked, false, 'a per-user rate limit does not latch');
});

test('a 429 on a key read latches after the backoff, as Google\'s block page does; the block page is not retried', async () => {
  let { d, drive, slept, rate } = setup();
  seed(d, 2);
  let files = await drive.listSource(SRC);
  for (let i = 0; i < 5; i++) d.script.push(refusal(429, { code: 429 }));
  await assert.rejects(drive.readFile(SRC, files[0]), (e: BackendError) => e.code === 'blocked' && e.retryAfterMs === rate.blockBackoffMs);
  assert.equal(slept.length, 4);
  assert.equal(drive.budget.state().blocked, true);
  ({ d, drive, slept } = setup());
  seed(d, 2);
  files = await drive.listSource(SRC);
  d.script.push(blockPage);
  await assert.rejects(drive.readFile(SRC, files[0]), errCode('blocked'));
  assert.deepEqual(slept, []);
  assert.equal(drive.budget.state().blocked, true);
});

test('a referrer-blocked key is setup and a spent daily quota is quota, neither auth nor retried', async () => {
  const { d, drive, slept } = setup();
  seed(d, 1);
  d.script.push(refusal(403, { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] }));
  await assert.rejects(drive.listSource(SRC), (e: BackendError) => e.code === 'setup' && /API key/.test(e.message));
  d.script.push(rateLimited('dailyLimitExceeded'));
  await assert.rejects(drive.listSource(SRC), (e: BackendError) => e.code === 'quota' && /daily/.test(e.message));
  d.script.push(rateLimited('insufficientFilePermissions'));
  await assert.rejects(drive.listSource(SRC), errCode('auth'));
  assert.deepEqual(slept, []);
});

test('the owner retries a 5xx on a GET and a rate limit on any method, but not a 5xx on a write', async () => {
  const { d, drive, slept } = setup({ owner: true });
  const owner = drive.owner!;
  await owner.connect(true);
  d.script.push(refusal(503, { code: 503 }), refusal(500, { code: 500 }));
  assert.deepEqual(await owner.listPublished(), []);
  assert.equal(slept.length, 2);
  d.script.push(rateLimited('userRateLimitExceeded'));
  await owner.appendOps('dev1', bytes('x'));
  assert.equal(slept.length, 3);
  d.script.push(refusal(503, { code: 503 }));
  await assert.rejects(owner.appendOps('dev1', bytes('y')), (e: BackendError) => e.code === 'http' && e.extra.status === 503);
  assert.equal(slept.length, 3, 'a create that answered 5xx may have landed');
});
