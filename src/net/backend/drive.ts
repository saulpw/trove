import type { FollowTarget } from '../core/share';
import type { AppConfig, TokenSource } from './google';
import { KeyBudget, limiter, RATE, type BudgetState, type RateConfig } from './rate';
import {
  BackendError, fileKind, sha256Hex, stamp,
  type Account, type Backend, type Bytes, type FileMeta, type Held, type Owner,
} from './types';

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const USERCONTENT = 'https://drive.usercontent.google.com/download';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const BYTES_MIME = 'application/octet-stream';
const FILE_FIELDS = 'id,name,size,sha256Checksum,modifiedTime';
const ROOT_FOLDER = 'trove';
const PUBLISHED_FOLDER = 'published';
const APPDATA = 'appDataFolder';
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;

interface DriveFile { id: string; name?: string; size?: string; sha256Checksum?: string; modifiedTime?: string; trashed?: boolean }
interface FileList { files?: DriveFile[]; nextPageToken?: string }

export const qString = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const toMeta = (f: DriveFile): FileMeta => {
  const name = f.name ?? '';
  const m: FileMeta = { id: f.id, name, kind: fileKind(name), size: Number(f.size) || 0, modified: Date.parse(f.modifiedTime ?? '') || 0 };
  if (f.sha256Checksum) m.sha256 = f.sha256Checksum;
  return m;
};

const isHtml = (res: Response): boolean => /html/i.test(res.headers.get('content-type') ?? '');

/** Google's "automated queries" page is HTML; an API rate limit names itself in `reason`. */
async function errorOf(res: Response, what: string, backoffMs: number): Promise<BackendError> {
  const text = await res.text().catch(() => '');
  let reason = '';
  try { reason = JSON.parse(text).error?.errors?.[0]?.reason ?? ''; } catch { /* not JSON */ }
  const status = res.status;
  const msg = `${what}: Drive HTTP ${status}${reason ? ` ${reason}` : ''}`;
  if (status === 404) return new BackendError('notfound', msg, { status, reason });
  if (status === 429 || (status === 403 && (isHtml(res) || /rate|quota|automated/i.test(reason)))) {
    const after = Number(res.headers.get('retry-after'));
    return new BackendError('blocked', msg, { status, reason, retryAfterMs: after > 0 ? after * 1000 : backoffMs });
  }
  if (status === 401 || status === 400 || status === 403) return new BackendError('auth', msg, { status, reason });
  return new BackendError('http', msg, { status, reason });
}

async function send(fetchFn: typeof fetch, url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch {
    throw new BackendError('network', `${what}: no response (offline, or refused by CORS)`);
  }
}

const bytesOf = async (res: Response): Promise<Bytes> => new Uint8Array(await res.arrayBuffer());

export type UsercontentState = 'unknown' | 'ok' | 'off';

export interface DriveDeps {
  config: () => Promise<AppConfig>;
  /** the owner's token client; without it the backend only reads */
  tokens?: TokenSource;
  rate?: RateConfig;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Google Drive: anyone reads a shared folder by API key; the owner writes with a drive.file token. */
export class DriveBackend implements Backend {
  readonly owner: DriveOwner | null;
  readonly rate: RateConfig;
  readonly budget: KeyBudget;
  uc: UsercontentState = 'unknown';
  private ucFailures = 0;
  private ucOffAt = 0;
  private keyReadOk = false;
  private ucCheck: Promise<void> | null = null;
  private ucRun: ReturnType<typeof limiter>;
  private cfg: Promise<AppConfig> | null = null;
  readonly fetch: typeof fetch;
  readonly now: () => number;

  constructor(private deps: DriveDeps) {
    this.rate = deps.rate ?? RATE;
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
    this.budget = new KeyBudget(this.rate, this.now);
    this.ucRun = limiter(() => this.rate.ucConcurrency);
    this.owner = deps.tokens ? new DriveOwner(this, deps.tokens) : null;
  }

  config(): Promise<AppConfig> {
    this.cfg ??= this.deps.config().catch(e => { this.cfg = null; throw e; });
    return this.cfg;
  }

  private async key(): Promise<string> {
    const { driveKey } = await this.config();
    if (!driveKey) throw new BackendError('auth', 'no Drive API key configured');
    return driveKey;
  }

  budgetState(): BudgetState & { uc: UsercontentState } { return { ...this.budget.state(), uc: this.uc }; }

