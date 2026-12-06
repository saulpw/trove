import { LIMITS } from '../core/records';
import type { FollowTarget } from '../core/share';
import {
  BackendError, fileKind, readCapped, sha256Hex, stamp,
  type Account, type Bytes, type FileMeta, type Held, type Owner,
} from './types';

/** One `d:response` of a multistatus; `href` is percent-decoded. */
export interface DavEntry {
  href: string;
  collection: boolean;
  size: number;
  etag: string;
  modified: number;
  fileId?: string;
  /** lowercase hex, from the `SHA256:` token of `oc:checksums` */
  sha256?: string;
  /** `d:current-user-principal`'s href, when asked for */
  principal?: string;
}

/** Bytes of multistatus XML a listing may run to; LIMITS.files responses need far less. */
export const XML_CAP = 4 * 1024 * 1024;
const DEPTH_CAP = 32;
const NS: Record<string, string> = { 'DAV:': 'd', 'http://owncloud.org/ns': 'oc' };
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

interface El { name: string; kids: El[]; text: string }

/** The five XML entities and numeric references; anything else stays literal, so a DOCTYPE's own entities never expand. */
function unescape(s: string): string {
  return s.includes('&') ? s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]+);/g, (m, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? m;
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  }) : s;
}

const TOKEN = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^[>]|\[[\s\S]*?\])*>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|</g;
const XMLNS = /xmlns(?::([^\s=]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The element name as `d:href` / `oc:checksum` once its namespace resolves to DAV: or ownCloud's; a bare known prefix passes too. */
function qualify(raw: string, ns: Record<string, string>): string {
  const i = raw.indexOf(':');
  const prefix = i < 0 ? '' : raw.slice(0, i);
  const local = i < 0 ? raw : raw.slice(i + 1);
  const uri = ns[prefix];
  const short = uri !== undefined ? NS[uri] ?? '?' : prefix.toLowerCase();
  return `${short}:${local}`;
}

/** The whole document as a tree, without DOMParser (absent in a MV3 service worker and in node). */
function parseXml(xml: string): El {
  if (xml.length > XML_CAP) throw new BackendError('toolarge', `multistatus: over ${XML_CAP} chars`);
  const root: El = { name: '', kids: [], text: '' };
  const stack: { el: El; ns: Record<string, string> }[] = [{ el: root, ns: {} }];
  let responses = 0;
  for (const m of xml.matchAll(TOKEN)) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.el.text += m[1];
    else if (m[2] !== undefined) { if (stack.length > 1) stack.pop(); }
    else if (m[3] !== undefined) {
      let ns = top.ns;
      for (const x of m[4].matchAll(XMLNS)) ns = { ...ns, [x[1] ?? '']: x[2] ?? x[3] };
      const el: El = { name: qualify(m[3], ns), kids: [], text: '' };
      top.el.kids.push(el);
      if (el.name === 'd:response' && ++responses > LIMITS.files + 1) throw new BackendError('toolarge', `multistatus: over ${LIMITS.files} responses`);
      if (!m[5]) {
        if (stack.length > DEPTH_CAP) throw new BackendError('http', 'multistatus: nested too deep');
        stack.push({ el, ns });
      }
    } else if (m[6] !== undefined) top.el.text += unescape(m[6]);
  }
  return root;
}

const kid = (el: El, name: string): El | undefined => el.kids.find(k => k.name === name);
const text = (el: El | undefined): string => (el?.text ?? '').trim();
const STATUS = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/;

function decodePath(href: string): string {
  try { return decodeURIComponent(href); } catch { return href; }
}

function entryOf(res: El): DavEntry {
  const e: DavEntry = { href: decodePath(text(kid(res, 'd:href'))), collection: false, size: 0, etag: '', modified: 0 };
  for (const ps of res.kids) {
    if (ps.name !== 'd:propstat' || STATUS.exec(text(kid(ps, 'd:status')))?.[1][0] !== '2') continue;
    for (const p of kid(ps, 'd:prop')?.kids ?? []) {
      switch (p.name) {
        case 'd:resourcetype': e.collection = !!kid(p, 'd:collection'); break;
        case 'd:getcontentlength': e.size = Number(text(p)) || 0; break;
        case 'd:getetag': e.etag = text(p).replace(/^W\//, '').replace(/^"(.*)"$/, '$1'); break;
        case 'd:getlastmodified': e.modified = Date.parse(text(p)) || 0; break;
        case 'd:current-user-principal': e.principal = decodePath(text(kid(p, 'd:href'))); break;
        case 'oc:fileid': if (text(p)) e.fileId = text(p); break;
        case 'oc:checksums': {
          const sum = /(?:^|\s)SHA256:([0-9a-fA-F]{64})(?=\s|$)/.exec(text(kid(p, 'oc:checksum')));
          if (sum) e.sha256 = sum[1].toLowerCase();
          break;
        }
      }
    }
  }
  return e;
}

/** Every `d:response` of a multistatus; anything that isn't one is `http`, never an empty listing. */
export function parseMultistatus(xml: string): DavEntry[] {
  const ms = kid(parseXml(xml), 'd:multistatus');
  if (!ms) throw new BackendError('http', 'not a multistatus');
  return ms.kids.filter(k => k.name === 'd:response').map(entryOf);
}

export const FILE_PROPS = '<d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/><oc:fileid/><oc:checksums/>';
export const PRINCIPAL_PROPS = '<d:current-user-principal/>';
const BYTES_MIME = 'application/octet-stream';

/** The header the owner signs DAV requests with, and how it is renewed; `user` is known once signed in. */
export interface DavAuth {
  /** `Authorization` value; silently when not `interactive`, else by a popup (call it from a click). */
  header(interactive: boolean): Promise<string>;
  /** The header in hand, if still fresh; no renewal. */
  cached(): string | null;
  /** The server answered 401: forget it so the next call renews or asks. */
  drop(): void;
  /** From a click: sign in again as the same account. */
  renew(): Promise<void>;
  readonly user: { loginName: string; uid: string } | null;
}

export interface DavClientDeps {
  /** URL of the collection paths are relative to, ending in '/'; a function when it depends on who signed in */
  root: string | (() => string);
  /** `Authorization` value, or '' for none */
  auth: () => Promise<string>;
  fetch?: typeof fetch;
}

/** `mtime` (Unix seconds) goes as Nextcloud's `X-OC-MTime`; other servers ignore it. */
export interface PutOptions { ifMatch?: string; ifNoneMatch?: string; sha256?: string; mtime?: number }

function refusal(status: number, what: string): BackendError {
  const msg = `${what}: HTTP ${status}`;
  const extra = { status };
  if (status === 401 || status === 403) return new BackendError('auth', msg, extra);
  if (status === 404) return new BackendError('notfound', msg, extra);
  if (status === 412) return new BackendError('changed', msg, extra);
  if (status === 413) return new BackendError('toolarge', msg, extra);
  if (status === 507) return new BackendError('quota', msg, extra);
  return new BackendError('http', msg, extra);
}

/** Nextcloud's public DAV answers an unknown share token 503 wrapping Sabre's NotFound; any other 503 (maintenance) stays `http`. */
async function failure(res: Response, what: string): Promise<BackendError> {
  if (res.status === 503) {
    const body = await readCapped(res, 64 * 1024, what).then(b => new TextDecoder().decode(b), () => '');
    if (/Sabre\\DAV\\Exception\\NotFound/.test(body)) return new BackendError('notfound', `${what}: HTTP 503 (not found)`, { status: 503 });
  }
  return refusal(res.status, what);
}

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** Plain WebDAV over fetch: paths relative to `root`, errors mapped onto BackendError. */
export class DavClient {
  readonly fetch: typeof fetch;

  constructor(private deps: DavClientDeps) {
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
  }

  get root(): string { return typeof this.deps.root === 'string' ? this.deps.root : this.deps.root(); }

  url(path: string): string { return this.root + encodePath(path); }

  /** A multistatus href as a path relative to `root`; one outside it comes back whole. */
  relative(href: string): string {
    const base = decodePath(new URL(this.root).pathname);
    return href.startsWith(base) ? href.slice(base.length).replace(/\/$/, '') : href;
  }

  async send(method: string, path: string, init: RequestInit & { headers?: Record<string, string> }, what: string): Promise<Response> {
    const auth = await this.deps.auth();
    const headers = { ...init.headers, ...(auth ? { Authorization: auth } : {}) };
    let res: Response;
    try {
      res = await this.fetch(this.url(path), { ...init, method, headers, credentials: 'omit' });
    } catch {
      throw new BackendError('network', `${what}: no response (offline, or the server's allowed origins don't include this site)`);
    }
    if (!res.ok) throw await failure(res, what);
    return res;
  }

  async propfind(path: string, depth: 0 | 1, props = FILE_PROPS): Promise<DavEntry[]> {
    const body = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>${props}</d:prop></d:propfind>`;
    const res = await this.send('PROPFIND', path, { body, headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' } }, `list ${path || '/'}`);
    return parseMultistatus(new TextDecoder().decode(await readCapped(res, XML_CAP, `list ${path || '/'}`)));
  }

  async get(path: string, cap: number): Promise<Bytes> {
    return readCapped(await this.send('GET', path, {}, `read ${path}`), cap, `read ${path}`);
  }

  put(path: string, bytes: Bytes, o: PutOptions = {}): Promise<Response> {
    return this.send('PUT', path, { body: bytes, headers: putHeaders(o) }, `write ${path}`);
  }

  /** Fine when it already exists (405). */
  async mkcol(path: string): Promise<void> {
    try {
      await this.send('MKCOL', path, {}, `make ${path}`);
    } catch (e) {
      if ((e as BackendError).extra?.status !== 405) throw e;
    }
  }

  async delete(path: string): Promise<void> {
    await this.send('DELETE', path, {}, `delete ${path}`);
  }
}

function putHeaders(o: PutOptions): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': BYTES_MIME };
  if (o.ifMatch) h['If-Match'] = `"${o.ifMatch}"`;
  if (o.ifNoneMatch) h['If-None-Match'] = o.ifNoneMatch;
  if (o.sha256) h['OC-Checksum'] = `SHA256:${o.sha256}`;
  if (o.mtime) h['X-OC-MTime'] = String(o.mtime);
  return h;
}

const ROOT_FOLDER = 'trove';
const PUBLISHED = `${ROOT_FOLDER}/published`;
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface DavOwnerDeps {
  client: DavClient;
  auth: DavAuth;
  /** Make the folder readable by link and say how followers reach it. */
  share: (folder: string) => Promise<FollowTarget>;
  now?: () => number;
  privateFolder?: string;
  /** the wait between retries of a locked file */
  sleep?: (ms: number) => Promise<void>;
}

/** Nextcloud answers 423 when two writes to one file overlap (each holds a shared lock and wants the exclusive one); retried with jittered backoff. */
const LOCK_RETRIES = 5;
const LOCK_WAIT_MS = 100;

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The signed-in owner on any WebDAV server: `trove/published` shared by link, `trove/private` beside it.  File IDs are paths under the DAV root. */
export class DavOwner implements Owner {
  private published = '';
  private privateSpace: Promise<string> | null = null;
  private privateReady = false;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly privatePath: string;

  constructor(private deps: DavOwnerDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this.privatePath = `${ROOT_FOLDER}/${deps.privateFolder ?? 'private'}`;
  }

  private get client(): DavClient { return this.deps.client; }

  /** One retry after a 401 (the token may have lapsed or been revoked), a few after a 423 (another write holds the file's lock). */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    for (let renewed = false, locked = 0; ;) {
      try {
        return await fn();
      } catch (e) {
        const status = (e as BackendError).extra?.status;
        if (status === 401 && !renewed) {
          renewed = true;
          this.deps.auth.drop();
        } else if (status === 423 && locked < LOCK_RETRIES) {
          await this.sleep(LOCK_WAIT_MS * 2 ** locked++ * (1 + Math.random()));
        } else {
          throw e;
        }
      }
    }
  }

  private toMeta(e: DavEntry): FileMeta {
    const id = this.client.relative(e.href);
    const m: FileMeta = { id, name: nameOf(id), kind: fileKind(nameOf(id)), size: e.size, modified: e.modified };
    if (e.sha256) m.sha256 = e.sha256;
    return m;
  }

  /** The files directly in a collection, not the collection itself or folders in it. */
  private async files(folder: string): Promise<FileMeta[]> {
    const entries = await this.call(() => this.client.propfind(folder, 1));
    return entries.filter(e => !e.collection && this.client.relative(e.href) !== folder).map(e => this.toMeta(e));
  }

  private async stat(path: string): Promise<DavEntry | null> {
    try {
      return (await this.call(() => this.client.propfind(path, 0)))[0] ?? null;
    } catch (e) {
      if ((e as BackendError).code === 'notfound') return null;
      throw e;
    }
  }

  private async use(folder: string): Promise<Account> {
    const target = await this.deps.share(folder);
    this.published = folder;
    const host = new URL(this.client.root).host;
    return { email: `${this.deps.auth.user?.loginName ?? ''}@${host}`, folderId: folder, target };
  }

  async connect(interactive: boolean, folderId?: string): Promise<Account> {
    await this.deps.auth.header(interactive);
    if (folderId && (await this.stat(folderId))?.collection) return this.use(folderId);
    await this.call(() => this.client.mkcol(ROOT_FOLDER));
    await this.call(() => this.client.mkcol(PUBLISHED));
    return this.use(PUBLISHED);
  }

  async reconnect(): Promise<void> {
    await this.deps.auth.renew();
  }

  async newPublished(): Promise<Account> {
    const folder = `${PUBLISHED}-${stamp(this.now())}`;
    await this.call(() => this.client.mkcol(ROOT_FOLDER));
    await this.call(() => this.client.mkcol(folder));
    return this.use(folder);
  }

  private async pub(): Promise<string> {
    return this.published || (await this.connect(false)).folderId;
  }

  async listPublished(): Promise<FileMeta[]> {
    return (await this.files(await this.pub())).filter(f => f.kind !== 'other');
  }

  readPublished(id: string): Promise<Bytes> {
    return this.call(() => this.client.get(id, LIMITS.compressedBytes));
  }

  /** PUT with the checksum the server keeps; the meta carries what was sent, so no read-back. */
  private async put(path: string, bytes: Bytes, o: PutOptions): Promise<FileMeta> {
    const sha256 = await sha256Hex(bytes);
    await this.call(() => this.client.put(path, bytes, { ...o, sha256 }));
    return { id: path, name: nameOf(path), kind: fileKind(nameOf(path)), size: bytes.length, sha256, modified: this.now() };
  }

  async appendOps(device: string, bytes: Bytes): Promise<FileMeta> {
    if (!DEVICE_RE.test(device)) throw new BackendError('http', `bad device id: ${device}`);
    return this.put(`${await this.pub()}/ops-${device}-${stamp(this.now())}.jsonl.gz`, bytes, { ifNoneMatch: '*' });
  }

  async writeSnapshot(bytes: Bytes): Promise<FileMeta> {
    return this.put(`${await this.pub()}/snapshot-${stamp(this.now())}.jsonl.gz`, bytes, { ifNoneMatch: '*' });
  }

  /** No retry, renewal, or checksum: the page is going away and the digest would delay the send. */
  keepalive(space: 'published' | 'private', name: string, bytes: Bytes): Promise<FileMeta> | null {
    const auth = this.deps.auth.cached();
    const folder = space === 'published' ? this.published : this.privateReady ? this.privatePath : '';
    if (!auth || !folder) return null;
    const path = `${folder}/${name}`;
    return this.client.fetch(this.client.url(path), {
      method: 'PUT', keepalive: true, body: bytes, credentials: 'omit',
      headers: { ...putHeaders({ ifNoneMatch: '*' }), Authorization: auth },
    }).then(async res => {
      if (!res.ok) throw refusal(res.status, `write ${path}`);
      return { id: path, name, kind: fileKind(name), size: bytes.length, sha256: await sha256Hex(bytes), modified: this.now() };
    });
  }

  /** DELETE; a Nextcloud keeps it in the trashbin. */
  trash(id: string): Promise<void> {
    return this.call(() => this.client.delete(id));
  }

  private space(): Promise<string> {
    this.privateSpace ??= this.call(() => this.client.mkcol(ROOT_FOLDER))
      .then(() => this.call(() => this.client.mkcol(this.privatePath)))
      .then(() => { this.privateReady = true; return this.privatePath; })
      .catch(e => { this.privateSpace = null; throw e; });
    return this.privateSpace;
  }

  async listPrivate(): Promise<FileMeta[]> {
    return this.files(await this.space());
  }

  readPrivate(id: string): Promise<Bytes> {
    return this.call(() => this.client.get(id, LIMITS.compressedBytes));
  }

  /** What the server holds at `path` now, for a `changed` error; '' when it is gone. */
  private async current(path: string, e?: DavEntry | null): Promise<Held> {
    e ??= await this.stat(path);
    if (!e) return { id: path, sha256: '' };
    return { id: path, sha256: e.sha256 ?? await sha256Hex(await this.readPrivate(path)) };
  }

  /** ETags are the precondition: `If-Match` on a rewrite, `If-None-Match: *` on a create. */
  async writePrivate(name: string, bytes: Bytes, prev?: Held): Promise<FileMeta> {
    const changed = (cur: Held) => new BackendError('changed', `${name} changed on the server since this browser last held it`, { current: cur });
    const guarded = async (path: string, o: PutOptions) => {
      try {
        return await this.put(path, bytes, o);
      } catch (e) {
        if ((e as BackendError).code === 'changed') throw changed(await this.current(path));
        throw e;
      }
    };
    if (prev) {
      const cur = await this.stat(prev.id);
      if (cur && !cur.collection) {
        const held = await this.current(prev.id, cur);
        if (held.sha256 !== prev.sha256) throw changed(held);
        // Nextcloud's local-storage ETag is mtime second + inode + size, so a same-second, same-size rewrite would keep it and a
        // racing If-Match would pass: a later mtime makes every rewrite change the ETag.
        const mtime = Math.max(Math.floor(this.now() / 1000), Math.floor(cur.modified / 1000) + 1);
        return guarded(prev.id, { ifMatch: cur.etag, mtime });
      }
    }
    return guarded(`${await this.space()}/${name}`, { ifNoneMatch: '*' });
  }
}
