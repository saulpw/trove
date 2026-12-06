import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold } from '../../src/net/core/fold';
import { renderNetCards } from '../../src/net/cards';
import {
  addParams, ago, appPath, kindLabel, myVotes, netLinks, nextVote, progress, publicVia, ratingsOf, ratingsToVotes, saveFields, sourceLabel, voteTags,
} from '../../src/net/model';
import { SELF, type SourceStatus, type SyncStatus } from '../../src/net/sync';
import { link, src, U, vote } from './core-fixtures';

const t0 = Date.UTC(2026, 10, 1);
const A = 'drive:alice-folder-id';
const B = 'url:https://www.trove.example/trove.jsonl';

const sample = () => fold([
  src(A, [link('a', 'games retro', t0, { thumb: 'https://img.example/a.png' }), link('b', 'books', t0)], A),
  src(B, [link('a', 'games', t0), vote('c', 'games', 1, t0, { title: 'C' }), vote('b', 'books', -1, t0)], B),
  src(SELF, [link('mine', 'games', t0), vote('a', 'games', 1, t0)], SELF),
]);

test('app paths and source labels', () => {
  assert.equal(appPath('/'), '');
  assert.equal(appPath('/index.html'), '');
  assert.equal(appPath('/games/-retro/'), '/games/-retro');
  assert.equal(sourceLabel(SELF), 'you');
  assert.equal(sourceLabel(B), 'trove.example');
  assert.equal(sourceLabel('drive:short-id'), 'short-id');
  assert.equal(sourceLabel('drive:1AbCdEfGhIjKlMnOpQrStUvWxYz012345'), '1AbCdEfG…');
  assert.equal(sourceLabel('nc:https://cloud.example.com/sub/s/AbCdEf123456'), 'cloud.example.com', 'the host, never the share token');
});

test('votes go to each included filter tag, or the URL in general at the root', () => {
  assert.deepEqual(voteTags([]), ['']);
  assert.deepEqual(voteTags(['-retro']), ['']);
  assert.deepEqual(voteTags(['games', '-retro', 'pc']), ['games', 'pc']);
  assert.equal(nextVote([0, 0], 1), 1);
  assert.equal(nextVote([1, 0], 1), 1, 'partly voted: set on every tag');
  assert.equal(nextVote([1, 1], 1), 0, 'pressing again withdraws');
  assert.equal(nextVote([1], -1), -1);
});

test('netLinks: provenance, scores, exclusions, and per-tag scores', () => {
  const f = sample();
  const root = netLinks(f, []);
  const a = root.find(l => l.url === U('a'))!;
  assert.equal(a.via, 'alice-folder-id, trove.example', 'self is not "via"');
  assert.equal(a.score, 2, "self's vote is under games, not the root's ''");
  assert.equal(a.mine, false);
  assert.equal(root.find(l => l.url === U('mine'))!.mine, true);
  assert.equal(a.thumbnail, 'https://img.example/a.png');
  const c = root.find(l => l.url === U('c'))!;
  assert.deepEqual([c.holders, c.upvoters, c.via, c.title], [[], [B], 'trove.example', 'C']);
  assert.deepEqual(netLinks(f, ['games', '-retro']).map(l => l.url).sort(), [U('c'), U('mine')]);
  const both = netLinks(f, ['games', 'retro']);
  assert.deepEqual(both.map(l => [l.url, l.tagScores]), [[U('a'), [['games', 3], ['retro', 1]]]]);
  assert.deepEqual(myVotes(f, U('a'), ['games', 'retro']), [1, 0]);
  assert.deepEqual(ratingsOf(f, both, ['games', 'retro']), { [U('a')]: 1 });
});

test('save credits the first followed source, and only for links not already yours', () => {
  const links = netLinks(sample(), []);
  assert.equal(saveFields(links.find(l => l.url === U('mine'))!), null);
  assert.deepEqual(saveFields(links.find(l => l.url === U('a'))!), { url: U('a'), via: 'drive', title: 'a', tags: 'games retro' });
  assert.deepEqual(saveFields(links.find(l => l.url === U('b'))!), { url: U('b'), via: 'drive', title: 'b', tags: 'books' });
  assert.deepEqual(saveFields(links.find(l => l.url === U('c'))!), { url: U('c'), via: 'url:https://www.trove.example', tags: 'games' },
    'the title came from an upvoter, not a holder, so it is not copied');
});

test('own votes and saves copy only a title seen from a holder or the owner', () => {
  const f = fold([
    src(A, [link('held', 'games', t0, { title: undefined }), link('titled', 'games', t0, { title: 'Real' })], A),
    src(B, [{ type: 'meta', id: 'spoofmeta1', ts: t0 + 1, url: U('held'), title: 'Spoof' }, vote('titled', 'games', 1, t0, { title: 'Spoof' })], B),
  ]);
  const links = netLinks(f, []);
  const held = links.find(l => l.url === U('held'))!;
  assert.deepEqual([held.title, held.copyTitle], [U('held'), undefined]);
  const titled = links.find(l => l.url === U('titled'))!;
  assert.deepEqual([titled.title, titled.copyTitle], ['Real', 'Real']);
  assert.equal(saveFields(titled)!.title, 'Real');
});