  async listSource(src: FollowTarget): Promise<FileMeta[]> {
    if (src.kind !== 'drive') throw new BackendError('http', `not a Drive source: ${src.kind}`);
    const key = await this.key();
    const files = await listPages(async page => {
      const q = new URLSearchParams({
        q: `${qString(src.folderId)} in parents and trashed=false`,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageSize: '1000',
        key,
        ...(page ? { pageToken: page } : {}),
      });
      const res = await send(this.fetch, `${FILES}?${q}`, { credentials: 'omit' }, 'list folder');
      if (!res.ok) throw await errorOf(res, 'list folder', this.rate.blockBackoffMs);
      return res.json() as Promise<FileList>;
    });
    return files.map(toMeta).filter(f => f.kind !== 'other');
  }

  /** usercontent first while it holds up, else a counted key read. */
  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    if (src.kind !== 'drive') throw new BackendError('http', `not a Drive source: ${src.kind}`);
    if (this.rate.ucEnabled) {
      const bytes = await this.viaUsercontent(file);
      if (bytes) return bytes;
    }
    return this.viaKey(file);
  }

  private ucOff(): void {
    this.uc = 'off';
    this.ucOffAt = this.now();
  }

  /** The first usercontent read, and the first after ucRetryMs off, is the feature check; others wait for it. */
  private async viaUsercontent(file: FileMeta): Promise<Bytes | null> {
    while (this.uc === 'unknown' && this.ucCheck) await this.ucCheck;
    if (this.uc === 'off' && this.now() - this.ucOffAt >= this.rate.ucRetryMs) {
      this.uc = 'unknown';
      this.ucFailures = 0;
    }
    if (this.uc === 'off') return null;
    const checking = this.uc === 'unknown';
    let settle = () => {};
    if (checking) this.ucCheck = new Promise(r => { settle = r; });
    try {
      const bytes = await this.ucRun(() => this.usercontent(file));
      if (checking && bytes) this.uc = 'ok';
      else if (checking) this.ucOff();
      else if (bytes) this.ucFailures = 0;
      else if (++this.ucFailures >= this.rate.ucMaxFailures) this.ucOff();
      return bytes;
    } finally {
      if (checking) { this.ucCheck = null; settle(); }
    }
  }

  /** null on anything but intact bytes: its failures carry no CORS, so the key path names them. */
  private async usercontent(file: FileMeta): Promise<Bytes | null> {
    const url = `${USERCONTENT}?${new URLSearchParams({ id: file.id, export: 'download' })}`;
    try {
      const res = await this.fetch(url, { credentials: 'omit' });
      if (!res.ok || isHtml(res)) return null;
      const bytes = await bytesOf(res);
      return !file.sha256 || file.sha256 === await sha256Hex(bytes) ? bytes : null;
    } catch {
      return null;
    }
  }

  private latch(e: BackendError): BackendError {
    this.budget.block(e.retryAfterMs!);
    return e;
  }

  private async viaKey(file: FileMeta): Promise<Bytes> {
    const key = await this.key();
    const blocked = this.budget.blockedFor();
    if (blocked) throw new BackendError('blocked', 'Google is rate-limiting downloads from this network', { retryAfterMs: blocked });
    const wait = this.budget.take();
    if (wait) throw new BackendError('throttled', 'download budget spent for now', { retryAfterMs: wait });
    const url = `${FILES}/${encodeURIComponent(file.id)}?alt=media&key=${encodeURIComponent(key)}`;
    let res: Response;
    try {
      res = await send(this.fetch, url, { credentials: 'omit' }, file.name);
    } catch (e) {
      // sorry-page: it has no CORS header, so a browser reports it as a network error
      if (!this.keyReadOk) throw e;
      throw this.latch(new BackendError('blocked', `${file.name}: no response after key reads worked, taken as Google's block page`,
        { retryAfterMs: this.rate.blockBackoffMs }));
    }
    if (!res.ok) {
      const e = await errorOf(res, file.name, this.rate.blockBackoffMs);
      throw e.code === 'blocked' ? this.latch(e) : e;
    }
    this.keyReadOk = true;
    const bytes = await bytesOf(res);
    if (file.sha256 && file.sha256 !== await sha256Hex(bytes)) throw new BackendError('checksum', `${file.name}: bytes differ from Drive's checksum`);
    return bytes;
  }
}

async function listPages(get: (page: string) => Promise<FileList>): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let page = '';
  do {
    const r = await get(page);
    out.push(...(r.files ?? []));
    page = r.nextPageToken ?? '';
  } while (page);
  return out;
}

