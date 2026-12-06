import { matchesTagFilters } from '../filter';
import type { Link } from '../links';
import { RATE } from './backend/rate';
import { aliasResolver, noExpand, type Expand } from './core/aliases';
import type { Folded } from './core/fold';
import { LIMITS, normUrl, splitTags, type SaveRec, type Vote } from './core/records';
import { scoreOf, view } from './core/score';
import type { FollowTarget } from './core/share';
import type { SourceStatus, SyncStatus } from './sync';
import { SELF } from './sync';

export const BASE = '';

/** Path that is the settings page (profile and follows) rather than a tag filter. */
export const SETTINGS_PATH = '_settings';

/** This site's TAGS.md as an alias vocabulary. */
export const VOCAB_PATH = 'vocab/trove.jsonl.gz';

/** Why the archive view still shows a link the live view lacks. */
export type Gone = 'deleted' | 'vanished' | 'dropped';

export interface NetLink extends Link {
  holders: string[];
  /** brought in by an upvote alone */
  upvoters: string[];
  /** score per active tag, shown when the filter has more than one */
  tagScores: [string, number][];
  mine: boolean;
  /** the title, when it came from the owner or a holder: all an own vote or save may copy */
  copyTitle?: string;
  gone?: Gone;
}

/** The site's built-in linkset (plugin, help, import), followed by every visitor. */
export const SITE_LINKS = '_site.jsonl';

/** `/games/-retro/` -> `/games/-retro`, '' at the root. */
export function appPath(pathname: string): string {
  const rest = pathname.startsWith(BASE) ? pathname.slice(BASE.length) : pathname;
  return rest.replace(/\/index\.html$/, '').replace(/\/+$/, '');
}

/** source -> the name it publishes in its profile */
export function profileNames(f: Folded): Map<string, string> {
  const out = new Map<string, string>();
  for (const [author, fields] of f.profiles) {
    const name = fields.get('name')?.value;
    if (name && author !== SELF) out.set(author, name);
  }
  return out;
}

/** Short name for a source in "via X": the owner's nickname for it, or the name it publishes, else one made from its ID. */
export function sourceLabel(id: string, names?: ReadonlyMap<string, string>): string {
  if (id === SELF) return 'you';
  const nick = names?.get(id);
  if (nick) return nick;
  if (id.startsWith('url:')) {
    try { return new URL(id.slice(4)).hostname.replace(/^www\./, ''); } catch { /* fall through */ }
  }
  if (id.startsWith('drive:')) {
    const f = id.slice(6);
    return f.length > 20 ? `${f.slice(0, 8)}…` : f;
  }
  if (id.startsWith('nc:')) {
    try { return new URL(id.slice(3)).hostname; } catch { /* fall through */ }
  }
  return id;
}

/** The settings page's word for a source's storage. */
export function kindLabel(t: FollowTarget): string {
  const kind = t.kind === 'url' ? 'web' : `${t.kind === 'nc' ? 'Nextcloud' : 'Drive'}${t.key ? ', encrypted' : ''}`;
  return t.vocab ? `${kind}, vocabulary` : kind;
}

/** Tags a vote applies to: every included filter tag, or '' (the URL in general) at the root. */
export const voteTags = (filter: readonly string[]): string[] => {
  const inc = filter.filter(t => !t.startsWith('-'));
  return inc.length ? inc : [''];
};

/** Followed sources marked as vocabularies, in follow order: the aliases the owner applies after their own. */
export const vocabSources = (follows: readonly { source: string; target: FollowTarget }[]): string[] =>
  follows.filter(f => f.target.vocab).map(f => f.source);

/** Own aliases, then followed vocabularies, then raw. */
export const expandFor = (f: Folded, follows: readonly { source: string; target: FollowTarget }[]): Expand =>
  aliasResolver(f, SELF, vocabSources(follows));

export interface NetOptions { expand?: Expand; names?: ReadonlyMap<string, string> }

/** Scored, filtered links as the shared filter/sort/render code expects them. */
export function netLinks(f: Folded, filter: readonly string[], o: NetOptions = {}): NetLink[] {
  const inc = filter.filter(t => !t.startsWith('-'));
  const exc = filter.filter(t => t.startsWith('-'));
  const tags = voteTags(filter);
  const expand = o.expand ?? noExpand;
  return view(f, inc, { self: SELF, expand }).map((s): NetLink => {
    const link: NetLink = {
      url: s.url,
      added: new Date(s.ts).toISOString(),
      title: s.title,
      tags: s.tags.join(' '),
      sources: [...s.holders, ...s.via],
      via: [...s.holders, ...s.via].filter(a => a !== SELF).map(a => sourceLabel(a, o.names)).join(', '),
      score: s.score,
      holders: s.holders,
      upvoters: s.via,
      tagScores: tags.length > 1 ? tags.map(t => [t, scoreOf(f, s.url, t, expand).score]) : [],
      mine: s.holders.includes(SELF),
    };
    if (s.titleBy === SELF || (s.titleBy && s.holders.includes(s.titleBy))) link.copyTitle = s.title;
    if (s.desc) link.notes = s.desc;
    if (s.thumb) link.thumbnail = s.thumb;
    return link;
  }).filter(l => matchesTagFilters(l, exc));
}