test('trove_ratings import: sign only, bad URLs and zeros dropped', () => {
  assert.deepEqual(ratingsToVotes(JSON.stringify({ 'https://a.example/?utm_source=x': 3, 'https://b.example/': -2, 'https://z.example/': 0, 'javascript:alert(1)': 1 })),
    [{ url: 'https://a.example/', v: 1 }, { url: 'https://b.example/', v: -1 }]);
  assert.deepEqual(ratingsToVotes('nope'), []);
  assert.deepEqual(ratingsToVotes(null), []);
  assert.deepEqual(ratingsToVotes('[1]'), []);
});

test('add popup params accept only http(s) links', () => {
  assert.deepEqual(addParams('?url=https%3A%2F%2Fa.example%2F%3Fgclid%3D1&title=A&tags=+x++y+&notes=quote'), { url: 'https://a.example/', title: 'A', tags: 'x y', notes: 'quote' });
  assert.equal(addParams('?url=javascript%3Aalert(1)'), null);
  assert.equal(addParams(''), null);
});

const status = (sources: Partial<SourceStatus>[]): SyncStatus => ({
  sources: sources.map(s => ({ id: 'x', target: { kind: 'url', url: 'https://x.example/' }, files: 0, have: 0, queued: 0, checking: false, listedAt: 1, changedAt: 0, nextPollAt: 0, failures: 0, rejected: 0, unreadable: 0, ...s })),
  queued: 0, downloading: 0, blockedUntil: 0, notice: null,
});

test('cold-start progress and relative times', () => {
  assert.equal(progress(status([{ files: 2, have: 2 }])), null);
  assert.deepEqual(progress(status([{ files: 3, have: 1 }, { listedAt: 0 }])), { have: 1, files: 3, label: '1 of 3 files, 1 source not listed yet' });
  const cold = Array.from({ length: 300 }, () => ({ target: { kind: 'drive', folderId: 'f' } as const, files: 1, have: 0 }));
  assert.equal(progress(status(cold))!.label, "0 of 300 files, about 30 min left");
  const now = 10 * 86_400_000;
  assert.equal(ago(0, now), 'never');
  assert.equal(ago(now - 5_000, now), 'just now');
  assert.equal(ago(now - 5 * 60_000, now), '5 min ago');
  assert.equal(ago(now - 3 * 86_400_000, now), '3 d ago');
});

test('cards: no inline handlers, text escaped, votes marked, thumbnails only for held links', () => {
  const f = sample();
  const links = netLinks(f, []);
  const evil = { ...links[0], title: '<img src=x onerror=alert(1)>', notes: '"><script>x</script>' };
  const html = renderNetCards([evil, ...links.slice(1)], { votes: url => myVotes(f, url, ['games']), signedIn: true });
  assert.doesNotMatch(html, /\son[a-z]+="/i, "no inline event handler attributes");
  assert.doesNotMatch(html, /<script|<img src=x/);
  assert.match(html, /class="net-act vote-up on"/);
  assert.match(html, /<img src="https:\/\/img\.example\/a\.png" alt="" loading="lazy" referrerpolicy="no-referrer">/, 'a direct follow\'s thumbnail, lazy, no referrer');
  const c = renderNetCards([{ ...links.find(l => l.url === U('c'))!, thumbnail: 'https://img.example/c.png' }], { votes: () => [0], signedIn: false });
  assert.doesNotMatch(c, /<img/, 'upvote-only link loads no image');
  assert.doesNotMatch(c, /data-act="save"/, 'signed out: no save');
});


test('a save credits the kind of source, never its read key', () => {
  assert.equal(publicVia('drive:1AbCdEfGhIjKl'), 'drive');
  assert.equal(publicVia('nc:https://cloud.example.com/s/AbCdEf123456'), 'nextcloud');
  assert.equal(publicVia('url:https://x.example/secret/trove.jsonl'), 'url:https://x.example');
  assert.equal(publicVia('other'), 'follow');
});

test('settings name each source\'s storage', () => {
  assert.equal(kindLabel({ kind: 'url', url: 'https://x.example/' }), 'web');
  assert.equal(kindLabel({ kind: 'drive', folderId: 'f', key: 'k' }), 'Drive, encrypted');
  assert.equal(kindLabel({ kind: 'nc', base: 'https://nc.test', token: 't' }), 'Nextcloud');
  assert.equal(kindLabel({ kind: 'nc', base: 'https://nc.test', token: 't', key: 'k', vocab: true }), 'Nextcloud, encrypted, vocabulary');
});
