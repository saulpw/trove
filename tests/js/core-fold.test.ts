import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, liveEntries } from '../../src/net/core/fold';
import { scoreOf, view } from '../../src/net/core/score';
import { aliasResolver, suggestAliases } from '../../src/net/core/aliases';
import { alias, del, link, meta, save, src, U, vote } from './core-fixtures';

const urls = (links: { url: string }[]) => links.map(l => l.url);

test('duplicate op ids from two sources of one author fold once', () => {
  const l = link('a', 'games', 10);
  const f = fold([src('alice', [l]), src('alice', [l], 'url:mirror')]);
  assert.equal(liveEntries(f, U('a')).length, 1);
  assert.equal(scoreOf(f, U('a'), 'games').score, 1);
});

test('reused op id with different content: later ts wins regardless of order', () => {
  const a = link('a', 'games', 10);
  const b = { ...a, tags: 'retro', ts: 20 };
  for (const order of [[a, b], [b, a]]) {
    const f = fold([src('alice', order)]);
    assert.equal(liveEntries(f, U('a'))[0].rec.tags, 'retro');
  }
});

test('same op id under different authors is two ops', () => {
  const a = link('a', 'games', 10);
  const f = fold([src('alice', [a]), src('bob', [a])]);
  assert.equal(liveEntries(f, U('a')).length, 2);
});

test('latest ts wins per (author, url, tag); ties break on larger op id', () => {
  const up = vote('a', 'games', 1, 10, { id: 'zzzzzzzz' });
  const down = vote('a', 'games', -1, 10, { id: 'aaaaaaaa' });
  for (const order of [[up, down], [down, up]]) {
    assert.equal(scoreOf(fold([src('bob', order)]), U('a'), 'games').score, 1);
  }
  const f = fold([src('bob', [vote('a', 'games', 1, 10), vote('a', 'games', -1, 11), vote('a', 'retro', 1, 5)])]);
  assert.equal(scoreOf(f, U('a'), 'games').score, -1);
  assert.equal(scoreOf(f, U('a'), 'retro').score, 1);
});

test('delete hides from live view only; later re-add restores; older delete is ignored', () => {
  let f = fold([src('alice', [link('a', 'games', 10), del('a', 20)])]);
  assert.deepEqual(liveEntries(f, U('a')), []);
  assert.deepEqual(urls(view(f, [])), []);
  assert.deepEqual([...f.entries.get(U('a'))!.values()].map(e => e.deleted), [true]);

  f = fold([src('alice', [link('a', 'games', 10), del('a', 20), link('a', 'retro', 30)])]);
  assert.equal(liveEntries(f, U('a'))[0].rec.tags, 'retro');

  f = fold([src('alice', [del('a', 5), link('a', 'games', 10)])]);
  assert.equal(liveEntries(f, U('a')).length, 1);
});

test("one author's delete leaves other holders' entries live", () => {
  const f = fold([src('alice', [link('a', 'games', 10), del('a', 20)]), src('bob', [link('a', 'games', 15)])]);
  const [only] = view(f, ['games']);
  assert.deepEqual(only.holders, ['bob']);
  assert.equal(only.score, 1);
});

test('holding a link is an implied +1 on each of its tags and on the root', () => {
  const f = fold([src('alice', [link('a', 'games retro', 10)]), src('bob', [save('a', 'drive:alice', 11, { tags: 'games' })])]);
  assert.equal(scoreOf(f, U('a'), '').score, 2);
  assert.equal(scoreOf(f, U('a'), 'games').score, 2);
  assert.equal(scoreOf(f, U('a'), 'retro').score, 1);
});

test('explicit vote overrides the implied vote; 0 withdraws it', () => {
  const f = fold([src('alice', [link('a', 'games retro', 10), vote('a', 'games', -1, 11), vote('a', 'retro', 0, 12)])]);
  assert.deepEqual(scoreOf(f, U('a'), 'games'), { score: -1, up: 0, down: 1 });
  assert.deepEqual(scoreOf(f, U('a'), 'retro'), { score: 0, up: 0, down: 0 });
});

test('one vote per author even when they publish two sources', () => {
  const f = fold([
    src('carol', [vote('a', 'games', 1, 10)], 'drive:carol-old'),
    src('carol', [vote('a', 'games', 1, 20)], 'drive:carol-new'),
    src('alice', [link('a', 'games', 5)]),
  ]);
  assert.deepEqual(scoreOf(f, U('a'), 'games'), { score: 2, up: 2, down: 0 });
});

