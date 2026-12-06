import { LIMITS } from '../core/records';
import { sourceId, type FollowTarget } from '../core/share';
import type { KV } from '../own';
import { BackendError, fileKind, sha256Hex, type Backend, type Bytes, type FileMeta } from './types';
import { DavClient, DavOwner, PRINCIPAL_PROPS, type DavAuth, type DavEntry } from './webdav';

export const NC_AUTH_KEY = 'trove-nc-auth';
/** webapppassword's TOKEN_LIFETIME, a constant in the app; cached() stops half an hour short. */
export const TOKEN_LIFETIME_MS = 24 * 3600_000;
const TOKEN_MARGIN_MS = 30 * 60_000;
const APP = 'index.php/apps/webapppassword';

/** A typed server address as `https://host[/sub]`: scheme added, `/index.php`, app and share paths, slashes, query and fragment dropped. */
export function ncServer(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  const path = u.pathname.replace(/\/(?:index\.php|remote\.php|public\.php|apps|settings|login|s)(?:\/.*)?$/, '').replace(/\/+$/, '');
  return `${u.origin}${path}`;
}

const utf8 = (s: string): string => String.fromCharCode(...new TextEncoder().encode(s));
export const basic = (user: string, password: string): string => `Basic ${btoa(utf8(`${user}:${password}`))}`;

function toMeta(e: DavEntry, base: string): FileMeta {
  const name = e.href.replace(/\/$/, '').split('/').pop() ?? '';
  const m: FileMeta = { id: `nc:${base}:${e.fileId ?? e.href}:${e.etag}`, name, kind: fileKind(name), size: e.size, modified: e.modified };
  if (e.sha256) m.sha256 = e.sha256;
  return m;
}

export interface NextcloudDeps { base?: string; auth?: DavAuth; fetch?: typeof fetch; now?: () => number; privateFolder?: string }

/** Nextcloud: public shares read over `public.php` DAV, the owner writes over `remote.php/dav` with an app password. */
export class NextcloudBackend implements Backend {
  readonly owner: DavOwner | null;
  readonly fetch: typeof fetch;
  private endpoints = new Map<string, DavClient>();

  constructor(readonly deps: NextcloudDeps = {}) {
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    const { base, auth } = deps;
    this.owner = base && auth ? new DavOwner({
      client: new DavClient({
        root: () => {
          if (!auth.user) throw new BackendError('auth', 'Nextcloud login needed');
          return `${base}/remote.php/dav/files/${encodeURIComponent(auth.user.uid)}/`;
        },
        auth: () => auth.header(false),
        fetch: this.fetch,
      }),
      auth,
      share: folder => auth.header(false).then(h => ncShare(base, h, folder, this.fetch)),
      now: deps.now,
      privateFolder: deps.privateFolder,
    }) : null;
  }

  /** The stored login, if any, as a backend; null means signed out. */
  static fromStored(kv: KV, deps: Omit<NextcloudDeps, 'base' | 'auth'> & { win?: PopupWindow; origin?: string } = {}): NextcloudBackend | null {
    const s = readStored(kv);
    if (!s) return null;
    const auth = s.mode === 'popup' ? new PopupAuth(s.base, kv, deps) : new PastedAuth(s.base, kv, deps);
    return new NextcloudBackend({ ...deps, base: s.base, auth });
  }

  signOut(): void { this.deps.auth?.drop(); }

