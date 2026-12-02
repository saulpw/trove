import { LIMITS } from '../core/records';
import type { FollowTarget } from '../core/share';
import type { AppConfig, TokenSource } from './google';
import { KeyBudget, RATE, type BudgetStore, type RateConfig } from './rate';
import {
  BackendError, fileKind, readCapped, sha256Hex, stamp,
  type Account, type Backend, type Bytes, type FileMeta, type Held, type Owner,
} from './types';

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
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

export const BLOCK_PAGE = 'blockPage';
const RETRY_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded']);
/** Backoff before each retry of a rate limit, or of a GET's 5xx; each gets up to half again as jitter. */
export const BACKOFF_MS = [1000, 2000, 4000, 8000];

/** Why Drive refused: `errors[0].reason`, else a `details[].reason` (API key refusals), else the status; HTML is Google's block page. */
export function errorReason(text: string, contentType: string): string {
  if (/html/i.test(contentType)) return BLOCK_PAGE;
  try {
    const e = JSON.parse(text).error ?? {};
    const detail = Array.isArray(e.details) ? e.details.map((x: { reason?: string }) => x?.reason).find(Boolean) : '';
    return String(e.errors?.[0]?.reason || detail || e.status || '');
  } catch {
    return '';
  }
}

const retryable = (status: number, reason: string, method: string): boolean =>
  status === 429 || (status === 403 && RETRY_REASONS.has(reason)) || (status >= 500 && method === 'GET');

function refusal(status: number, reason: string, what: string, blockMs: number): BackendError {
  const extra = { status, reason };
  const msg = `${what}: Drive HTTP ${status}${reason ? ` ${reason}` : ''}`;
  if (status === 404) return new BackendError('notfound', msg, extra);
  if (reason === BLOCK_PAGE && status < 500) return new BackendError('blocked', msg, { ...extra, retryAfterMs: blockMs });
  if (reason === 'API_KEY_HTTP_REFERRER_BLOCKED') {
    return new BackendError('setup', `${what}: this site's Drive API key refuses requests from this address (${reason})`, extra);
  }
  if (reason === 'dailyLimitExceeded') return new BackendError('quota', `${what}: this site's daily Drive API quota is spent (${reason})`, extra);
  if (status === 429 || /RateLimitExceeded$/i.test(reason)) {
    return new BackendError('throttled', msg, { ...extra, retryAfterMs: 2 * BACKOFF_MS[BACKOFF_MS.length - 1] });
  }
  if (status === 401 || status === 400 || status === 403) return new BackendError('auth', msg, extra);
  return new BackendError('http', msg, extra);
}

/** An ok response, after backoff retries; a refusal is thrown classified. */
async function send(d: DriveBackend, url: string, init: RequestInit, what: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await d.fetch(url, init);
    } catch {
      throw new BackendError('network', `${what}: no response (offline, or refused by CORS)`);
    }
    if (res.ok) return res;
    const reason = errorReason(await res.text().catch(() => ''), res.headers.get('content-type') ?? '');
    if (attempt >= BACKOFF_MS.length || !retryable(res.status, reason, init.method ?? 'GET')) {
      throw refusal(res.status, reason, what, d.rate.blockBackoffMs);
    }
    await d.sleep(BACKOFF_MS[attempt] * (1 + Math.random() / 2));
  }
}

const bytesOf = (res: Response, what: string): Promise<Bytes> => readCapped(res, LIMITS.compressedBytes, what);

export interface DriveDeps {
  config: () => Promise<AppConfig>;
  /** the owner's token client; without it the backend only reads */
  tokens?: TokenSource;
  rate?: RateConfig;
  /** where the key budget lives; localStorage shares it across tabs */
  budgetStore?: BudgetStore;
  /** a plain folder under `trove/` in place of appDataFolder, for test accounts without drive.appdata */
  privateFolder?: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Google Drive: anyone reads a shared folder by API key; the owner writes with a drive.file token. */
export class DriveBackend implements Backend {
  readonly owner: DriveOwner | null;
  readonly rate: RateConfig;
  readonly budget: KeyBudget;
  private cfg: Promise<AppConfig> | null = null;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(readonly deps: DriveDeps) {
    this.rate = deps.rate ?? RATE;
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this.budget = new KeyBudget(this.rate, this.now, deps.budgetStore);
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
      const res = await send(this, `${FILES}?${q}`, { credentials: 'omit' }, 'list folder');
      return res.json() as Promise<FileList>;
    });
    if (!files.length) await this.folderLive(src.folderId, key);
    return files.map(toMeta).filter(f => f.kind !== 'other');
  }

  /** Drive lists a trashed or deleted folder as empty, never 404; only the folder's own metadata tells. */
  private async folderLive(id: string, key: string): Promise<void> {
    const q = new URLSearchParams({ fields: 'id,trashed', key });
    const res = await send(this, `${FILES}/${encodeURIComponent(id)}?${q}`, { credentials: 'omit' }, 'check folder');
    if ((await res.json() as DriveFile).trashed) throw new BackendError('notfound', 'check folder: the folder is in the trash');
  }

  private latch(what: string): BackendError {
    this.budget.block(this.rate.blockBackoffMs);
    return new BackendError('blocked', `${what}: Google is rate-limiting downloads from this network`, { retryAfterMs: this.budget.blockedFor() });
  }

  /** A metadata call by key, which Google's download block spares: true when it answers. */
  private async answers(id: string, key: string): Promise<boolean> {
    try {
      return (await this.fetch(`${FILES}/${encodeURIComponent(id)}?fields=id&key=${encodeURIComponent(key)}`, { credentials: 'omit' })).ok;
    } catch {
      return false;
    }
  }

  /** A counted key read, verified against the listing's sha256Checksum. */
  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    if (src.kind !== 'drive') throw new BackendError('http', `not a Drive source: ${src.kind}`);
    if (file.size > LIMITS.compressedBytes) throw new BackendError('toolarge', `${file.name}: ${file.size} bytes, over ${LIMITS.compressedBytes}`);
    const key = await this.key();
    const refused = this.budget.take();
    if (refused) {
      const msg = refused.code === 'blocked' ? 'Google is rate-limiting downloads from this network' : 'download budget spent for now';
      throw new BackendError(refused.code, msg, { retryAfterMs: refused.waitMs });
    }
    let res: Response;
    try {
      res = await send(this, `${FILES}/${encodeURIComponent(file.id)}?alt=media&key=${encodeURIComponent(key)}`, { credentials: 'omit' }, file.name);
    } catch (e) {
      const be = e as BackendError;
      if (be.code === 'blocked' || be.extra.status === 429) throw this.latch(file.name);
      // block-page: it carries no CORS header, so only a metadata call tells it from offline
      if (be.code === 'network' && await this.answers(file.id, key)) throw this.latch(file.name);
      if (be.code === 'network') throw new BackendError('network', `${file.name}: no response (offline?)`);
      throw be;
    }
    this.budget.ok();
    const bytes = await bytesOf(res, file.name);
    if (!file.sha256 || file.sha256 !== await sha256Hex(bytes)) throw new BackendError('checksum', `${file.name}: bytes differ from Drive's checksum`);
    return bytes;
  }
}