/** The owner's explicit votes on `url` for each tag; 0 where none. */
export function myVotes(f: Folded, url: string, tags: readonly string[]): Vote[] {
  const mine = f.votes.get(url)?.get(SELF);
  return tags.map(t => mine?.get(t)?.v ?? 0);
}

/** Pressing up (1) or down (-1): set it, or withdraw it when every tag already has it. */
export const nextVote = (current: readonly Vote[], dir: 1 | -1): Vote => (current.every(v => v === dir) ? 0 : dir);

/** url -> the owner's vote, for the shared visible/hidden split. */
export function ratingsOf(f: Folded, links: readonly NetLink[], tags: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of links) {
    const v = myVotes(f, l.url, tags);
    out[l.url] = v.includes(-1) ? -1 : v.includes(1) ? 1 : 0;
  }
  return out;
}

/** What a save may publish about its source: a Drive folder ID or a Nextcloud share token is a read key, and a URL's path may be too. */
export function publicVia(source: string): string {
  if (source.startsWith('url:')) {
    try { return `url:${new URL(source.slice(4)).origin}`; } catch { /* fall through */ }
  }
  return source.startsWith('drive:') ? 'drive' : source.startsWith('nc:') ? 'nextcloud' : 'follow';
}

/** A followed link copied into the owner's trove, crediting the kind of source that holds it but never its key. */
export function saveFields(l: NetLink): Omit<SaveRec, 'type' | 'id' | 'ts'> | null {
  const from = [...l.holders, ...l.upvoters].find(a => a !== SELF);
  if (l.mine || !from) return null;
  const out: Omit<SaveRec, 'type' | 'id' | 'ts'> = { url: l.url, via: publicVia(from) };
  if (l.copyTitle) out.title = l.copyTitle;
  if (l.tags) out.tags = l.tags;
  return out;
}

/** trove.saul.pw's localStorage `trove_ratings` as general (tag '') votes; bad entries dropped. */
export function ratingsToVotes(raw: string | null): { url: string; v: Vote }[] {
  let obj: unknown;
  try { obj = JSON.parse(raw ?? '{}'); } catch { return []; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const out: { url: string; v: Vote }[] = [];
  for (const [k, n] of Object.entries(obj)) {
    const url = normUrl(k);
    if (url && typeof n === 'number' && n !== 0) out.push({ url, v: n > 0 ? 1 : -1 });
  }
  return out;
}

/** Tags on live links for autocomplete: the owner's first, then followed sources', each most used first. */
export function tagsInUse(f: Folded, max = 2000): string[] {
  const mine = new Map<string, number>();
  const theirs = new Map<string, number>();
  for (const byAuthor of f.entries.values()) {
    for (const e of byAuthor.values()) {
      if (e.deleted) continue;
      const n = e.author === SELF ? mine : theirs;
      for (const t of splitTags(e.rec.tags)) n.set(t, (n.get(t) ?? 0) + 1);
    }
  }
  const ranked = (n: Map<string, number>) => [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  return [...new Set([...ranked(mine), ...ranked(theirs)])].slice(0, max);
}

/** Tags in use, most used first, for autocomplete. */
export function tagNames(links: readonly { tags?: string }[]): string[] {
  const n = new Map<string, number>();
  for (const l of links) for (const t of (l.tags ?? '').split(' ')) if (t) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

export function ago(ms: number, now: number): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function sourceLine(s: SourceStatus, now: number): string {
  const parts = [s.checking ? 'checking…' : `synced ${ago(s.listedAt, now)}`, `${s.have}/${s.files} files`];
  if (s.vanished) parts.push('folder gone (deleted or unshared); its links stay in the archive view');
  if (s.queued) parts.push(`${s.queued} queued`);
  if (s.unreadable) parts.push(`${s.unreadable} unreadable (wrong or missing key?)`);
  if (s.rejected) parts.push(`${s.rejected} records rejected`);
  return parts.join(' · ');
}

/** Cold-start progress across all sources, or null when nothing is waiting. */
export function progress(st: SyncStatus): { have: number; files: number; label: string } | null {
  let have = 0;
  let files = 0;
  let driveLeft = 0;
  for (const s of st.sources) {
    have += s.have;
    files += s.files;
    if (s.target.kind === 'drive') driveLeft += s.files - s.have;
  }
  const listing = st.sources.filter(s => !s.listedAt).length;
  if (have >= files && !listing) return null;
  const parts = [`${have} of ${files} files`];
  if (listing) parts.push(`${listing} source${listing === 1 ? '' : 's'} not listed yet`);
  const windows = Math.ceil(driveLeft / RATE.keyPerWindow) - 1;
  if (windows > 0) parts.push(`about ${Math.round(windows * RATE.windowMs / 60_000)} min left`);
  return { have, files, label: parts.join(', ') };
}

/** `?url=&title=&tags=&notes=` for /submit; null when the URL isn't an http(s) link. */
export function addParams(search: string): { url: string; title: string; tags: string; notes: string } | null {
  const q = new URLSearchParams(search);
  const url = normUrl(q.get('url') ?? '');
  const tags = (q.get('tags') ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  return url ? { url, title: (q.get('title') ?? '').slice(0, LIMITS.title), tags, notes: (q.get('notes') ?? '').slice(0, LIMITS.desc) } : null;
}
