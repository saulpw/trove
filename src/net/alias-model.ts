import { aliasResolver, suggestAliases, type AliasSuggestion, type Expand } from './core/aliases';
import type { Folded } from './core/fold';
import { normTags, splitTags, type AliasRec } from './core/records';
import type { FollowTarget } from './core/share';
import { sourceLabel, vocabSources } from './model';
import { SELF } from './sync';

type FollowsList = readonly { source: string; target: FollowTarget }[];

export interface Candidate { tag: string; checked: boolean; why: string }

/** One tag's alias decision as the panel shows it. */
export interface AliasGroup {
  from: string;
  /** what the tag does now, in words */
  state: string;
  /** the owner's latest alias for `from`, any v */
  mine?: AliasRec;
  candidates: Candidate[];
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

function evidence(s: AliasSuggestion, names: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  if (s.adopters.length) {
    const who = s.adopters.slice(0, 3).map(a => sourceLabel(a, names));
    if (s.adopters.length > 3) who.push(`${s.adopters.length - 3} more`);
    parts.push(`${who.join(', ')} ${plural(s.adopters.length, 'maps', 'map')} it`);
  }
  if (s.sharedUrls) parts.push(`${s.sharedUrls} of ${s.fromUrls} ${plural(s.fromUrls, 'link', 'links')} co-tagged`);
  return parts.join('; ');
}

interface Ctx { f: Folded; names: ReadonlyMap<string, string>; order: string[]; expand: Expand }

function ctxOf(f: Folded, follows: FollowsList, names: ReadonlyMap<string, string>): Ctx {
  const vocabs = vocabSources(follows);
  return { f, names, order: [SELF, ...vocabs.filter(v => v !== SELF)], expand: aliasResolver(f, SELF, vocabs) };
}

/** What `from` does now, naming whichever of own aliases and vocabularies decides it, as the resolver walks them. */
function stateOf(c: Ctx, from: string): string {
  for (const author of c.order) {
    const a = c.f.aliases.get(author)?.get(from);
    if (!a || a.v === 0) continue;
    const who = author === SELF ? (a.v === 1 ? 'your alias' : 'your choice') : `vocabulary ${sourceLabel(author, c.names)}`;
    return a.v === -1 ? `kept as itself (${who})` : `also shows under ${splitTags(a.to).join(', ')} (${who})`;
  }
  return 'shows as itself';
}

function group(c: Ctx, from: string, sugg: readonly AliasSuggestion[]): AliasGroup {
  const cands = new Map<string, Candidate>();
  for (const tag of c.expand(from).slice(1)) cands.set(tag, { tag, checked: true, why: '' });
  for (const s of sugg) if (s.from === from && !cands.has(s.to)) cands.set(s.to, { tag: s.to, checked: false, why: evidence(s, c.names) });
  const g: AliasGroup = { from, state: stateOf(c, from), candidates: [...cands.values()] };
  const mine = c.f.aliases.get(SELF)?.get(from);
  if (mine) g.mine = mine;
  return g;
}

const suggestions = (f: Folded, follows: FollowsList): AliasSuggestion[] => suggestAliases(f, SELF, follows.map(x => x.source));

/** Suggestions from follows not already in effect, one group per tag, best evidence first. */
export function suggestionGroups(f: Folded, follows: FollowsList, names: ReadonlyMap<string, string>, max = 50): AliasGroup[] {
  const c = ctxOf(f, follows, names);
  const sugg = suggestions(f, follows).filter(s => !c.expand(s.from).includes(s.to));
  return [...new Set(sugg.map(s => s.from))].slice(0, max).map(from => group(c, from, sugg));
}

/** The owner's own decided aliases (v +1 or -1), alphabetical. */
export function ownGroups(f: Folded, follows: FollowsList, names: ReadonlyMap<string, string>): AliasGroup[] {
  const c = ctxOf(f, follows, names);
  const mine = [...(f.aliases.get(SELF)?.values() ?? [])].filter(a => a.v !== 0).map(a => a.from).sort();
  return mine.map(from => group(c, from, []));
}

/** One tag, as "treat as..." opens it: what it does now plus any suggested targets. */
export function tagGroup(f: Folded, follows: FollowsList, names: ReadonlyMap<string, string>, from: string): AliasGroup {
  return group(ctxOf(f, follows, names), from, suggestions(f, follows).filter(s => s.from === from));
}

/** Checked candidates plus typed tags, minus `from`; null when the typed text holds an invalid tag. */
export function aliasTargets(from: string, checked: readonly string[], typed: string): string[] | null {
  const extra = normTags(typed);
  if (extra === null) return null;
  return [...new Set([...checked, ...splitTags(extra)])].filter(t => t !== from);
}