  /** Nextcloud 29+ answers `public.php/dav/files/<token>/` with no auth; older servers only `public.php/webdav/` with the token as Basic user. */
  private async endpoint(src: Extract<FollowTarget, { kind: 'nc' }>): Promise<DavClient> {
    const id = sourceId(src);
    const have = this.endpoints.get(id);
    if (have) return have;
    const modern = new DavClient({ root: `${src.base}/public.php/dav/files/${encodeURIComponent(src.token)}/`, auth: async () => '', fetch: this.fetch });
    try {
      await modern.propfind('', 0);
      this.endpoints.set(id, modern);
      return modern;
    } catch (e) {
      const status = (e as BackendError).extra?.status;
      if (status !== 404 && status !== 405) throw e;
    }
    const legacy = new DavClient({ root: `${src.base}/public.php/webdav/`, auth: async () => basic(src.token, ''), fetch: this.fetch });
    try {
      await legacy.propfind('', 0);
    } catch (e) {
      const code = (e as BackendError).code;
      if (code === 'network' || code === 'toolarge') throw e;
      throw new BackendError('notfound', `${src.base}/s/${src.token}: no such share`, (e as BackendError).extra);
    }
    this.endpoints.set(id, legacy);
    return legacy;
  }

  async listSource(src: FollowTarget): Promise<FileMeta[]> {
    if (src.kind !== 'nc') throw new BackendError('http', `not a Nextcloud source: ${src.kind}`);
    const dav = await this.endpoint(src);
    const entries = await dav.propfind('', 1);
    const files = entries.filter(e => !e.collection && dav.relative(e.href) !== '').map(e => toMeta(e, src.base)).filter(f => f.kind !== 'other');
    if (files.length > LIMITS.files) throw new BackendError('toolarge', `share holds over ${LIMITS.files} files`);
    if (files.reduce((n, f) => n + f.size, 0) > LIMITS.sourceBytes) throw new BackendError('toolarge', `share holds over ${LIMITS.sourceBytes} bytes`);
    return files;
  }

  /** The listed sha256 is the check when there is one (Nextcloud 35 lists the owner's `OC-Checksum` publicly); else the byte count. */
  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    if (src.kind !== 'nc') throw new BackendError('http', `not a Nextcloud source: ${src.kind}`);
    if (file.size > LIMITS.compressedBytes) throw new BackendError('toolarge', `${file.name}: ${file.size} bytes, over ${LIMITS.compressedBytes}`);
    const bytes = await (await this.endpoint(src)).get(file.name, LIMITS.compressedBytes);
    if (bytes.length !== file.size) throw new BackendError('checksum', `${file.name}: ${bytes.length} bytes, listed as ${file.size}`);
    if (file.sha256 && file.sha256 !== await sha256Hex(bytes)) throw new BackendError('checksum', `${file.name}: bytes differ from the listed checksum`);
    return bytes;
  }
}

interface OcsShare { share_type?: number; token?: string; password?: string | null; expiration?: string | null; permissions?: number }
interface Ocs<T> { ocs?: { meta?: { statuscode?: number; message?: string }; data?: T } }

/** The webapppassword app's share API (core OCS has no CORS): reuse a plain read-by-link share of the folder, else make one. */
export async function ncShare(base: string, auth: string, folder: string, f: typeof fetch): Promise<FollowTarget> {
  const url = `${base}/${APP}/api/v1/shares?format=json`;
  const headers = { Authorization: auth, 'OCS-APIRequest': 'true', Accept: 'application/json' };
  const call = async <T>(what: string, init: RequestInit): Promise<T> => {
    let res: Response;
    try {
      res = await f(url + (init.method === 'POST' ? '' : `&path=${encodeURIComponent(`/${folder}`)}`), { ...init, credentials: 'omit' });
    } catch {
      throw new BackendError('network', `${what}: no response (offline, or this site is not among webapppassword's allowed origins)`);
    }
    const text = await res.text();
    let body: Ocs<T> | null = null;
    try { body = JSON.parse(text); } catch { /* not OCS */ }
    const meta = body?.ocs?.meta;
    if (!meta) {
      if (res.status === 404) throw new BackendError('setup', `${what}: install the webapppassword app on the Nextcloud (HTTP 404)`, { status: res.status });
      if (res.status === 401 || res.status === 403) throw new BackendError('auth', `${what}: HTTP ${res.status}`, { status: res.status });
      throw new BackendError('http', `${what}: HTTP ${res.status}`, { status: res.status });
    }
    const code = meta.statuscode ?? res.status;
    if (code === 100 || code === 200) return body!.ocs!.data as T;
    if (code === 401 || code === 997) throw new BackendError('auth', `${what}: ${meta.message || `OCS ${code}`}`, { status: res.status });
    if (code === 403 || code === 404) throw new BackendError('sharing_refused', `${what}: ${meta.message || `OCS ${code}`}`, { status: res.status, reason: String(code) });
    throw new BackendError('http', `${what}: ${meta.message || `OCS ${code}`}`, { status: res.status });
  };
  const target = (token: string): FollowTarget => ({ kind: 'nc', base, token });
  const shares = await call<OcsShare[]>('check sharing', { headers });
  const have = (Array.isArray(shares) ? shares : []).find(s => s.share_type === 3 && s.token && !s.password && !s.expiration && ((s.permissions ?? 0) & 1));
  if (have) return target(have.token!);
  const made = await call<OcsShare>('share folder', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ path: `/${folder}`, shareType: '3', permissions: '1' }).toString(),
  });
  if (!made?.token) throw new BackendError('http', 'share folder: no token in the answer');
  return target(made.token);
}

