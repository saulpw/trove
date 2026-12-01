import './domstub';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Link, parseLinksJsonl, jsonlSource } from '../../src/links';
import { tagFiltersFromPath, matchesTagFilters, searchLinks, splitByRating } from '../../src/filter';
import { renderCards } from '../../src/render';

describe('parseLinksJsonl', () => {
  test('one link per line, blank lines skipped, urls normalized', () => {
    const links = parseLinksJsonl('{"url":"example.com","added":"2026-01-01"}\n\n{"url":"https://b.org","added":""}\n');
    assert.deepEqual(links.map(l => l.url), ['https://example.com', 'https://b.org']);
  });
  test('empty text is no links', () => assert.deepEqual(parseLinksJsonl(''), []));
  test('malformed line throws', () => assert.throws(() => parseLinksJsonl('{"url":')));
});

describe('jsonlSource', () => {
  test('fetches the path and parses it', async () => {
    const realFetch = globalThis.fetch;
    let fetched = '';
    globalThis.fetch = (async (path: string) => {
      fetched = path;
      return { text: async () => '{"url":"a.com","added":""}' };
    }) as any;
    try {
      const links = await jsonlSource('/trove.jsonl')();
      assert.equal(fetched, '/trove.jsonl');
      assert.deepEqual(links.map(l => l.url), ['https://a.com']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('tagFiltersFromPath', () => {
  test('decodes segments and drops index.html', () =>
    assert.deepEqual(tagFiltersFromPath('/games/%5Ekasey/index.html'), ['games', '^kasey']));
});

describe('matchesTagFilters', () => {
  const link: Link = { url: 'u', added: '', tags: 'games retro' };
  test('no filters match everything', () => assert.equal(matchesTagFilters(link, []), true));
  test('every included tag must be present', () => {
    assert.equal(matchesTagFilters(link, ['games', 'retro']), true);
    assert.equal(matchesTagFilters(link, ['games', 'music']), false);
  });
  test('excluded tags must be absent', () => {
    assert.equal(matchesTagFilters(link, ['games', '-music']), true);
    assert.equal(matchesTagFilters(link, ['games', '-retro']), false);
  });
  test('untagged link matches only exclusions', () => {
    assert.equal(matchesTagFilters({ url: 'u', added: '' }, ['-games']), true);
    assert.equal(matchesTagFilters({ url: 'u', added: '' }, ['games']), false);
  });
  test('tags match whole words, not substrings', () =>
    assert.equal(matchesTagFilters(link, ['game']), false));
});

describe('searchLinks', () => {
  const links: Link[] = [
    { url: 'https://a', added: '', title: 'Retro Games', tags: 'games' },
    { url: 'https://b', added: '', title: 'Music', notes: 'a GAME soundtrack' },
    { url: 'https://game.example', added: '', title: 'Other' },
  ];
  test('blank query keeps everything', () => assert.equal(searchLinks(links, '  ').length, 3));
  test('matches title, tags, and notes case-insensitively, not url', () =>
    assert.deepEqual(searchLinks(links, ' Game ').map(l => l.url), ['https://a', 'https://b']));
});

describe('splitByRating', () => {
  const links: Link[] = [
    { url: 'up', added: '' }, { url: 'down', added: '' }, { url: 'unrated', added: '' },
  ];
  test('negative ratings are hidden; zero and unrated stay visible', () => {
    const { visible, hidden } = splitByRating(links, { up: 2, down: -1 });
    assert.deepEqual(visible.map(l => l.url), ['up', 'unrated']);
    assert.deepEqual(hidden.map(l => l.url), ['down']);
  });
});

describe('renderCards', () => {
  const link: Link = { url: 'https://www.example.com/x', added: '', title: 'T <b>', tags: 'b a' };
  test('escapes title, shows domain and sorted tags', () => {
    const html = renderCards([link], {}, false);
    assert.match(html, /T &lt;b&gt;/);
    assert.match(html, /meta-line">example\.com</);
    assert.match(html, /data-tags="a b"/);
  });
  test('rating value and class come from the ratings map', () =>
    assert.match(renderCards([link], { [link.url]: -2 }, false), /rating-value negative">-2</));
  test('edit and delete actions only when signed in', () => {
    assert.doesNotMatch(renderCards([link], {}, false), /card-actions/);
    assert.match(renderCards([link], {}, true), /card-actions/);
  });
  test('provenance fields do not change the card', () =>
    assert.equal(renderCards([{ ...link, via: 'B', sources: ['s'], score: 3 }], {}, false), renderCards([link], {}, false)));
});