test('downvote never introduces a link; upvote does, marked via', () => {
  const f = fold([src('bob', [vote('spam', 'games', -1, 10), vote('gem', 'games', 1, 10, { title: 'Gem' })])]);
  const v = view(f, ['games']);
  assert.deepEqual(urls(v), [U('gem')]);
  assert.deepEqual(v[0].via, ['bob']);
  assert.deepEqual(v[0].holders, []);
  assert.equal(v[0].title, 'Gem');
  assert.deepEqual(urls(view(f, [])), [U('gem')]);
});

test('withdrawn upvote stops introducing the link', () => {
  const f = fold([src('bob', [vote('gem', 'games', 1, 10), vote('gem', 'games', 0, 20)])]);
  assert.deepEqual(view(f, ['games']), []);
});

test('downvote lowers the score of a link someone else holds', () => {
  const f = fold([src('alice', [link('a', 'games', 10)]), src('bob', [vote('a', 'games', -1, 11)]), src('carol', [vote('a', 'games', -1, 12)])]);
  const [a] = view(f, ['games']);
  assert.deepEqual([a.score, a.up, a.down], [-1, 1, 2]);
});

test('view: intersection filter, score sums per tag, sort by score then url', () => {
  const f = fold([
    src('alice', [link('a', 'games retro', 10), link('b', 'games', 10), link('c', 'retro', 10)]),
    src('bob', [link('b', 'games retro', 11), vote('b', '', 1, 12)]),
  ]);
  assert.deepEqual(urls(view(f, ['games', 'retro'])), [U('b'), U('a')]);
  const [b] = view(f, ['games', 'retro']);
  assert.equal(b.score, 3);
  assert.deepEqual(urls(view(f, [])), [U('b'), U('a'), U('c')]);
});

test('title: earliest holder, then a holder\'s meta, then vote title (others\' only with no holder), then url', () => {
  let f = fold([src('alice', [link('a', '', 10, { title: 'old' })]), src('bob', [link('a', '', 20, { title: 'new' })])]);
  assert.equal(view(f, [])[0].title, 'old');
  f = fold([src('bob', [vote('a', '', 1, 10, { title: 'from vote' }), meta('a', 'from meta', 5)])]);
  assert.equal(view(f, [])[0].title, 'from vote', 'bob only upvotes, so his meta does not count');
  f = fold([src('bob', [vote('a', '', 1, 10)])]);
  assert.equal(view(f, [])[0].title, U('a'));
  f = fold([src('alice', [link('a', '', 10, { thumb: 'https://img.example/t.png' }), { ...meta('a', 'm', 5), desc: 'meta desc' }])]);
  const [a] = view(f, []);
  assert.deepEqual([a.title, a.desc, a.thumb], ['a', 'meta desc', 'https://img.example/t.png']);
});

test('a follow that does not hold a link cannot retitle it; the owner\'s own records come first', () => {
  const spoof = { ...meta('a', 'Spoof', 50), desc: 'spoof', thumb: 'https://evil.example/t.png' };
  let f = fold([src('alice', [link('a', '', 10, { title: undefined })]), src('mallory', [spoof, vote('a', '', 1, 50, { title: 'Spoof' })])]);
  let [a] = view(f, [], { self: 'me' });
  assert.deepEqual([a.title, a.desc, a.thumb, a.titleBy], [U('a'), undefined, undefined, undefined]);
  f = fold([src('alice', [link('a', '', 10, { title: undefined }), meta('a', 'Alice meta', 11)]), src('mallory', [spoof])]);
  [a] = view(f, [], { self: 'me' });
  assert.deepEqual([a.title, a.titleBy], ['Alice meta', 'alice']);
  f = fold([src('alice', [link('a', '', 10, { title: 'Alice' })]), src('me', [save('a', 'drive', 20, { title: 'Mine' })])]);
  [a] = view(f, [], { self: 'me' });
  assert.deepEqual([a.title, a.titleBy], ['Mine', 'me']);
});

test('aliases expand one level; author data unchanged', () => {
  const f = fold([
    src('me', [alias('videogames', 'computers games', 1, 10), alias('games', 'fun', 1, 10)]),
    src('alice', [link('a', 'videogames', 10)]),
  ]);
  const expand = aliasResolver(f, 'me', []);
  assert.deepEqual(expand('videogames'), ['videogames', 'computers', 'games']);
  assert.deepEqual(urls(view(f, ['computers', 'games'], { expand })), [U('a')]);
  assert.deepEqual(urls(view(f, ['videogames'], { expand })), [U('a')]);
  assert.deepEqual(view(f, ['fun'], { expand }), []);
  assert.equal(liveEntries(f, U('a'))[0].rec.tags, 'videogames');
});

