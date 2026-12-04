import type { AliasRec, DeleteRec, LinkRec, MetaRec, ProfileField, ProfileRec, Rec, SaveRec, VoteRec } from './records';

/** Records read from one source.  `author` is who wrote them; one author may publish several sources. */
export interface SourceOps { author: string; source: string; records: readonly Rec[] }

export interface Entry {
  author: string;
  source: string;
  url: string;
  /** the author's link or save with later edits applied; ts is when it was first added */
  rec: LinkRec | SaveRec;
  deleted: boolean;
}

export interface Folded {
  /** url -> author -> merged link or save, with deleted set when a later delete covers it */
  entries: Map<string, Map<string, Entry>>;
  /** url -> author -> tag -> latest vote (v 0 kept: it withdraws an implied vote) */
  votes: Map<string, Map<string, Map<string, VoteRec>>>;
  /** author -> from -> latest alias */
  aliases: Map<string, Map<string, AliasRec>>;
  /** url -> author -> latest meta */
  meta: Map<string, Map<string, MetaRec>>;
  /** author -> field -> latest profile record */
  profiles: Map<string, Map<ProfileField, ProfileRec>>;
  authors: Set<string>;
}

/** Total order: later ts, then larger op id, then larger JSON, so folding is independent of input order. */
export function later(a: Rec, b: Rec): boolean {
  if (a === b) return false;
  if (a.ts !== b.ts) return a.ts > b.ts;
  if (a.id !== b.id) return a.id > b.id;
  return JSON.stringify(a) > JSON.stringify(b);
}

function sub<K, K2, V>(m: Map<K, Map<K2, V>>, k: K): Map<K2, V> {
  let v = m.get(k);
  if (v === undefined) m.set(k, (v = new Map()));
  return v;
}

const putLatest = <K, R extends Rec>(m: Map<K, R>, k: K, rec: R): void => {
  const cur = m.get(k);
  if (!cur || later(rec, cur)) m.set(k, rec);
};

interface Sourced { rec: Rec; source: string }
export type Presence = LinkRec | SaveRec | DeleteRec;
interface Slot { recs: Presence[]; source: string; newest: Presence }

const EDITABLE = ['title', 'desc', 'thumb', 'tags'] as const;

/** Each later record overlays the fields it has onto the first. */
export function mergeEdits(run: readonly (LinkRec | SaveRec)[]): LinkRec | SaveRec {
  const out: Record<string, unknown> = { ...run[0] };
  for (const r of run.slice(1)) {
    for (const k of EDITABLE) {
      const v = (r as Partial<Record<typeof k, string>>)[k];
      if (v !== undefined) out[k] = v;
    }
  }
  return out as unknown as LinkRec | SaveRec;
}

/** One author's records for a URL -> the latest run of links and saves, oldest first, and the delete that ends it, if any. */
export function presence(recs: readonly Presence[]): { run: (LinkRec | SaveRec)[]; deleted: DeleteRec | null } {
  const sorted = [...recs].sort((a, b) => (later(a, b) ? 1 : later(b, a) ? -1 : 0));
  let run: (LinkRec | SaveRec)[] = [];
  let deleted: DeleteRec | null = null;
  for (const r of sorted) {
    if (r.type === 'delete') deleted = r;
    else {
      if (deleted) { run = []; deleted = null; }
      run.push(r);
    }
  }
  return { run, deleted };
}

const addedAt = (r: LinkRec | SaveRec): number => r.added ?? r.ts;

const yearOf = (ts: number): number => new Date(ts).getUTCFullYear();

/** 32-bit FNV-1a, for a merged record's ID: the same run gives the same ID on every device. */
function fnv(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36).padStart(7, '0');
}

/** Compaction of one author's records for a URL: the run as one record, a delete with the link it removes dropped in the same year, else kept alone.  `history` keeps the run's records and its delete as they are. */
export function compactPresence(recs: readonly Presence[], history = false): Presence[] {
  const { run, deleted } = presence(recs);
  if (history) return deleted ? [...run, deleted] : run;
  if (deleted) return run.length && yearOf(addedAt(run[0])) === yearOf(deleted.ts) ? [] : [deleted];
  if (run.length < 2) return run;
  const ids = run.map(r => r.id).join(' ');
  const last = run[run.length - 1];
  return [{ ...mergeEdits(run), id: `m${fnv(ids, 0x811c9dc5)}${fnv(ids, 0x050c5d1f)}${fnv(ids, 0x2f2d5a2b)}`, ts: last.ts, added: addedAt(run[0]) }];
}

/** Merge op sets: dedupe by (author, op id), then latest-wins per key. */
export function fold(sources: readonly SourceOps[]): Folded {
  const byAuthor = new Map<string, Map<string, Sourced>>();
  for (const s of sources) {
    const ops = sub(byAuthor, s.author);
    for (const rec of s.records) {
      const cur = ops.get(rec.id);
      if (!cur || later(rec, cur.rec) || (!later(cur.rec, rec) && s.source < cur.source)) {
        ops.set(rec.id, { rec, source: s.source });
      }
    }
  }

  const out: Folded = { entries: new Map(), votes: new Map(), aliases: new Map(), meta: new Map(), profiles: new Map(), authors: new Set(byAuthor.keys()) };
  const slots = new Map<string, Map<string, Slot>>();

  for (const [author, ops] of byAuthor) {
    for (const { rec, source } of ops.values()) {
      switch (rec.type) {
        case 'link':
        case 'save':
        case 'delete': {
          const byA = sub(slots, rec.url);
          const slot = byA.get(author);
          if (!slot) byA.set(author, { recs: [rec], source, newest: rec });
          else {
            slot.recs.push(rec);
            if (later(rec, slot.newest)) Object.assign(slot, { newest: rec, source });
          }
          break;
        }
        case 'vote':
          putLatest(sub(sub(out.votes, rec.url), author), rec.tag, rec);
          break;
        case 'alias':
          putLatest(sub(out.aliases, author), rec.from, rec);
          break;
        case 'meta':
          putLatest(sub(out.meta, rec.url), author, rec);
          break;
        case 'profile':
          putLatest(sub(out.profiles, author), rec.field, rec);
          break;
      }
    }
  }

  for (const [url, byA] of slots) {
    for (const [author, slot] of byA) {
      const { run, deleted } = presence(slot.recs);
      if (!run.length) continue;
      sub(out.entries, url).set(author, { author, source: slot.source, url, rec: { ...mergeEdits(run), ts: addedAt(run[0]) }, deleted: !!deleted });
    }
  }
  return out;
}

/** Entries an author currently publishes (latest presence record is not a delete). */
export function liveEntries(f: Folded, url: string): Entry[] {
  const m = f.entries.get(url);
  return m ? [...m.values()].filter(e => !e.deleted) : [];
}
