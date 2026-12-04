import type { Folded } from './fold';
import { splitTags } from './records';

/** tag -> the tags it counts as, itself first.  One level: targets are never expanded again. */
export type Expand = (tag: string) => string[];

export const noExpand: Expand = tag => [tag];

/** Own aliases, then vocabularies in order, then raw: +1 expands, -1 stops at raw, 0 falls through. */
export function aliasResolver(f: Folded, self: string, vocabularies: readonly string[]): Expand {
  const order = [self, ...vocabularies.filter(v => v !== self)];
  const cache = new Map<string, string[]>();
  return tag => {
    let hit = cache.get(tag);
    if (hit) return hit;
    hit = [tag];
    for (const author of order) {
      const a = f.aliases.get(author)?.get(tag);
      if (!a || a.v === 0) continue;
      if (a.v === 1) hit = [tag, ...splitTags(a.to)];
      break;
    }
    cache.set(tag, hit);
    return hit;
  };
}

export interface AliasSuggestion {
  from: string;
  to: string;
  /** follows whose current alias maps from -> to */
  adopters: string[];
  /** URLs where one author uses `from` and another uses `to`, minus URLs where one author uses both */
  sharedUrls: number;
  /** URLs carrying `from` from anyone */
  fromUrls: number;
}

export interface SuggestOptions { minShared?: number; minRatio?: number; maxTagsPerUrl?: number }

/** Candidate aliases from follows' adoptions and co-tagged URLs, skipping any `from` self already decided. */
export function suggestAliases(f: Folded, self: string, follows: readonly string[], opts: SuggestOptions = {}): AliasSuggestion[] {
  const { minShared = 3, minRatio = 0.5, maxTagsPerUrl = 40 } = opts;
  const decided = f.aliases.get(self) ?? new Map();
  const found = new Map<string, AliasSuggestion>();
  const get = (from: string, to: string): AliasSuggestion => {
    const k = `${from} ${to}`;
    let s = found.get(k);
    if (!s) found.set(k, (s = { from, to, adopters: [], sharedUrls: 0, fromUrls: 0 }));
    return s;
  };

  for (const author of follows) {
    for (const a of f.aliases.get(author)?.values() ?? []) {
      if (a.v !== 1 || decided.has(a.from)) continue;
      for (const to of splitTags(a.to)) get(a.from, to).adopters.push(author);
    }
  }

  const fromUrls = new Map<string, number>();
  const together = new Map<string, number>();
  for (const byAuthor of f.entries.values()) {
    const users = new Map<string, Set<string>>();
    for (const e of byAuthor.values()) {
      if (e.deleted) continue;
      for (const t of splitTags(e.rec.tags)) {
        let s = users.get(t);
        if (!s) { if (users.size >= maxTagsPerUrl) continue; users.set(t, (s = new Set())); }
        s.add(e.author);
      }
    }
    for (const x of users.keys()) fromUrls.set(x, (fromUrls.get(x) ?? 0) + 1);
    for (const [x, xs] of users) {
      if (decided.has(x)) continue;
      for (const [y, ys] of users) {
        if (x === y) continue;
        if (![...xs].some(a => ys.has(a))) get(x, y).sharedUrls++;
        else together.set(`${x} ${y}`, (together.get(`${x} ${y}`) ?? 0) + 1);
      }
    }
  }

  const out: AliasSuggestion[] = [];
  for (const [k, s] of found) {
    s.fromUrls = fromUrls.get(s.from) ?? 0;
    s.sharedUrls = Math.max(0, s.sharedUrls - (together.get(k) ?? 0));
    const coTagged = s.sharedUrls >= minShared && s.sharedUrls >= minRatio * s.fromUrls;
    if (s.adopters.length || coTagged) out.push(s);
  }
  return out.sort((a, b) => b.adopters.length - a.adopters.length || b.sharedUrls - a.sharedUrls || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}