interface Stored { base: string; mode: 'popup' | 'pasted'; loginName: string; uid: string; secret: string; expires?: number }

function readStored(kv: KV): Stored | null {
  try {
    const s = JSON.parse(kv.getItem(NC_AUTH_KEY) || 'null') as Stored | null;
    return s && typeof s.base === 'string' && typeof s.loginName === 'string' && typeof s.uid === 'string' && typeof s.secret === 'string' ? s : null;
  } catch {
    return null;
  }
}

/** The stored login both auth sources share; `drop()` clears it. */
abstract class StoredAuth implements DavAuth {
  protected stored: Stored | null;
  protected readonly now: () => number;

  constructor(readonly base: string, protected kv: KV, now?: () => number) {
    this.now = now ?? Date.now;
    const s = readStored(kv);
    this.stored = s?.base === base ? s : null;
  }

  get user(): { loginName: string; uid: string } | null {
    return this.stored ? { loginName: this.stored.loginName, uid: this.stored.uid } : null;
  }

  /** When the token lapses; none for an app password. */
  get expires(): number | undefined { return this.stored?.expires; }

  protected keep(s: Stored): void {
    this.stored = s;
    try { this.kv.setItem(NC_AUTH_KEY, JSON.stringify(s)); } catch { /* storage blocked */ }
  }

  cached(): string | null {
    const s = this.stored;
    if (!s || (s.expires !== undefined && this.now() >= s.expires - TOKEN_MARGIN_MS)) return null;
    return basic(s.loginName, s.secret);
  }

  drop(): void {
    this.stored = null;
    try { this.kv.setItem(NC_AUTH_KEY, ''); } catch { /* storage blocked */ }
  }

  abstract header(interactive: boolean): Promise<string>;
  abstract renew(): Promise<void>;
}

/** The slice of `window` the login popup needs. */
export interface PopupWindow {
  open(url: string, name: string, features: string): { closed: boolean } | null;
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
  location: { origin: string };
}

interface PopupMessage { type?: string; loginName?: string; token?: string; webdavUrl?: string; uid?: string; message?: string }

/** The webapppassword popup: a 24 h token posted back to this origin; nothing renews silently, so a lapse asks for a click. */
export class PopupAuth extends StoredAuth {
  private readonly win: PopupWindow;
  private readonly origin: string;
  private readonly pollMs: number;

  constructor(base: string, kv: KV, deps: { win?: PopupWindow; origin?: string; now?: () => number; pollMs?: number } = {}) {
    super(base, kv, deps.now);
    this.win = deps.win ?? (globalThis as unknown as { window: PopupWindow }).window;
    this.origin = deps.origin ?? this.win.location.origin;
    this.pollMs = deps.pollMs ?? 500;
  }

