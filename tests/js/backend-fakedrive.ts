// Fake Drive v3 as a fetch, ported from grayroom's functest fakeDrive.  Tokens are `ya29.<login>`.
import { createHash } from 'node:crypto';

export const KEY = 'test-key';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

export interface FFile {
  id: string;
  name: string;
  mimeType?: string;
  parents: string[];
  owner: string;
  trashed: boolean;
  anyone?: boolean;
  sha256Checksum?: string;
  modifiedTime: string;
}

export const newDrive = () => ({
  meta: new Map<string, FFile>(),
  files: new Map<string, Uint8Array>(),
  perms: [] as { id: string; type: string; role: string }[],
  keyReads: [] as string[],
  ucReads: [] as string[],
  requests: [] as { method: string; url: URL; auth: string }[],
  /** key `alt=media` answers Google's block page */
  sorry: false,
  /** the block page as a browser sees it: no CORS header, so fetch throws */
  sorryNoCors: false,
  uc: 'ok' as 'ok' | 'cors' | 'html' | 'mismatch',
  /** a permission-create refusal reason, as a Workspace policy or a rate limit gives */
  policy: '',
  /** tokens that answer 401 once */
  expire: new Set<string>(),
  maxPage: 1000,
  n: 0,
  tick: 0,
});
export type FakeDrive = ReturnType<typeof newDrive>;

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: { code: 404, errors: [{ reason: 'notFound' }] } }, 404);
const corsFailure = () => { throw new TypeError('Failed to fetch'); };

export function put(d: FakeDrive, m: Omit<FFile, 'id' | 'trashed' | 'modifiedTime'> & { id?: string }, bytes?: Uint8Array): FFile {
  const id = m.id ?? `fakefile${String(++d.n).padStart(4, '0')}`;
  const f: FFile = { trashed: false, ...m, id, modifiedTime: new Date(Date.UTC(2026, 11, 1) + ++d.tick * 1000).toISOString() };
  if (bytes) { d.files.set(id, bytes); f.sha256Checksum = sha(bytes); }
  d.meta.set(id, f);
  return f;
}

/** A shared folder owned by `owner`, holding `files` (name -> bytes). */
export function sharedFolder(d: FakeDrive, id: string, files: Record<string, Uint8Array>, owner = 'pat'): FFile[] {
  put(d, { id, name: id, mimeType: FOLDER_MIME, parents: ['root'], owner, anyone: true });
  return Object.entries(files).map(([name, bytes]) => put(d, { name, parents: [id], owner }, bytes));
}

const latin1 = (b: ArrayBuffer) => Buffer.from(b).toString('latin1');

async function bodyBytes(init: RequestInit): Promise<Uint8Array> {
  return new Uint8Array(await new Response(init.body).arrayBuffer());
}

function parseMultipart(raw: string, type: string): { meta: Record<string, unknown>; bytes: Uint8Array } {
  const boundary = /boundary=(\S+)/.exec(type)![1];
  const parts = raw.split(`--${boundary}`).slice(1, 3).map(s => s.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, ''));
  return { meta: JSON.parse(parts[0]), bytes: new Uint8Array(Buffer.from(parts[1], 'latin1')) };
}

const listed = (d: FakeDrive, f: FFile) => ({
  id: f.id, name: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime, sha256Checksum: f.sha256Checksum,
  size: String(d.files.get(f.id)?.length ?? 0),
});

