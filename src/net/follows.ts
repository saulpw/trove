import { checkRecord, newOpId, type Vote, type VoteRec } from './core/records';
import { formatFollow, parseFollow, sourceId, type FollowTarget } from './core/share';
import { cleanName, NAME_MAX, type KV } from './own';
import type { FollowList } from './sync';

/** A follow list the UI can change: the owner's Drive trove, or this browser's list while signed out. */
export interface Follows extends FollowList {
  follows(): readonly { source: string; target: FollowTarget }[];
  follow(t: FollowTarget): void;
  unfollow(t: FollowTarget): void;
  /** source ID -> the owner's nickname for it */
  names(): ReadonlyMap<string, string>;
  /** '' clears the nickname */
  rename(source: string, name: string): void;
}

export const FOLLOWS_KEY = 'trove-net-follows';
export const NAMES_KEY = 'trove-net-names';
export const VOTES_KEY = 'trove-net-votes';

/** Where signed-out votes go on connect: `OwnTrove` is one. */
export interface Voter {
  vote(url: string, tag: string, v: Vote, title?: string): unknown;
}

/** `cur` plus a key and vocabulary mark from `t` when it has them. */
function merged(cur: FollowTarget, t: FollowTarget): FollowTarget {
  const out: FollowTarget = t.kind === 'drive' && t.key ? { ...t } : { ...cur };
  if (cur.vocab || t.vocab) out.vocab = true;
  return out;
}

/** Follows and votes kept in this browser while signed out; `moveInto` hands them to the owner's trove on connect. */
export class LocalFollows implements Follows {
  private listeners = new Set<() => void>();

  constructor(private kv: KV | null) {}

  follows(): { source: string; target: FollowTarget }[] {
    let raw: unknown = [];
    try { raw = JSON.parse(this.kv?.getItem(FOLLOWS_KEY) ?? '[]'); } catch { /* unreadable: none */ }
    const out = new Map<string, FollowTarget>();
    for (const s of Array.isArray(raw) ? raw : []) {
      const t = typeof s === 'string' ? parseFollow(s) : null;
      if (t) out.set(sourceId(t), t);
    }
    return [...out].map(([source, target]) => ({ source, target }));
  }

  private put(key: string, value: unknown): void {
    try { this.kv?.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
    for (const fn of this.listeners) fn();
  }

  private save(targets: FollowTarget[]): void {
    this.put(FOLLOWS_KEY, targets.map(t => formatFollow(t, '')));
  }

  names(): Map<string, string> {
    let raw: unknown = {};
    try { raw = JSON.parse(this.kv?.getItem(NAMES_KEY) ?? '{}'); } catch { /* unreadable: none */ }
    const out = new Map<string, string>();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const n = cleanName(v);
        if (n) out.set(k, n);
      }
    }
    return out;
  }

  rename(source: string, name: string): void {
    const n = cleanName(name);
    if (n === null) throw new Error(`nickname over ${NAME_MAX} characters`);
    const names = this.names();
    if (n) names.set(source, n); else names.delete(source);
    this.put(NAMES_KEY, Object.fromEntries(names));
  }

  /** The latest vote per URL and tag; withdrawn ones are dropped. */
  records(): VoteRec[] {
    let raw: unknown = [];
    try { raw = JSON.parse(this.kv?.getItem(VOTES_KEY) ?? '[]'); } catch { /* unreadable: none */ }
    const out: VoteRec[] = [];
    for (const r of Array.isArray(raw) ? raw : []) {
      const c = checkRecord(r);
      if (c.ok && c.rec.type === 'vote') out.push(c.rec);
    }
    return out;
  }

  vote(url: string, tag: string, v: Vote, title?: string): void {
    const rest = this.records().filter(r => r.url !== url || r.tag !== tag);
    const c = checkRecord({ type: 'vote', id: newOpId(), ts: Date.now(), url, tag, v, title });
    if (!c.ok) throw new Error(`bad vote: ${c.error}`);
    this.put(VOTES_KEY, v ? [...rest, c.rec] : rest);
  }

  follow(t: FollowTarget): void {
    this.save([...this.follows().filter(f => f.source !== sourceId(t)).map(f => f.target), t]);
  }

  unfollow(t: FollowTarget): void {
    this.save(this.follows().filter(f => f.source !== sourceId(t)).map(f => f.target));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Follow and vote everything here from `own` (keys, vocabulary marks, and nicknames included), then forget the local list. */
  moveInto(own: Follows & Voter): void {
    const have = new Map(own.follows().map(f => [f.source, f.target]));
    for (const { source, target } of this.follows()) {
      const cur = have.get(source);
      const want = cur ? merged(cur, target) : target;
      if (!cur || formatFollow(want, '') !== formatFollow(cur, '')) own.follow(want);
    }
    const named = own.names();
    for (const [source, name] of this.names()) if (!named.has(source)) own.rename(source, name);
    for (const r of this.records()) own.vote(r.url, r.tag, r.v, r.title);
    this.save([]);
    this.put(NAMES_KEY, {});
    this.put(VOTES_KEY, []);
  }
}

export function withVocab(t: FollowTarget, on: boolean): FollowTarget {
  const out = { ...t };
  if (on) out.vocab = true; else delete out.vocab;
  return out;
}

/** On connect: detach the engine, then move the signed-out follows and votes into `own`, so emptying the local list drops no cached files.  -> whether any moved */
export async function handOver(engine: { use(list: FollowList | null): Promise<void> }, local: LocalFollows, own: Follows & Voter): Promise<boolean> {
  await engine.use(null);
  if (!local.follows().length && !local.records().length) return false;
  local.moveInto(own);
  return true;
}