async function listPages(get: (page: string) => Promise<FileList>): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let page = '';
  do {
    const r = await get(page);
    out.push(...(r.files ?? []));
    if (out.length > LIMITS.files) throw new BackendError('toolarge', `folder holds over ${LIMITS.files} files`);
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
  private privateSpace: Promise<{ parent: string; spaces: string }> | null = null;

  constructor(private d: DriveBackend, private tokens: TokenSource) {}

  /** One renewal on 401: GIS tokens can expire or be revoked early. */
  private async call(url: string, init: RequestInit, what: string): Promise<Response> {
    for (let retried = false; ; retried = true) {
      const token = await this.tokens.token(false);
      try {
        return await send(this.d, url, { ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${token}` } }, what);
      } catch (e) {
        if ((e as BackendError).extra?.status !== 401 || retried) throw e;
        this.tokens.drop();
      }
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

  /** Workspace admins can forbid link sharing; that 403 is `sharing_refused`, a rate limit is `throttled`. */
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
      if (be.code === 'auth' && be.extra.status === 403) throw new BackendError('sharing_refused', be.message, be.extra);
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

  async reconnect(): Promise<void> {
    await this.tokens.renew();
  }

  async newPublished(): Promise<Account> {
    const root = await this.folder('root', ROOT_FOLDER);
    const made = await this.api<DriveFile>('?fields=id', `${PUBLISHED_FOLDER} folder`, 'POST',
      { name: PUBLISHED_FOLDER, mimeType: FOLDER_MIME, parents: [root] });
    return this.usePublished(made.id);
  }

  async readPublished(id: string): Promise<Bytes> {
    return bytesOf(await this.call(`${FILES}/${encodeURIComponent(id)}?alt=media`, {}, 'read published'), 'read published');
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

  /** No retry, renewal, or checksum read-back: the page is going away. */
  keepalive(space: 'published' | 'private', name: string, bytes: Bytes): Promise<FileMeta> | null {
    const token = this.tokens.cached?.();
    const parent = space === 'published' ? this.published : this.d.deps.privateFolder ? '' : APPDATA;
    if (!token || !parent) return null;
    const { body, type } = multipart(parent, name, bytes);
    return this.d.fetch(`${UPLOAD}?uploadType=multipart&fields=${FILE_FIELDS}`, {
      method: 'POST', keepalive: true, body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': type },
    }).then(async res => {
      if (!res.ok) throw new BackendError('http', `${name}: Drive HTTP ${res.status}`, { status: res.status });
      return toMeta(await res.json() as DriveFile);
    });
  }

  async trash(id: string): Promise<void> {
    await this.api(`/${encodeURIComponent(id)}?fields=id`, 'trash', 'PATCH', { trashed: true });
  }

  private space(): Promise<{ parent: string; spaces: string }> {
    const name = this.d.deps.privateFolder;
    this.privateSpace ??= name
      ? this.folder('root', ROOT_FOLDER).then(root => this.folder(root, name)).then(parent => ({ parent, spaces: 'drive' }))
        .catch(e => { this.privateSpace = null; throw e; })
      : Promise.resolve({ parent: APPDATA, spaces: APPDATA });
    return this.privateSpace;
  }

  async listPrivate(): Promise<FileMeta[]> {
    const { parent, spaces } = await this.space();
    return (await this.list(`${qString(parent)} in parents and trashed=false`, 'list private', { spaces })).map(toMeta);
  }

  async readPrivate(id: string): Promise<Bytes> {
    return bytesOf(await this.call(`${FILES}/${encodeURIComponent(id)}?alt=media`, {}, 'read private'), 'read private');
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
    const { parent, spaces } = await this.space();
    const same = (await this.list(`${qString(parent)} in parents and name=${qString(name)} and trashed=false`, name,
      { spaces, orderBy: 'createdTime' }))[0];
    if (same) throw changed(same);
    return this.create(parent, name, bytes);
  }
}
