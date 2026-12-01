import type { AliasRec, DeleteRec, LinkRec, MetaRec, Rec, SaveRec, VoteRec } from './records';

/** Records read from one source.  `author` is who wrote them; one author may publish several sources. */
export interface SourceOps { author: string; source: string; records: readonly Rec[] }

export interface Entry {
  author: string;
  source: string;
  url: string;
  rec: LinkRec | SaveRec;
  deleted: boolean;
}

export interface Folded {
  /** url -> author -> latest link or save, with deleted set when a later delete covers it */
  entries: Map<string, Map<string, Entry>>;
  /** url -> author -> tag -> latest vote (v 0 kept: it withdraws an implied vote) */
  votes: Map<string, Map<string, Map<string, VoteRec>>>;
  /** author -> from -> latest alias */
  aliases: Map<string, Map<string, AliasRec>>;
  /** url -> author -> latest meta */
  meta: Map<string, Map<string, MetaRec>>;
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
interface Slot { entry?: Entry; presence: LinkRec | SaveRec | DeleteRec }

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

  const out: Folded = { entries: new Map(), votes: new Map(), aliases: new Map(), meta: new Map(), authors: new Set(byAuthor.keys()) };
  const slots = new Map<string, Map<string, Slot>>();

  for (const [author, ops] of byAuthor) {
    for (const { rec, source } of ops.values()) {
      switch (rec.type) {
        case 'link':
        case 'save':
        case 'delete': {
          const byA = sub(slots, rec.url);
          let slot = byA.get(author);
          if (!slot) byA.set(author, (slot = { presence: rec }));
          else if (later(rec, slot.presence)) slot.presence = rec;
          if (rec.type !== 'delete' && (!slot.entry || later(rec, slot.entry.rec))) {
            slot.entry = { author, source, url: rec.url, rec, deleted: false };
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
      }
    }
  }

  for (const [url, byA] of slots) {
    for (const [author, { entry, presence }] of byA) {
      if (!entry) continue;
      entry.deleted = presence.type === 'delete';
      sub(out.entries, url).set(author, entry);
    }
  }
  return out;
}

/** Entries an author currently publishes (latest presence record is not a delete). */
export function liveEntries(f: Folded, url: string): Entry[] {
  const m = f.entries.get(url);
  return m ? [...m.values()].filter(e => !e.deleted) : [];
}

/** Every entry ever seen, including deleted ones: the archive view. */
export function archiveEntries(f: Folded): Entry[] {
  const out: Entry[] = [];
  for (const m of f.entries.values()) out.push(...m.values());
  return out;
}
