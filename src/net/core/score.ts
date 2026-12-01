import { noExpand, type Expand } from './aliases';
import { later, type Entry, type Folded } from './fold';
import { splitTags, type LinkRec, type Rec, type Vote, type VoteRec } from './records';

export interface Tally { score: number; up: number; down: number }

export interface ScoredLink extends Tally {
  url: string;
  title: string;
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
  myVote?: Vote;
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

    const recs = s.live.map(e => e.rec);
    const metas = [...(f.meta.get(url)?.values() ?? [])];
    const title = newest(recs, r => r.title)?.title ?? newest(metas, r => r.title)?.title
      ?? newest([...s.votes.values()].flatMap(m => [...m.values()]), r => r.title)?.title ?? url;
    const link: ScoredLink = {
      url, title, ...t, ts,
      tags: [...linkTags].sort(),
      holders: s.live.map(e => e.author).sort(),
      via: via.sort(),
    };
    const links = recs.filter((r): r is LinkRec => r.type === 'link');
    const desc = newest(links, r => r.desc)?.desc ?? newest(metas, r => r.desc)?.desc;
    if (desc) link.desc = desc;
    const thumb = newest(links, r => r.thumb)?.thumb ?? newest(metas, r => r.thumb)?.thumb;
    if (thumb) link.thumb = thumb;
    const mine = opts.self === undefined ? undefined : s.votes.get(opts.self)?.get(tags[0]);
    if (mine) link.myVote = mine.v;
    out.push(link);
  }
  return out.sort((a, b) => b.score - a.score || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}
