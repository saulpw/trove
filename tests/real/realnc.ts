/** Test-only page for `make test-real-nextcloud`: the real Nextcloud modules in a browser, with the webapppassword popup and pasted app passwords both real. */
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { NextcloudBackend, PastedAuth, PopupAuth } from '../../src/net/backend/nextcloud';
import { BackendError, type Held } from '../../src/net/backend/types';
import type { Folded } from '../../src/net/core/fold';
import { formatFollow, parseFollow, sourceId } from '../../src/net/core/share';
import { netLinks, publicVia, saveFields } from '../../src/net/model';
import { OwnTrove, type KV } from '../../src/net/own';
import { POLICY, SyncEngine } from '../../src/net/sync';

/** `none`: a stranger with no login, reading shares only. */
interface Setup { base: string; mode: 'popup' | 'pasted' | 'none'; loginName?: string; password?: string }

declare global {
  interface Window { rn: typeof rn }
}

let skewMs = 0;
const now = (): number => Date.now() + skewMs;

/** A fresh device: its own device ID and stored login. */
function memKV(): KV {
  const map = new Map<string, string>();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
}

const rn = {
  backend: null as NextcloudBackend | null,
  own: null as OwnTrove | null,
  engine: null as SyncEngine | null,
  folded: null as Folded | null,

  async setup(s: Setup): Promise<void> {
    if (s.mode === 'none') {
      rn.backend = new NextcloudBackend({ now });
      return;
    }
    const kv = memKV();
    let auth: PopupAuth | PastedAuth;
    if (s.mode === 'popup') auth = new PopupAuth(s.base, kv, { now });
    else {
      auth = new PastedAuth(s.base, kv, { now });
      await auth.login(s.loginName!, s.password!);
    }
    rn.backend = new NextcloudBackend({ base: s.base, auth, now });
  },

  /** -> the error code of a pasted login, or 'ok' */
  login(base: string, loginName: string, password: string): Promise<string> {
    return rn.code(new PastedAuth(base, memKV()).login(loginName, password));
  },

  async open(): Promise<OwnTrove> {
    rn.own = await OwnTrove.open(rn.backend!.owner!, true, { now, idleMs: 3_600_000, storage: memKV() });
    return rn.own;
  },

  /** With an own trove, the engine follows its follows; without, call `engine.follow()`. */
  async startEngine(): Promise<SyncEngine> {
    rn.engine = new SyncEngine({ backend: rn.backend!, cache: new Cache(memoryStore()), policy: { ...POLICY, vanishAfterMs: 0 } });
    rn.engine.subscribe(e => { if (e.type === 'fold') rn.folded = e.folded; });
    await rn.engine.start();
    if (rn.own) await rn.engine.use(rn.own);
    return rn.engine;
  },

  /** Save a followed link as the app's save button does (`saveFields`), and flush.  -> the save's fields */
  async saveFollowed(url: string): Promise<unknown> {
    const l = netLinks(rn.folded!, []).find(x => x.url === url);
    const f = l && saveFields(l);
    if (!f) throw new Error(`${url}: not a followed link`);
    rn.own!.save(f);
    await rn.own!.flush();
    return f;
  },

  skew(ms: number): void { skewMs = ms; },

  /** -> the error's code, or 'ok' */
  async code(p: Promise<unknown>): Promise<string> {
    return (await rn.why(p)).code;
  },

  /** -> the error's code and message, or code 'ok' */
  async why(p: Promise<unknown>): Promise<{ code: string; message?: string }> {
    try { await p; return { code: 'ok' }; } catch (e) {
      return e instanceof BackendError ? { code: e.code, message: e.message } : { code: `throw: ${(e as Error).message}` };
    }
  },

  /** A private rewrite as its outcome: what the server holds afterwards, from the write or from the `changed` error. */
  async rewrite(name: string, byte: number, prev?: Held): Promise<{ code: string; held?: Held; message?: string }> {
    try {
      const m = await rn.backend!.owner!.writePrivate(name, new Uint8Array([byte]), prev);
      return { code: 'ok', held: { id: m.id, sha256: m.sha256! } };
    } catch (e) {
      return e instanceof BackendError ? { code: e.code, held: e.extra.current, message: e.message } : { code: `throw: ${(e as Error).message}` };
    }
  },

  BackendError, OwnTrove, SyncEngine, formatFollow, parseFollow, publicVia, sourceId,
};

window.rn = rn;
document.documentElement.dataset.ready = '1';
