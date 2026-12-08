import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold } from '../../src/net/core/fold';
import { scoreOf } from '../../src/net/core/score';
import { aliasTargets, ownGroups, suggestionGroups, tagGroup } from '../../src/net/alias-model';
import { expandFor, netLinks, sourceLabel, tagsInUse, vocabSources } from '../../src/net/model';
import { SELF } from '../../src/net/sync';
import type { FollowTarget } from '../../src/net/core/share';
import { alias, del, link, src, U } from './core-fixtures';

const t0 = Date.UTC(2026, 10, 1);
const A = 'drive:alice-folder-id';
const B = 'drive:bob-folder-id';
const V = 'url:https://trove.example/net/vocab/trove.jsonl.gz';

const follow = (source: string, vocab = false): { source: string; target: FollowTarget } => {
  const target: FollowTarget = source.startsWith('url:') ? { kind: 'url', url: source.slice(4) } : { kind: 'drive', folderId: source.slice(6) };
  if (vocab) target.vocab = true;
  return { source, target };
};

const sample = (own: ReturnType<typeof alias>[] = []) => fold([
  src(A, [link('osm', 'maps free', t0), link('rl', 'roguelike', t0), link('gone', 'maps', t0), del('gone', t0 + 1)], A),
  src(B, [alias('maps', 'geography', 1, t0)], B),
  src(V, [alias('roguelike', 'roguelikes games', 1, t0), alias('maps', 'atlas', 1, t0)], V),
  src(SELF, own, SELF),
]);

const urlsOn = (f: ReturnType<typeof fold>, follows: ReturnType<typeof follow>[], path: string[]) =>
  netLinks(f, path, { expand: expandFor(f, follows) }).map(l => l.url).sort();

test('only follows marked as vocabularies feed the resolver, in follow order', () => {
  assert.deepEqual(vocabSources([follow(A), follow(V, true), follow(B, true)]), [V, B]);
});

test('vocabulary aliases expand filtering and card tags; a plain follow\'s aliases do not', () => {
  const f = sample();
  assert.deepEqual(urlsOn(f, [follow(A), follow(B), follow(V)], ['roguelikes']), []);
  assert.deepEqual(urlsOn(f, [follow(A), follow(B), follow(V, true)], ['roguelikes']), [U('rl')]);
  assert.deepEqual(urlsOn(f, [follow(A), follow(B), follow(V, true)], ['games', '-roguelike']), []);
  assert.deepEqual(urlsOn(f, [follow(A), follow(B), follow(V, true)], ['geography']), [], 'bob is not a vocabulary');
  const [rl] = netLinks(f, ['roguelikes'], { expand: expandFor(f, [follow(V, true)]) });
  assert.equal(rl.tags, 'games roguelike roguelikes');
});

test('own aliases win over vocabularies; own -1 keeps a tag raw; own 0 falls through', () => {
  const follows = [follow(A), follow(V, true)];
  assert.deepEqual(urlsOn(sample([alias('maps', 'geography', 1, t0)]), follows, ['geography']), [U('osm')]);
  assert.deepEqual(urlsOn(sample([alias('maps', 'geography', 1, t0)]), follows, ['atlas']), []);
  assert.deepEqual(urlsOn(sample([alias('maps', 'atlas', -1, t0)]), follows, ['atlas']), []);
  assert.deepEqual(urlsOn(sample([alias('maps', 'atlas', 0, t0)]), follows, ['atlas']), [U('osm')]);
});

test('per-tag scores on multi-tag pages count expanded tags', () => {
  const f = sample();
  const expand = expandFor(f, [follow(V, true)]);
  const [rl] = netLinks(f, ['roguelikes', 'games'], { expand });
  assert.deepEqual(['roguelikes', 'games'].map(t => scoreOf(f, rl.url, t, expand).score), [1, 1]);
});

test('nicknames replace source labels in "via"', () => {
  const f = sample();
  const names = new Map([[A, 'alice']]);
  assert.equal(netLinks(f, ['free'], { names })[0].via, 'alice');
  assert.equal(sourceLabel(A, names), 'alice');
  assert.equal(sourceLabel(SELF, new Map([[SELF, 'me']])), 'you');
  assert.equal(sourceLabel(B, names), 'bob-folder-id');
});

test('suggestions: a follow\'s adoption shows with evidence; ones already in effect are left out', () => {
  const names = new Map([[B, 'bob'], [V, 'vocab']]);
  const plain = suggestionGroups(sample(), [follow(A), follow(B), follow(V)], names);
  assert.deepEqual(plain.map(g => [g.from, g.state, g.candidates.map(c => `${c.tag}:${c.checked}:${c.why}`)]), [
    ['maps', 'shows as itself', ['atlas:false:vocab maps it', 'geography:false:bob maps it']],
    ['roguelike', 'shows as itself', ['games:false:vocab maps it', 'roguelikes:false:vocab maps it']],
  ]);

  const withVocab = suggestionGroups(sample(), [follow(A), follow(B), follow(V, true)], new Map([[B, 'bob']]));
  assert.deepEqual(withVocab.map(g => [g.from, g.state, g.candidates.map(c => `${c.tag}:${c.checked}`)]), [
    ['maps', 'also shows under atlas (vocabulary trove.example)', ['atlas:true', 'geography:false']],
  ]);
});

test('own decisions: listed in the panel, and no longer suggested', () => {
  const f = sample([alias('maps', 'geography', 1, t0), alias('roguelike', 'games', -1, t0), alias('free', 'gratis', 0, t0)]);
  const follows = [follow(A), follow(B), follow(V, true)];
  assert.deepEqual(suggestionGroups(f, follows, new Map()), []);
  assert.deepEqual(ownGroups(f, follows, new Map()).map(g => [g.from, g.state, g.mine?.v]), [
    ['maps', 'also shows under geography (your alias)', 1],
    ['roguelike', 'kept as itself (your choice)', -1],
  ]);
  const one = tagGroup(f, follows, new Map(), 'free');
  assert.equal(one.state, 'shows as itself');
  assert.equal(one.mine?.v, 0);
  assert.deepEqual(one.candidates, []);
});

test('targets from checkboxes and typed text: deduped, self dropped, bad tags refused', () => {
  assert.deepEqual(aliasTargets('vidya', ['games'], 'Games  computers vidya'), ['games', 'computers']);
  assert.deepEqual(aliasTargets('vidya', [], ''), []);
  assert.equal(aliasTargets('vidya', ['games'], 'a/b'), null);
});

test('tags for autocomplete: live links only, the owner\'s first, then follows\', each most used first', () => {
  const f = fold([
    src(A, [link('a', 'games retro', t0), link('b', 'games', t0), link('c', 'dead', t0), del('c', t0 + 1)], A),
    src(SELF, [link('m', 'mine', t0)], SELF),
  ]);
  assert.deepEqual(tagsInUse(f), ['mine', 'games', 'retro']);
  assert.deepEqual(tagsInUse(f, 2), ['mine', 'games']);
});