function multipart(parent: string, name: string, bytes: Bytes): { body: Blob; type: string } {
  const b = `trove${Math.random().toString(36).slice(2)}`;
  const meta = JSON.stringify({ name, parents: [parent], mimeType: BYTES_MIME });
  return {
    type: `multipart/related; boundary=${b}`,
    body: new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
      `--${b}\r\nContent-Type: ${BYTES_MIME}\r\n\r\n`, bytes, `\r\n--${b}--\r\n`,
    ]),
  };
}

/** The signed-in owner: `trove/published` (anyone-with-link) and appDataFolder. */
export class DriveOwner implements Owner {
  private published = '';

  constructor(private d: DriveBackend, private tokens: TokenSource) {}

  /** One renewal on 401: GIS tokens can expire or be revoked early. */
  private async call(url: string, init: RequestInit, what: string): Promise<Response> {
    for (let retried = false; ; retried = true) {
      const token = await this.tokens.token(false);
      const res = await send(this.d.fetch, url, { ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${token}` } }, what);
      if (res.status === 401 && !retried) { this.tokens.drop(); continue; }
      if (!res.ok) throw await errorOf(res, what, this.d.rate.blockBackoffMs);
      return res;
    }
  }

  private async api<T>(path: string, what: string, method = 'GET', body?: unknown): Promise<T> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await this.call(`${FILES}${path}`, init, what);
    return (res.status === 204 ? null : await res.json()) as T;
  }

  private list(q: string, what: string, extra: Record<string, string> = {}): Promise<DriveFile[]> {
    return listPages(page => this.api<FileList>(`?${new URLSearchParams({
      q, fields: `nextPageToken,files(${FILE_FIELDS})`, pageSize: '1000', ...extra, ...(page ? { pageToken: page } : {}),
    })}`, what));
  }

  private folders(parent: string, name: string): Promise<DriveFile[]> {
    return this.list(`${qString(parent)} in parents and name=${qString(name)} and mimeType=${qString(FOLDER_MIME)} and trashed=false`,
      `${name} folder`, { orderBy: 'createdTime' });
  }

  /** Two first callers each make one; both converge on the oldest and the newer, empty one is trashed. */
  private async folder(parent: string, name: string): Promise<string> {
    const found = (await this.folders(parent, name))[0];
    if (found) return found.id;
    const made = await this.api<DriveFile>('?fields=id', `${name} folder`, 'POST', { name, mimeType: FOLDER_MIME, parents: [parent] });
    const oldest = (await this.folders(parent, name))[0]?.id ?? made.id;
    if (oldest !== made.id) await this.trash(made.id).catch(() => {});
    return oldest;
  }

  /** Workspace admins can forbid link sharing; that 403 is `sharing_refused`, a rate limit is not. */
  private async share(folderId: string): Promise<void> {
    const path = `/${encodeURIComponent(folderId)}/permissions`;
    try {
      const p = await this.api<{ type?: string; role?: string }>(`${path}/anyoneWithLink?fields=type,role`, 'check sharing');
      if (p?.type === 'anyone' && p.role === 'reader') return;
    } catch (e) {
      if ((e as BackendError).code !== 'notfound') throw e;
    }
    try {
      await this.api(`${path}?fields=id`, 'share folder', 'POST', { type: 'anyone', role: 'reader' });
    } catch (e) {
      const be = e as BackendError;
      if (be.extra?.status === 403 && be.code !== 'blocked') throw new BackendError('sharing_refused', be.message, be.extra);
      throw e;
    }
  }

  private async live(id: string): Promise<boolean> {
    try {
      return !(await this.api<DriveFile>(`/${encodeURIComponent(id)}?fields=id,trashed`, 'published folder')).trashed;
    } catch (e) {
      if ((e as BackendError).code === 'notfound') return false;
      throw e;
    }
  }

  private async usePublished(pub: string): Promise<Account> {
    await this.share(pub);
    this.published = pub;
    return { email: this.tokens.user?.email ?? '', folderId: pub };
  }

  async connect(interactive: boolean, folderId?: string): Promise<Account> {
    await this.tokens.token(interactive);
    if (folderId && await this.live(folderId)) return this.usePublished(folderId);
    const root = await this.folder('root', ROOT_FOLDER);
    return this.usePublished(await this.folder(root, PUBLISHED_FOLDER));
  }

  async newPublished(): Promise<Account> {
    const root = await this.folder('root', ROOT_FOLDER);
    const made = await this.api<DriveFile>('?fields=id', `${PUBLISHED_FOLDER} folder`, 'POST',
      { name: PUBLISHED_FOLDER, mimeType: FOLDER_MIME, parents: [root] });
    return this.usePublished(made.id);
  }

  async readPublished(id: string): Promise<Bytes> {
    return bytesOf(await this.call(`${FILES}/${encodeURIComponent(id)}?alt=media`, {}, 'read published'));
  }

  private async pub(): Promise<string> {
    return this.published || (await this.connect(false)).folderId;
  }

  async listPublished(): Promise<FileMeta[]> {
    const files = await this.list(`${qString(await this.pub())} in parents and trashed=false`, 'list published');
    return files.map(toMeta).filter(f => f.kind !== 'other');
  }

  /** Drive's checksum, read back, must match what was sent. */
  private async verified(f: DriveFile, bytes: Bytes, name: string): Promise<FileMeta> {
    const sha256 = await sha256Hex(bytes);
    const held = f.sha256Checksum
      ?? (await this.api<DriveFile>(`/${encodeURIComponent(f.id)}?fields=sha256Checksum`, name)).sha256Checksum;
    if (held && held !== sha256) throw new BackendError('checksum', `${name}: Drive holds different bytes than were sent`);
    return toMeta({ ...f, name: f.name ?? name, size: f.size ?? String(bytes.length), sha256Checksum: sha256 });
  }

  private async create(parent: string, name: string, bytes: Bytes): Promise<FileMeta> {
    const { body, type } = multipart(parent, name, bytes);
    const res = await this.call(`${UPLOAD}?uploadType=multipart&fields=${FILE_FIELDS}`,
      { method: 'POST', headers: { 'Content-Type': type }, body }, name);
    return this.verified(await res.json() as DriveFile, bytes, name);
  }

  async appendOps(device: string, bytes: Bytes): Promise<FileMeta> {
    if (!DEVICE_RE.test(device)) throw new BackendError('http', `bad device id: ${device}`);
    return this.create(await this.pub(), `ops-${device}-${stamp(this.d.now())}.jsonl.gz`, bytes);
  }

  async writeSnapshot(bytes: Bytes): Promise<FileMeta> {
    return this.create(await this.pub(), `snapshot-${stamp(this.d.now())}.jsonl.gz`, bytes);
  }

  async trash(id: string): Promise<void> {
    await this.api(`/${encodeURIComponent(id)}?fields=id`, 'trash', 'PATCH', { trashed: true });
  }

  async listPrivate(): Promise<FileMeta[]> {
    return (await this.list(`${qString(APPDATA)} in parents and trashed=false`, 'list private', { spaces: APPDATA })).map(toMeta);
  }

  async readPrivate(id: string): Promise<Bytes> {
    return bytesOf(await this.call(`${FILES}/${encodeURIComponent(id)}?alt=media`, {}, 'read private'));
  }

  /** Drive ignores If-Match and sends no ETag, so the held sha256 is the precondition. */
  async writePrivate(name: string, bytes: Bytes, prev?: Held): Promise<FileMeta> {
    const changed = (cur: DriveFile) => new BackendError('changed', `${name} changed in Drive since this browser last held it`,
      { current: { id: cur.id, sha256: cur.sha256Checksum ?? '' } });
    if (prev) {
      let cur: DriveFile | null = null;
      try {
        cur = await this.api<DriveFile>(`/${encodeURIComponent(prev.id)}?fields=id,trashed,sha256Checksum`, name);
      } catch (e) {
        if ((e as BackendError).code !== 'notfound') throw e;
      }
      if (cur && !cur.trashed) {
        if (cur.sha256Checksum && cur.sha256Checksum !== prev.sha256) throw changed(cur);
        const res = await this.call(`${UPLOAD}/${encodeURIComponent(prev.id)}?uploadType=media&fields=${FILE_FIELDS}`,
          { method: 'PATCH', headers: { 'Content-Type': BYTES_MIME }, body: bytes }, name);
        return this.verified(await res.json() as DriveFile, bytes, name);
      }
    }
    const same = (await this.list(`${qString(APPDATA)} in parents and name=${qString(name)} and trashed=false`, name,
      { spaces: APPDATA, orderBy: 'createdTime' }))[0];
    if (same) throw changed(same);
    return this.create(APPDATA, name, bytes);
  }
}
