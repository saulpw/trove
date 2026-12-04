import { fold, liveEntries, type Folded, type SourceOps } from './core/fold';
import type { Rec } from './core/records';
import { netLinks, type Gone, type NetLink, type NetOptions } from './model';
import { recordKey } from './own';
import { SELF, type SourceDump } from './sync';

/** Archived records the engine's own do not supersede; on a timestamp tie (a plain-URL edit keeps `added`) the engine's win. */
function unsuperseded(held: readonly Rec[], archived: readonly Rec[]): Rec[] {
  const latest = new Map<string, number>();
  for (const r of held) latest.set(recordKey(r), Math.max(latest.get(recordKey(r)) ?? -1, r.ts));
  return archived.filter(r => r.ts > (latest.get(recordKey(r)) ?? -1));
}

/** Everything ever seen: every followed source (vanished ones too), archived records the engine dropped, and own records. */
export function archiveFold(dump: readonly SourceDump[], extras: ReadonlyMap<string, readonly Rec[]>, own?: readonly Rec[]): Folded {
  const sources: SourceOps[] = dump.map(d => ({ author: d.id, source: d.id, records: d.records }));
  for (const d of dump) {
    const recs = unsuperseded(d.records, extras.get(d.id) ?? []);
    if (recs.length) sources.push({ author: d.id, source: `archive:${d.id}`, records: recs });
  }
  if (own) sources.push({ author: SELF, source: SELF, records: own });
  return fold(sources);
}

const upvoted = (f: Folded, url: string): boolean =>
  [...f.votes.get(url)?.values() ?? []].some(byTag => [...byTag.values()].some(v => v.v === 1));

/** The archive view: every link `archive` holds, deleted ones revived, each one `live` lacks marked with why. */
export function archiveLinks(archive: Folded, live: Folded, vanished: ReadonlySet<string>, filter: readonly string[], o: NetOptions = {}): NetLink[] {
  const revived: Folded = {
    ...archive,
    entries: new Map([...archive.entries].map(([url, byA]) => [url, new Map([...byA].map(([a, e]) => [a, { ...e, deleted: false }]))])),
  };
  return netLinks(revived, filter, o).map(l => {
    if (liveEntries(live, l.url).length || upvoted(live, l.url)) return l;
    const entries = [...archive.entries.get(l.url)?.values() ?? []];
    const authors = [...entries.map(e => e.author), ...archive.votes.get(l.url)?.keys() ?? []];
    const gone: Gone = entries.some(e => e.deleted) ? 'deleted' : authors.some(a => vanished.has(a)) ? 'vanished' : 'dropped';
    return { ...l, gone };
  });
}