export function fakeDriveFetch(d: FakeDrive): typeof fetch {
  const shared = (f: FFile) => f.anyone || f.parents.some(p => d.meta.get(p)?.anyone);
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const bearer = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    d.requests.push({ method, url, auth: bearer });
    if (bearer && d.expire.delete(bearer)) return json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, 401);
    const auth = bearer.replace(/^ya29\./, '');
    const key = url.searchParams.get('key');
    if (key !== null && key !== KEY) return json({ error: { code: 400, errors: [{ reason: 'badRequest' }] } }, 400);
    const p = url.pathname;

    if (url.host === 'drive.usercontent.google.com') {
      const f = d.meta.get(url.searchParams.get('id') ?? '');
      if (!f || f.trashed || !shared(f) || d.uc === 'cors') return corsFailure();
      d.ucReads.push(f.id);
      if (d.uc === 'html') return new Response('<html>Virus scan warning</html>', { headers: { 'content-type': 'text/html' } });
      const bytes = d.uc === 'mismatch' ? new Uint8Array([1, 2, 3]) : d.files.get(f.id)!;
      return new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } });
    }

    if (p === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const parent = /^'([\w-]+)' in parents/.exec(q)?.[1];
      const named = / and name='((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, '$1');
      const mime = /mimeType='([^']+)'/.exec(q)?.[1];
      if (!parent) return json({ files: [] });
      const folder = d.meta.get(parent);
      if (key && !folder) return notFound();
      if ((parent === 'appDataFolder') !== (url.searchParams.get('spaces') === 'appDataFolder')) return json({ files: [] });
      let files = [...d.meta.values()].filter(f => !f.trashed && f.parents.includes(parent)
        && (key ? folder?.anyone : f.owner === auth));
      if (named !== undefined) files = files.filter(f => f.name === named);
      if (mime) files = files.filter(f => f.mimeType === mime);
      const from = Number(url.searchParams.get('pageToken') ?? 0);
      const size = Math.min(Number(url.searchParams.get('pageSize') ?? 100), d.maxPage);
      return json({
        ...(from + size < files.length ? { nextPageToken: String(from + size) } : {}),
        files: files.slice(from, from + size).map(f => listed(d, f)),
      });
    }

    if (p === '/drive/v3/files' && method === 'POST') {
      const body = JSON.parse(String(init.body));
      return json({ id: put(d, { ...body, owner: auth }).id });
    }

    if (p === '/upload/drive/v3/files' && method === 'POST') {
      const { meta, bytes } = parseMultipart(latin1(await new Response(init.body).arrayBuffer()), headers.get('content-type')!);
      const f = put(d, { ...(meta as { name: string; parents: string[] }), owner: auth }, bytes);
      return json(listed(d, f));
    }

    const up = /^\/upload\/drive\/v3\/files\/([\w-]+)$/.exec(p);
    if (up && method === 'PATCH') {
      const f = d.meta.get(up[1]);
      if (!f || f.owner !== auth) return notFound();
      const bytes = await bodyBytes(init);
      d.files.set(f.id, bytes);
      f.sha256Checksum = sha(bytes);
      f.modifiedTime = new Date(Date.UTC(2026, 11, 1) + ++d.tick * 1000).toISOString();
      return json(listed(d, f));
    }

    const perm = /^\/drive\/v3\/files\/([\w-]+)\/permissions(?:\/(\w+))?$/.exec(p);
    if (perm) {
      const f = d.meta.get(perm[1]);
      if (!f || f.owner !== auth) return notFound();
      if (method === 'GET') return f.anyone ? json({ type: 'anyone', role: 'reader' }) : notFound();
      if (d.policy) return json({ error: { code: 403, errors: [{ reason: d.policy }] } }, 403);
      const body = JSON.parse(String(init.body));
      d.perms.push({ id: f.id, ...body });
      if (body.type === 'anyone') f.anyone = true;
      return json({ id: 'anyoneWithLink' });
    }

    const one = /^\/drive\/v3\/files\/([\w-]+)$/.exec(p);
    const f = one ? d.meta.get(one[1]) : undefined;
    if (one && method === 'PATCH') {
      if (!f || f.owner !== auth) return notFound();
      Object.assign(f, JSON.parse(String(init.body ?? '{}')));
      return json({ id: f.id });
    }
    if (one && method === 'GET') {
      const mine = !!f && !!auth && f.owner === auth;
      const byKey = !!f && !auth && !!key && !f.trashed && shared(f);
      if (!f || !(mine || byKey)) return notFound();
      if (url.searchParams.get('alt') === 'media') {
        if (byKey && d.sorryNoCors) return corsFailure();
        if (byKey && d.sorry) return new Response('<html>Sorry... automated queries</html>', { status: 403, headers: { 'content-type': 'text/html' } });
        if (byKey) d.keyReads.push(f.id);
        return new Response(d.files.get(f.id) ?? new Uint8Array(), { headers: { 'content-type': 'application/octet-stream' } });
      }
      return json({ id: f.id, trashed: f.trashed, sha256Checksum: f.sha256Checksum });
    }
    throw new Error(`fakeDrive: unexpected ${method} ${url}`);
  };
}