test('alias resolution order: own, then vocabularies in order, then raw', () => {
  const f = fold([
    src('me', [alias('rust', 'games', -1, 10), alias('vidya', 'games', 0, 10)]),
    src('vocab1', [alias('vidya', 'videogames', 1, 5), alias('rust', 'programming', 1, 5)]),
    src('vocab2', [alias('vidya', 'games', 1, 50), alias('tv', 'television', 1, 5)]),
  ]);
  const expand = aliasResolver(f, 'me', ['vocab1', 'vocab2']);
  assert.deepEqual(expand('rust'), ['rust']);
  assert.deepEqual(expand('vidya'), ['vidya', 'videogames']);
  assert.deepEqual(expand('tv'), ['tv', 'television']);
  assert.deepEqual(expand('other'), ['other']);
});

test('within one vocabulary the newest alias for a tag wins', () => {
  const f = fold([src('vocab', [alias('vidya', 'games', 1, 10), alias('vidya', 'videogames', 1, 20)])]);
  assert.deepEqual(aliasResolver(f, 'me', ['vocab'])('vidya'), ['vidya', 'videogames']);
});

test('alias suggestions: adopters among follows and co-tagged URLs', () => {
  const recsA = ['1', '2', '3', '4'].map(p => link(p, 'vidya', 10));
  const recsB = ['1', '2', '3', '4'].map(p => link(p, 'games', 10));
  const f = fold([
    src('alice', recsA), src('bob', recsB),
    src('carol', [alias('vidya', 'games', 1, 10)]), src('dave', [alias('vidya', 'games', 1, 10)]),
    src('erin', [alias('vidya', 'games', -1, 10)]),
  ]);
  const s = suggestAliases(f, 'me', ['alice', 'bob', 'carol', 'dave', 'erin']);
  const top = s[0];
  assert.deepEqual([top.from, top.to, top.adopters, top.sharedUrls, top.fromUrls], ['vidya', 'games', ['carol', 'dave'], 4, 4]);
  assert.ok(s.some(x => x.from === 'games' && x.to === 'vidya' && x.adopters.length === 0));
  const decided = fold([src('me', [alias('vidya', 'games', -1, 1)]), src('alice', recsA), src('bob', recsB), src('carol', [alias('vidya', 'games', 1, 10)])]);
  assert.ok(!suggestAliases(decided, 'me', ['carol']).some(x => x.from === 'vidya'));
});

test('tags one author uses together are not suggested as aliases', () => {
  const recs = ['1', '2', '3', '4'].map(p => link(p, 'games retro', 10));
  const f = fold([src('alice', recs), src('bob', recs.map(r => ({ ...r })))]);
  assert.deepEqual(suggestAliases(f, 'me', ['alice', 'bob']), []);
});

test('a later link record is an edit: absent fields stay, empty clears, applied in time order whatever the input order', () => {
  const add = link('a', 'games retro', 10, { title: 'Old', desc: 'first notes', thumb: 'https://img.example/a.png' });
  const e1: typeof add = { type: 'link', id: 'edit000001', url: U('a'), ts: 20, title: 'New' };
  const e2: typeof add = { type: 'link', id: 'edit000002', url: U('a'), ts: 30, desc: '', tags: 'games' };
  for (const order of [[add, e1, e2], [e2, e1, add], [e1, e2, add]]) {
    const [e] = liveEntries(fold([src('alice', order)]), U('a'));
    assert.deepEqual([e.rec.title, e.rec.desc, e.rec.tags, e.rec.thumb, e.rec.ts], ['New', '', 'games', 'https://img.example/a.png', 10]);
  }
});

test('a delete ends the link; adding it again starts fresh; another author cannot delete it', () => {
  const add = link('a', 'games', 10, { desc: 'notes' });
  const gone = fold([src('alice', [add, del('a', 20)])]);
  assert.equal(liveEntries(gone, U('a')).length, 0);
  const back = fold([src('alice', [add, del('a', 20), link('a', 'retro', 30, { title: undefined })])]);
  const [e] = liveEntries(back, U('a'));
  assert.deepEqual([e.rec.tags, e.rec.desc, e.rec.ts], ['retro', undefined, 30]);
  const other = fold([src('alice', [add]), src('bob', [del('a', 20)])]);
  assert.deepEqual(liveEntries(other, U('a')).map(x => x.author), ['alice']);
});