  async header(interactive: boolean): Promise<string> {
    const have = this.cached();
    if (have) return have;
    if (!interactive) throw new BackendError('auth', 'Nextcloud login needed');
    await this.login();
    return this.cached()!;
  }

  async renew(): Promise<void> {
    await this.login();
  }

  /** Only a message from the server's own origin counts; the popup closing first is a refusal. */
  private login(): Promise<void> {
    const uid = this.stored?.uid;
    const url = `${this.base}/${APP}/?target-origin=${encodeURIComponent(this.origin)}${uid ? `&expected-uid=${encodeURIComponent(uid)}` : ''}`;
    const popup = this.win.open(url, 'trove-nc', 'popup');
    if (!popup) return Promise.reject(new BackendError('auth', 'the Nextcloud login window was blocked'));
    const serverOrigin = new URL(this.base).origin;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.win.removeEventListener('message', onMessage);
        clearInterval(timer);
        fn();
      };
      const onMessage = (e: MessageEvent) => {
        if (e.origin !== serverOrigin) return;
        const d = (e.data ?? {}) as PopupMessage;
        if (d.type === 'webapppassword' && typeof d.loginName === 'string' && typeof d.token === 'string') {
          const fromUrl = String(d.webdavUrl ?? '').replace(/\/+$/, '').split('/').pop() ?? '';
          const got = typeof d.uid === 'string' && d.uid ? d.uid : decodeURIComponent(fromUrl) || d.loginName;
          this.keep({ base: this.base, mode: 'popup', loginName: d.loginName, uid: got, secret: d.token, expires: this.now() + TOKEN_LIFETIME_MS });
          done(resolve);
        } else if (d.type === 'webapppassword-error') {
          done(() => reject(new BackendError('auth', `Nextcloud login refused: ${d.message ?? 'unknown error'}`)));
        }
      };
      this.win.addEventListener('message', onMessage);
      // closed-first: the result message may still be in flight, so give it a moment
      const timer = setInterval(() => {
        if (popup.closed) setTimeout(() => done(() => reject(new BackendError('auth', 'the Nextcloud login window was closed'))), 100);
      }, this.pollMs);
    });
  }
}

/** An app password from Nextcloud's Settings > Security, typed in: never lapses, nothing to renew. */
export class PastedAuth extends StoredAuth {
  private readonly fetch: typeof fetch;

  constructor(base: string, kv: KV, deps: { fetch?: typeof fetch; now?: () => number } = {}) {
    super(base, kv, deps.now);
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
  }

  /** Learn the uid from the DAV root's `current-user-principal` (core OCS has no CORS) and keep the login. */
  async login(loginName: string, password: string): Promise<void> {
    const auth = basic(loginName, password);
    const dav = new DavClient({ root: `${this.base}/remote.php/dav/`, auth: async () => auth, fetch: this.fetch });
    let entries: DavEntry[];
    try {
      entries = await dav.propfind('', 0, PRINCIPAL_PROPS);
    } catch (e) {
      if ((e as BackendError).code === 'auth') throw new BackendError('auth', 'wrong login name or app password', (e as BackendError).extra);
      throw e;
    }
    const uid = entries[0]?.principal?.replace(/\/+$/, '').split('/').pop();
    if (!uid) throw new BackendError('http', 'the server named no user principal');
    this.keep({ base: this.base, mode: 'pasted', loginName, uid, secret: password });
  }

  async header(): Promise<string> {
    const have = this.cached();
    if (!have) throw new BackendError('auth', 'Nextcloud login needed');
    return have;
  }

  /** Nothing renews by itself: only a `login()` since the drop counts. */
  async renew(): Promise<void> {
    if (!this.cached()) throw new BackendError('auth', 'the app password was refused; enter it again');
  }
}
