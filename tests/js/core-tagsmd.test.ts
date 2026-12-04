import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tagsMdToAliases } from '../../src/net/core/tagsmd';

const T = Date.UTC(2026, 11, 1);

const MD = `# Tag Strategy

| Tag | Description |
|-----|-------------|
| games | not an alias: wrong section |

## Aliases

Prose between the heading and the table.

| Tag | Also shows under |
|-----|------------------|
| open-source | oss |
| \`Boardgame\` | board  game |
| vidya | games vidya |
| bad/tag | x |
| empty |  |
| open-source | dev |
| self | self |

## Tag list

| Tag | Description |
|-----|-------------|
| rec | recommended |
`;

test('TAGS.md: the Aliases table becomes +1 alias records; other tables are ignored', async () => {
  const { records, errors } = await tagsMdToAliases(MD, T);
  assert.deepEqual(records.map(r => [r.from, r.to, r.v, r.ts]), [
    ['open-source', 'oss', 1, T],
    ['boardgame', 'board game', 1, T],
    ['vidya', 'games', 1, T],
  ]);
  assert.deepEqual(errors.map(e => e.replace(/:.*?: /, ': ')), [
    'TAGS.md: not a tag and a tag list: | bad/tag | x |',
    'TAGS.md: not a tag and a tag list: | empty |  |',
    'TAGS.md: open-source is aliased twice; keeping the first',
    'TAGS.md: to',
  ]);
  assert.match(errors[0], /^TAGS\.md:16: /);
});

test('TAGS.md: op IDs depend only on the alias, so an unchanged table rebuilds identically', async () => {
  const [a, b] = [await tagsMdToAliases(MD, T), await tagsMdToAliases(MD, T + 1)];
  assert.deepEqual(a.records.map(r => r.id), b.records.map(r => r.id));
  assert.equal(new Set(a.records.map(r => r.id)).size, a.records.length);
  const edited = await tagsMdToAliases(MD.replace('| open-source | oss |', '| open-source | oss free |'), T);
  assert.notEqual(edited.records[0].id, a.records[0].id);
});

test('the repo\'s TAGS.md converts without errors', async () => {
  const { records, errors } = await tagsMdToAliases(readFileSync('TAGS.md', 'utf8'), T);
  assert.deepEqual(errors, []);
  assert.ok(records.length > 0);
});
