import { formatFollow, parseFollow, sourceId, type FollowTarget } from './core/share';
import type { KV } from './own';
import type { FollowList } from './sync';

/** A follow list the UI can change: the owner's Drive trove, or this browser's list while signed out. */
export interface Follows extends FollowList {
  follows(): readonly { source: string; target: FollowTarget }[];
  follow(t: FollowTarget): void;
  unfollow(t: FollowTarget): void;
}

export const FOLLOWS_KEY = 'trove-net-follows';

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

  private save(targets: FollowTarget[]): void {
    try { this.kv?.setItem(FOLLOWS_KEY, JSON.stringify(targets.map(t => formatFollow(t, '')))); } catch { /* storage blocked */ }
    for (const fn of this.listeners) fn();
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

  /** Follow everything here from `own` (keys included), then forget the local list. */
  moveInto(own: Follows): void {
    const have = new Map(own.follows().map(f => [f.source, f.target]));
    for (const { source, target } of this.follows()) {
      const cur = have.get(source);
      if (!cur || (target.kind === 'drive' && target.key && (cur.kind !== 'drive' || cur.key !== target.key))) own.follow(target);
    }
    this.save([]);
  }
}
