import { decodeOps, importKey } from '../../src/net/core/codec';
import type { Rec } from '../../src/net/core/records';
import type { FollowTarget } from '../../src/net/core/share';
import { FakeBackend } from '../../src/net/backend/fake';
import { OwnTrove, type KV, type OwnOptions } from '../../src/net/own';

export const T0 = 1_700_000_000_000;

export function memKV(): KV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
}

/** One Google account: a fake Drive, a signed-in owner for inspection, and a clock every device shares (a ticking one unless `now` is given). */
export function account(now?: () => number) {
  const clock = { t: T0 };
  now ??= () => (clock.t += 1000);
  const b = new FakeBackend({ now });
  b.owner.signedIn = true;
  return { b, clock, now, owner: b.owner };
}

export function device(acct: ReturnType<typeof account>, opts: OwnOptions = {}, kv = memKV()): Promise<OwnTrove> {
  return OwnTrove.open(acct.owner.device(), true, { storage: kv, now: acct.now, idleMs: 60_000, ...opts });
}

/** What a follower folds: every listed file, decoded with the link's key, merged by op ID. */
export async function followerView(b: FakeBackend, t: FollowTarget): Promise<Map<string, Rec>> {
  const key = t.kind === 'drive' && t.key ? await importKey(t.key) : undefined;
  const out = new Map<string, Rec>();
  for (const f of await b.listSource(t)) {
    for (const r of (await decodeOps(await b.readFile(t, f), key)).records) out.set(r.id, r);
  }
  return out;
}

export const urls = (recs: Iterable<Rec>): string[] =>
  [...recs].flatMap(r => (r.type === 'link' ? [r.url] : [])).sort();
