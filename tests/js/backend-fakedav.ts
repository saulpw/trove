// Fake Nextcloud as a fetch: user DAV under remote.php, public shares under public.php, the webapppassword share API.
import { createHash } from 'node:crypto';
import type { PopupWindow } from '../../src/net/backend/nextcloud';

export interface FUser { login: string; uid: string; passwords: Set<string> }
export interface FNode { dir: boolean; bytes: Uint8Array; etag: string; fileid: number; modified: string; checksum?: string }
export interface FShare { id: number; token: string; uid: string; path: string; share_type: number; permissions: number; password?: string; expiration?: string }

export const newNC = (base = 'https://nc.test') => ({
  base,
  users: new Map<string, FUser>(),
  /** `${uid}:${path}`, the files root at path '' */
  nodes: new Map<string, FNode>(),
  shares: [] as FShare[],
  requests: [] as { method: string; url: URL; auth: string; headers: Headers; keepalive: boolean }[],
  offline: false,
  /** every PUT answers 507 */
  quota: false,
  /** share creation refused by admin policy */
  linksDisabled: false,
  /** Nextcloud before 29: no `public.php/dav` */
  oldServer: false,
  /** webapppassword not installed: its routes are Nextcloud's 404 page */
  appMissing: false,
  /** Unix second every write lands in when set (else each write is a second later): same-second, same-size rewrites keep a file's ETag */
  second: null as number | null,
  /** the next this many PUTs answer 423, as Nextcloud does when two writes to one file overlap */
  locked: 0,
  /** Authorization headers that answer 401 once */
  expire: new Set<string>(),
  /** canned answers, in order: the first one answers the next request it accepts (null passes it through) */
  script: [] as ((method: string, url: URL) => Response | null)[],
  n: 0,
  tick: 0,
});
export type FakeNC = ReturnType<typeof newNC>;

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const key = (uid: string, path: string) => `${uid}:${path}`;
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const norm = (p: string) => p.replace(/^\/+|\/+$/g, '');

/** A file's ETag is Nextcloud local storage's: its mtime second, inode (here the fileid) and size, not its bytes. */
function node(d: FakeNC, dir: boolean, bytes = new Uint8Array(), fileid?: number, mtime?: number): FNode {
  const sec = mtime ?? d.second ?? Date.UTC(2026, 11, 1) / 1000 + ++d.tick;
  const id = fileid ?? ++d.n;
  const etag = dir ? `d${++d.tick}` : sha(new TextEncoder().encode(`${sec}:${id}:${bytes.length}`)).slice(0, 13);
  return { dir, bytes, etag, fileid: id, modified: new Date(sec * 1000).toUTCString() };
}

export function addUser(d: FakeNC, login: string, password: string, uid = login): FUser {
  const u: FUser = { login, uid, passwords: new Set([password]) };
  d.users.set(login, u);
  d.nodes.set(key(uid, ''), node(d, true));
  return u;
}

export function mkdir(d: FakeNC, uid: string, path: string): void {
  const parts = path ? path.split('/') : [];
  for (let i = 1; i <= parts.length; i++) {
    const k = key(uid, parts.slice(0, i).join('/'));
    if (!d.nodes.has(k)) d.nodes.set(k, node(d, true));
  }
}

export function putFile(d: FakeNC, uid: string, path: string, bytes: Uint8Array, checksum?: string, mtime?: number): FNode {
  mkdir(d, uid, parentOf(path));
  const n = node(d, false, bytes, d.nodes.get(key(uid, path))?.fileid, mtime);
  if (checksum) n.checksum = checksum;
  d.nodes.set(key(uid, path), n);
  return n;
}

