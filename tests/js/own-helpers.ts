import { decodeOps, importKey } from '../../src/net/core/codec';
import type { Rec } from '../../src/net/core/records';
import type { FollowTarget } from '../../src/net/core/share';
import { FakeBackend, FakeOwner } from '../../src/net/backend/fake';
import type { Owner } from '../../src/net/backend/types';
import { OwnTrove, type KV, type OwnOptions } from '../../src/net/own';

export const T0 = 1_700_000_000_000;

export function memKV(): KV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
}

/** One Google account: a fake Drive plus a clock every device shares. */
export function account() {
  const clock = { t: T0 };
  const now = () => (clock.t += 1000);
  const b = new FakeBackend({ now });
  return { b, now, owner: rotatingOwner(b) };
}

/** FakeOwner keeps one folder forever; Drive makes a fresh `published` once the old one is trashed. */
export function rotatingOwner(b: FakeBackend): Owner {
  const priv = b.owner;
  let pub = b.owner;
  let n = 0;
  return {
    async connect(interactive) {
      pub.signedIn ||= priv.signedIn;
      const a = await pub.connect(interactive);
      priv.signedIn = true;
      return a;
    },
    listPublished: () => pub.listPublished(),
    appendOps: (d, x) => pub.appendOps(d, x),
    writeSnapshot: x => pub.writeSnapshot(x),
    async trash(id) {
      if (id === pub.folderId) {
        b.folders.delete(id);
        pub = new FakeOwner(b, pub.email, `fake-published-${++n}`);
        return;
      }
      await pub.trash(id);
      if (pub !== priv) await priv.trash(id);
    },
    listPrivate: () => priv.listPrivate(),
    readPrivate: id => priv.readPrivate(id),
    writePrivate: (name, x, prev) => priv.writePrivate(name, x, prev),
  };
}

export function device(acct: ReturnType<typeof account>, opts: OwnOptions = {}, kv = memKV()): Promise<OwnTrove> {
  return OwnTrove.open(acct.b, acct.owner, true, { storage: kv, now: acct.now, debounceMs: 60_000, ...opts });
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
