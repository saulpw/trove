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

/** `cur` plus a key and vocabulary mark from `t` when it has them. */
function merged(cur: FollowTarget, t: FollowTarget): FollowTarget {
  const out: FollowTarget = t.kind === 'drive' && t.key ? { ...t } : { ...cur };
  if (cur.vocab || t.vocab) out.vocab = true;
  return out;
}

/** Follows kept in this browser while signed out; `moveInto` hands them to the owner's trove on connect. */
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

  /** Follow everything here from `own` (keys, vocabulary marks, and nicknames included), then forget the local list. */
  moveInto(own: Follows): void {
    const have = new Map(own.follows().map(f => [f.source, f.target]));
    for (const { source, target } of this.follows()) {
      const cur = have.get(source);
      const want = cur ? merged(cur, target) : target;
      if (!cur || formatFollow(want, '') !== formatFollow(cur, '')) own.follow(want);
    }
    const named = own.names();
    for (const [source, name] of this.names()) if (!named.has(source)) own.rename(source, name);
    this.save([]);
    this.put(NAMES_KEY, {});
  }
}

export function withVocab(t: FollowTarget, on: boolean): FollowTarget {
  const out = { ...t };
  if (on) out.vocab = true; else delete out.vocab;
  return out;
}

/** On connect: detach the engine, then move the signed-out follows into `own`, so emptying the local list drops no cached files.  -> whether any moved */
export async function handOver(engine: { use(list: FollowList | null): Promise<void> }, local: LocalFollows, own: Follows): Promise<boolean> {
  await engine.use(null);
  if (!local.follows().length) return false;
  local.moveInto(own);
  return true;
}