/** A read-by-link share of `path` (no leading slash), as the owner's Nextcloud shows it. */
export function share(d: FakeNC, uid: string, path: string, extra: Partial<FShare> = {}): FShare {
  const s: FShare = { id: ++d.n, token: `tok${String(d.n).padStart(12, '0')}`, uid, path: `/${norm(path)}`, share_type: 3, permissions: 17, ...extra };
  d.shares.push(s);
  return s;
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

/** A multistatus for `items`, cycling the DAV prefix (`d:`, `D:`, default namespace) so parsers see all three. */
function multistatus(d: FakeNC, items: { href: string; node: FNode }[], checksums: boolean, principal?: string): Response {
  const px = ['d:', 'D:', ''][d.tick++ % 3];
  const xmlns = px ? `xmlns:${px.slice(0, -1)}="DAV:"` : 'xmlns="DAV:"';
  const t = (name: string, body = '') => (body ? `<${px}${name}>${body}</${px}${name}>` : `<${px}${name}/>`);
  const propstat = (status: string, props: string) => t('propstat', t('prop', props) + t('status', `HTTP/1.1 ${status}`));
  const body = items.map(({ href, node: n }) => {
    const common = t('getetag', xmlEsc(`"${n.etag}"`)) + t('getlastmodified', n.modified) + `<oc:fileid>${n.fileid}</oc:fileid>`
      + (principal ? t('current-user-principal', t('href', principal)) : '');
    const ok = n.dir ? common + t('resourcetype', t('collection'))
      : common + t('resourcetype') + t('getcontentlength', String(n.bytes.length))
        + (checksums && n.checksum ? `<oc:checksums><oc:checksum>${xmlEsc(n.checksum)}</oc:checksum></oc:checksums>` : '<oc:checksums/>');
    const missing = n.dir ? propstat('404 Not Found', t('getcontentlength') + '<oc:checksums/>') : '';
    return t('response', t('href', xmlEsc(href)) + propstat('200 OK', ok) + missing);
  }).join('');
  const xml = `<?xml version="1.0"?>\n<${px}multistatus ${xmlns} xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${body}</${px}multistatus>`;
  return new Response(xml, { status: 207, headers: { 'content-type': 'application/xml; charset=utf-8' } });
}

const davError = (status: number, exception: string, message = '') => new Response(
  `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>Sabre\\DAV\\Exception\\${exception}</s:exception><s:message>${xmlEsc(message)}</s:message></d:error>`,
  { status, headers: { 'content-type': 'application/xml; charset=utf-8' } });
const notFound = () => davError(404, 'NotFound', 'File not found');
const notAuth = () => davError(401, 'NotAuthenticated', "No 'Authorization: Basic' header found");
const htmlPage = (status: number) => new Response('<!DOCTYPE html><html><body>Error</body></html>', { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

function basicAuth(h: Headers): { user: string; pass: string } | null {
  const m = /^Basic (.+)$/.exec(h.get('authorization') ?? '');
  if (!m) return null;
  const s = Buffer.from(m[1], 'base64').toString('utf8');
  const i = s.indexOf(':');
  return i < 0 ? null : { user: s.slice(0, i), pass: s.slice(i + 1) };
}

async function bodyBytes(init: RequestInit): Promise<Uint8Array> {
  return new Uint8Array(await new Response(init.body).arrayBuffer());
}

interface Space { uid: string; base: string; davRoot: string; readonly: boolean; checksums: boolean }

/** DAV on `rest` under a space: the owner's files root, or a share's folder read-only. */
async function dav(d: FakeNC, sp: Space, rest: string, method: string, headers: Headers, init: RequestInit): Promise<Response> {
  const path = norm(sp.base ? `${sp.base}/${rest}` : rest);
  const rel = (p: string) => (p === sp.base ? '' : p.slice(sp.base ? sp.base.length + 1 : 0));
  const href = (p: string, n: FNode) => `${sp.davRoot}${encodePath(rel(p))}${n.dir && rel(p) ? '/' : ''}`;
  const cur = d.nodes.get(key(sp.uid, path));
  if (method === 'PROPFIND') {
    if (!cur) return notFound();
    const items = [{ href: href(path, cur), node: cur }];
    if (headers.get('depth') === '1') {
      for (const [k, n] of d.nodes) {
        const [uid, p] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
        if (uid === sp.uid && p !== path && parentOf(p) === path) items.push({ href: href(p, n), node: n });
      }
    }
    return multistatus(d, items, sp.checksums);
  }
  if (method === 'GET') {
    if (!cur || cur.dir) return notFound();
    return new Response(cur.bytes, { headers: { 'content-type': 'application/octet-stream', etag: `"${cur.etag}"`, 'content-length': String(cur.bytes.length) } });
  }
  if (sp.readonly) return davError(403, 'Forbidden');
  if (method === 'PUT') {
    if (!d.nodes.get(key(sp.uid, parentOf(path)))?.dir) return davError(409, 'Conflict', 'parent missing');
    if (cur && headers.get('if-none-match') === '*') return davError(412, 'PreconditionFailed', 'An If-None-Match header was specified, but the ETag matched');
    const ifMatch = headers.get('if-match');
    if (ifMatch && (!cur || ifMatch !== `"${cur.etag}"`)) return davError(412, 'PreconditionFailed', 'An If-Match header was specified, but none of the specified ETags matched');
    if (d.locked > 0) {
      d.locked--;
      return new Response(`<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>OCA\\DAV\\Connector\\Sabre\\Exception\\FileLocked</s:exception><s:message>"${xmlEsc(path)}" is locked</s:message></d:error>`,
        { status: 423, headers: { 'content-type': 'application/xml; charset=utf-8' } });
    }
    if (d.quota) return davError(507, 'InsufficientStorage');
    const mtime = Number(headers.get('x-oc-mtime')) || undefined;
    const n = putFile(d, sp.uid, path, await bodyBytes(init), headers.get('oc-checksum') ?? undefined, mtime);
    return new Response(null, { status: cur ? 204 : 201, headers: { etag: `"${n.etag}"`, 'oc-fileid': String(n.fileid) } });
  }
  if (method === 'MKCOL') {
    if (cur) return davError(405, 'MethodNotAllowed', 'The resource you tried to create already exists');
    if (!d.nodes.get(key(sp.uid, parentOf(path)))?.dir) return davError(409, 'Conflict', 'parent missing');
    d.nodes.set(key(sp.uid, path), node(d, true));
    return new Response(null, { status: 201 });
  }
  if (method === 'DELETE') {
    if (!cur) return notFound();
    for (const k of [...d.nodes.keys()]) {
      if (k === key(sp.uid, path) || k.startsWith(`${key(sp.uid, path)}/`)) d.nodes.delete(k);
    }
    d.shares = d.shares.filter(s => !(s.uid === sp.uid && (s.path === `/${path}` || s.path.startsWith(`/${path}/`))));
    return new Response(null, { status: 204 });
  }
  return davError(405, 'MethodNotAllowed');
}

const ocs = (statuscode: number, data: unknown, status = 200, message = 'OK') =>
  Response.json({ ocs: { meta: { status: statuscode === 100 ? 'ok' : 'failure', statuscode, message, totalitems: '', itemsperpage: '' }, data } }, { status });
const shareJson = (s: FShare) => ({
  id: String(s.id), share_type: s.share_type, uid_owner: s.uid, permissions: s.permissions, token: s.token, path: s.path,
  password: s.password ?? null, expiration: s.expiration ?? null, item_type: 'folder',
});

export function fakeNCFetch(d: FakeNC): typeof fetch {
  const user = (h: Headers): FUser | null => {
    const a = basicAuth(h);
    const u = a && d.users.get(a.user);
    return u && u.passwords.has(a!.pass) ? u : null;
  };
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const authz = headers.get('authorization') ?? '';
    d.requests.push({ method, url, auth: authz, headers, keepalive: !!init.keepalive });
    if (d.offline) throw new TypeError('Failed to fetch');
    const canned = d.script[0]?.(method, url);
    if (canned) {
      d.script.shift();
      return canned;
    }
    if (authz && d.expire.delete(authz)) return notAuth();
    const p = decodeURIComponent(url.pathname);

    if (/^\/remote\.php\/dav\/?$/.test(p) && method === 'PROPFIND') {
      const u = user(headers);
      if (!u) return notAuth();
      return multistatus(d, [{ href: '/remote.php/dav/', node: node(d, true, undefined, 0) }], false, `/remote.php/dav/principals/users/${encodeURIComponent(u.uid)}/`);
    }
    const own = /^\/remote\.php\/dav\/files\/([^/]+)\/?(.*)$/.exec(p);
    if (own) {
      const u = user(headers);
      if (!u) return notAuth();
      if (u.uid !== own[1]) return notFound();
      return dav(d, { uid: u.uid, base: '', davRoot: `/remote.php/dav/files/${encodeURIComponent(u.uid)}/`, readonly: false, checksums: true }, own[2], method, headers, init);
    }
    const pub = /^\/public\.php\/dav\/files\/([^/]+)\/?(.*)$/.exec(p);
    if (pub) {
      const s = d.shares.find(x => x.token === pub[1]);
      if (d.oldServer) return notFound();
      // Nextcloud 35 wraps an unknown token's NotFound in a 503
      if (!s) return davError(503, 'ServiceUnavailable', 'Sabre\\DAV\\Exception\\NotFound: ');
      return dav(d, { uid: s.uid, base: norm(s.path), davRoot: `/public.php/dav/files/${s.token}/`, readonly: true, checksums: true }, pub[2], method, headers, init);
    }
    const legacy = /^\/public\.php\/webdav\/?(.*)$/.exec(p);
    if (legacy) {
      const s = d.shares.find(x => x.token === basicAuth(headers)?.user);
      if (!s) return notAuth();
      return dav(d, { uid: s.uid, base: norm(s.path), davRoot: '/public.php/webdav/', readonly: true, checksums: false }, legacy[1], method, headers, init);
    }
    if (p === '/index.php/apps/webapppassword/api/v1/shares') {
      if (d.appMissing) return htmlPage(404);
      const u = user(headers);
      if (!u || headers.get('ocs-apirequest') !== 'true') return ocs(997, null, 401, 'Current user is not logged in');
      if (method === 'GET') {
        const path = url.searchParams.get('path');
        return ocs(100, d.shares.filter(s => s.uid === u.uid && (!path || s.path === `/${norm(path)}`)).map(shareJson));
      }
      const form = new URLSearchParams(String(init.body));
      const path = norm(form.get('path') ?? '');
      if (!d.nodes.has(key(u.uid, path))) return ocs(404, null, 200, 'Wrong path, file/folder does not exist');
      if (form.get('shareType') !== '3') return ocs(400, null, 200, 'Unknown share type');
      if (d.linksDisabled) return ocs(403, null, 403, 'Public link sharing is disabled by the administrator');
      return ocs(100, shareJson(share(d, u.uid, path)));
    }
    throw new Error(`fakeNC: unexpected ${method} ${url}`);
  };
}

/** One fetch for several servers, by host. */
export function routeFetch(servers: Record<string, typeof fetch>): typeof fetch {
  return (input, init) => {
    const f = servers[new URL(String(input)).host];
    if (!f) throw new TypeError('Failed to fetch');
    return f(input, init);
  };
}

/** A `window` for PopupAuth: records opens, and `post()` delivers a message as if from the popup. */
export function fakeWindow(origin = 'https://goodlinks.pw') {
  const listeners = new Set<(e: MessageEvent) => void>();
  const opened: { url: string; name: string; features: string; closed: boolean }[] = [];
  const win: PopupWindow & { opened: typeof opened; listeners: typeof listeners; post(origin: string, data: unknown): void } = {
    opened, listeners,
    location: { origin },
    open(url, name, features) {
      const w = { url, name, features, closed: false };
      opened.push(w);
      return w;
    },
    addEventListener: (_t, fn) => { listeners.add(fn); },
    removeEventListener: (_t, fn) => { listeners.delete(fn); },
    post: (from, data) => { for (const fn of [...listeners]) fn({ origin: from, data } as MessageEvent); },
  };
  return win;
}
