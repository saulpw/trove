import { noExpand, type Expand } from './aliases';
import { later, type Entry, type Folded } from './fold';
import { splitTags, type Rec, type Vote, type VoteRec } from './records';

export interface Tally { score: number; up: number; down: number }

export interface ScoredLink extends Tally {
  url: string;
  title: string;
  /** whose record the title came from; absent when it is the URL */
  titleBy?: string;
  desc?: string;
  thumb?: string;
  /** expanded tags from live entries plus tags someone upvoted */
  tags: string[];
  /** authors whose live link or save carries the URL */
  holders: string[];
  /** authors who brought the URL in by upvote alone */
  via: string[];
  /** newest ts among live entries and upvotes */
  ts: number;
}

export interface ViewOptions { expand?: Expand; self?: string }

type TagsOf = (tags: string | undefined) => Set<string>;

function tagsOf(expand: Expand): TagsOf {
  const cache = new Map<string, Set<string>>();
  return tags => {
    const k = tags ?? '';
    let out = cache.get(k);
    if (!out) {
      out = new Set();
      for (const t of splitTags(k)) for (const x of expand(t)) out.add(x);
      cache.set(k, out);
    }
    return out;
  };
}

/** Explicit latest vote, else +1 when the author's live entry has the tag ('' = the URL), else 0. */
function authorVote(entryTags: Set<string> | undefined, votes: Map<string, VoteRec> | undefined, tag: string): Vote {
  const v = votes?.get(tag);
  if (v) return v.v;
  return entryTags && (tag === '' || entryTags.has(tag)) ? 1 : 0;
}

interface UrlState {
  live: Entry[];
  entryTags: Map<string, Set<string>>;
  votes: Map<string, Map<string, VoteRec>>;
}

function urlState(f: Folded, url: string, tags: TagsOf): UrlState {
  const live: Entry[] = [];
  const entryTags = new Map<string, Set<string>>();
  for (const e of f.entries.get(url)?.values() ?? []) {
    if (e.deleted) continue;
    live.push(e);
    entryTags.set(e.author, tags(e.rec.tags));
  }
  return { live, entryTags, votes: f.votes.get(url) ?? new Map() };
}

function tally(s: UrlState, tag: string): Tally {
  const t: Tally = { score: 0, up: 0, down: 0 };
  const count = (v: Vote) => { if (v === 1) t.up++; else if (v === -1) t.down++; };
  for (const [a, tags] of s.entryTags) count(authorVote(tags, s.votes.get(a), tag));
  for (const [a, votes] of s.votes) if (!s.entryTags.has(a)) count(authorVote(undefined, votes, tag));
  t.score = t.up - t.down;
  return t;
}

/** Score of (url, tag) over every author in the fold, one vote each. */
export function scoreOf(f: Folded, url: string, tag: string, expand: Expand = noExpand): Tally {
  return tally(urlState(f, url, tagsOf(expand)), tag);
}

const newest = <R extends Rec>(recs: Iterable<R>, has: (r: R) => unknown): R | undefined => {
  let best: R | undefined;
  for (const r of recs) if (has(r) && (!best || later(r, best))) best = r;
  return best;
};

type Field = 'title' | 'desc' | 'thumb';
interface Shown { value: string; by: string }

const fieldOf = (r: Rec | undefined, k: Field): string | undefined => (r as Partial<Record<Field, string>> | undefined)?.[k];

/** One display field by trust: own records, holders' entries (earliest first), holders' meta, then vote titles (others' only when nobody holds the URL). */
function shown(f: Folded, url: string, s: UrlState, self: string | undefined, k: Field): Shown | undefined {
  const metas = f.meta.get(url);
  if (self !== undefined) {
    const own = newest([s.live.find(e => e.author === self)?.rec, metas?.get(self)].filter(r => r !== undefined), r => fieldOf(r, k));
    if (own) return { value: fieldOf(own, k)!, by: self };
  }
  const holders = s.live.filter(e => e.author !== self).sort((a, b) => a.rec.ts - b.rec.ts || (a.author < b.author ? -1 : 1));
  for (const recOf of [(e: Entry) => e.rec, (e: Entry) => metas?.get(e.author)]) {
    for (const e of holders) {
      const value = fieldOf(recOf(e), k);
      if (value) return { value, by: e.author };
    }
  }
  if (k !== 'title') return undefined;
  const mine = self === undefined ? undefined : newest(s.votes.get(self)?.values() ?? [], r => r.title);
  if (mine) return { value: mine.title!, by: self! };
  if (s.live.length) return undefined;
  let best: { v: VoteRec; by: string } | undefined;
  for (const [by, byTag] of s.votes) for (const v of byTag.values()) if (by !== self && v.title && (!best || later(v, best.v))) best = { v, by };
  return best && { value: best.v.title!, by: best.by };
}

/** All filter tags must match ([] = root, tag ''); a URL needs a live holder or an upvote to appear. */
export function view(f: Folded, filter: readonly string[], opts: ViewOptions = {}): ScoredLink[] {
  const tagSets = tagsOf(opts.expand ?? noExpand);
  const tags = filter.length ? filter : [''];
  const urls = new Set([...f.entries.keys(), ...f.votes.keys()]);
  const out: ScoredLink[] = [];

  for (const url of urls) {
    const s = urlState(f, url, tagSets);
    const linkTags = new Set<string>();
    for (const ts of s.entryTags.values()) for (const t of ts) linkTags.add(t);
    const via: string[] = [];
    let ts = 0;
    for (const [author, byTag] of s.votes) {
      let up = false;
      for (const v of byTag.values()) {
        if (v.v !== 1) continue;
        up = true;
        if (v.tag) linkTags.add(v.tag);
        ts = Math.max(ts, v.ts);
      }
      if (up && !s.entryTags.has(author)) via.push(author);
    }
    if (!s.live.length && !via.length) continue;
    if (filter.some(t => !linkTags.has(t))) continue;

    const t: Tally = { score: 0, up: 0, down: 0 };
    for (const tag of tags) {
      const x = tally(s, tag);
      t.score += x.score; t.up += x.up; t.down += x.down;
    }
    for (const e of s.live) ts = Math.max(ts, e.rec.ts);

    const title = shown(f, url, s, opts.self, 'title');
    const link: ScoredLink = {
      url, title: title?.value ?? url, ...t, ts,
      tags: [...linkTags].sort(),
      holders: s.live.map(e => e.author).sort(),
      via: via.sort(),
    };
    if (title) link.titleBy = title.by;
    const desc = shown(f, url, s, opts.self, 'desc');
    if (desc) link.desc = desc.value;
    const thumb = shown(f, url, s, opts.self, 'thumb');
    if (thumb) link.thumb = thumb.value;
    out.push(link);
  }
  return out.sort((a, b) => b.score - a.score || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}
