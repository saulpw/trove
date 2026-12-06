import { encodeOps } from '../core/codec';
import { toBase64url } from '../core/b64';
import { checkRecord, LIMITS, LimitError, normTag, parseOps, scanJsonl, type LinkRec } from '../core/records';
import type { FollowTarget } from '../core/share';
import { BackendError, fileKind, readCapped, sha256Hex, type Backend, type Bytes, type FileMeta } from './types';

interface TroveLine { url?: unknown; added?: unknown; title?: unknown; tags?: unknown; notes?: unknown; thumbnail?: unknown }

const clip = (s: unknown, max: number): string | undefined =>
  typeof s === 'string' && s ? s.slice(0, max) : undefined;

/** Bad tags drop one by one: a site's tag list predates the record limits. */
const cleanTags = (raw: unknown): string => {
  const out = new Set<string>();
  for (const t of typeof raw === 'string' ? raw.split(/\s+/) : []) {
    const n = normTag(t);
    if (n) out.add(n);
  }
  return [...out].slice(0, LIMITS.tags).join(' ');
};

/** Same content, same op ID: a re-read folds as one link, and an edit is a new op. */
async function opId(rec: Omit<LinkRec, 'id'>): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`trove.jsonl\n${JSON.stringify(rec)}`));
  return toBase64url(new Uint8Array(d).slice(0, 16));
}

/** trove.saul.pw's deduplicated `trove.jsonl` as `link` records; lines that fail validation are dropped. */
export async function troveToRecords(jsonl: string, now = Date.now()): Promise<LinkRec[]> {
  const out: LinkRec[] = [];
  await scanJsonl(jsonl, LIMITS.line, async raw => {
    const r = raw as TroveLine | null;
    if (!r || typeof r !== 'object' || typeof r.url !== 'string') return;
    const added = typeof r.added === 'string' ? r.added : '';
    const content = {
      type: 'link' as const,
      ts: Math.max(0, Date.parse(added) || 0),
      url: r.url,
      tags: cleanTags(r.tags),
      title: clip(r.title, LIMITS.title),
      desc: clip(r.notes, LIMITS.desc),
      thumb: typeof r.thumbnail === 'string' ? r.thumbnail : undefined,
    };
    const c = checkRecord({ ...content, id: await opId(content) }, now);
    if (c.ok) out.push(c.rec as LinkRec);
  });
  return out;
}

const isGzip = (b: Bytes): boolean => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** The first non-blank line, when it is a JSON object. */
function firstJson(text: string): Record<string, unknown> | null {
  const line = text.slice(0, LIMITS.line).split('\n').find(l => l.trim());
  try {
    const v = JSON.parse(line ?? '');
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

/** First record line has a `type`: an ops file served uncompressed (or decompressed by the server). */
const isOpsJsonl = (text: string): boolean => typeof firstJson(text)?.type === 'string';

/** `{"trove":"index","v":1}` first: the body lists sibling published files rather than being one. */
function indexHeader(raw: Bytes): Record<string, unknown> | null {
  if (isGzip(raw)) return null;
  const h = firstJson(new TextDecoder().decode(raw.subarray(0, LIMITS.line)));
  return h?.trove === 'index' ? h : null;
}

const SHA_RE = /^[0-9a-f]{64}$/;

/** One index line as a file; null unless it names a published file (no path, so always a sibling) with a size and sha256. */
function indexEntry(raw: unknown): FileMeta | null {
  const e = raw as { name?: unknown; size?: unknown; sha256?: unknown; modified?: unknown } | null;
  if (!e || typeof e !== 'object' || typeof e.name !== 'string' || typeof e.sha256 !== 'string') return null;
  const kind = fileKind(e.name);
  if (kind === 'other' || !SHA_RE.test(e.sha256) || !Number.isSafeInteger(e.size) || (e.size as number) < 0) return null;
  const modified = typeof e.modified === 'string' ? Date.parse(e.modified) || 0 : 0;
  return { id: `url:${e.sha256.slice(0, 32)}`, name: e.name, kind, size: e.size as number, sha256: e.sha256, modified };
}

/** Index lines -> files by ID; a repeated name or sha256 keeps its first entry. */
async function parseIndex(text: string, url: string): Promise<Map<string, FileMeta>> {
  const files = new Map<string, FileMeta>();
  const names = new Set<string>();
  let header = true;
  let total = 0;
  try {
    await scanJsonl(text, LIMITS.line, raw => {
      if (header) { header = false; return; }
      const m = indexEntry(raw);
      if (!m || names.has(m.name) || files.has(m.id)) return;
      names.add(m.name);
      files.set(m.id, m);
      total += m.size;
    });
  } catch (e) {
    throw e instanceof LimitError ? new BackendError('toolarge', `${url}: ${e.message}`) : e;
  }
  if (files.size > LIMITS.files || total > LIMITS.sourceBytes) {
    throw new BackendError('toolarge', `${url}: lists ${files.size} files, ${total} bytes; over the limit`);
  }
  return files;
}

/** A gzipped ops file passes through as is; ops JSONL is re-encoded; anything else is read as trove.jsonl. */
export async function bodyToOps(raw: Bytes, now = Date.now()): Promise<Bytes> {
  if (isGzip(raw)) return raw;
  const text = new TextDecoder().decode(raw);
  return encodeOps(isOpsJsonl(text) ? (await parseOps(text, now)).records : await troveToRecords(text, now));
}

type Listed = { id: string; bytes: Bytes } | Map<string, FileMeta>;

/** A read-only source at one URL: a trove.jsonl or an ops file (one file whose ID follows its body), or an index of sibling published files. */
export class PlainUrlBackend implements Backend {
  readonly owner = null;
  private held = new Map<string, Listed>();
  private fetch: typeof fetch;

  constructor(fetchFn?: typeof fetch) {
    this.fetch = fetchFn ?? ((...a) => fetch(...a));
  }

  private async get(url: string, max: number, cache: RequestCache): Promise<Bytes> {
    let res: Response;
    try {
      res = await this.fetch(url, { credentials: 'omit', cache });
    } catch {
      throw new BackendError('network', `${url}: no response (offline, or refused by CORS)`);
    }
    if (!res.ok) throw new BackendError(res.status === 404 ? 'notfound' : 'http', `${url}: HTTP ${res.status}`, { status: res.status });
    return readCapped(res, max, url);
  }

  async listSource(src: FollowTarget): Promise<FileMeta[]> {
    if (src.kind !== 'url') throw new BackendError('http', `not a URL source: ${src.kind}`);
    const raw = await this.get(src.url, LIMITS.fileBytes, 'no-cache');
    const header = indexHeader(raw);
    if (header) {
      if (header.v !== 1) throw new BackendError('http', `${src.url}: unsupported index version ${String(header.v).slice(0, 20)}`);
      const files = await parseIndex(new TextDecoder().decode(raw), src.url);
      this.held.set(src.url, files);
      return [...files.values()];
    }
    const id = `url:${(await sha256Hex(raw)).slice(0, 32)}`;
    const bytes = await bodyToOps(raw);
    this.held.set(src.url, { id, bytes });
    return [{ id, name: src.url, kind: 'snapshot', size: bytes.length, modified: Date.now() }];
  }

  /** An indexed file by its listed entry (never the caller's), checked against its sha256 and size. */
  private async download(indexUrl: string, file: FileMeta): Promise<Bytes> {
    if (file.size > LIMITS.compressedBytes) throw new BackendError('toolarge', `${file.name}: ${file.size} bytes, over ${LIMITS.compressedBytes}`);
    const raw = await this.get(new URL(file.name, indexUrl).href, LIMITS.compressedBytes, 'default');
    if (raw.length !== file.size || await sha256Hex(raw) !== file.sha256) throw new BackendError('checksum', `${file.name}: bytes differ from the index`);
    return raw;
  }

  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    if (src.kind !== 'url') throw new BackendError('http', `not a URL source: ${src.kind}`);
    const holds = (l: Listed | undefined) => (l instanceof Map ? l.has(file.id) : l?.id === file.id);
    if (!holds(this.held.get(src.url))) await this.listSource(src);
    const now = this.held.get(src.url);
    if (!now || !holds(now)) throw new BackendError('notfound', `${src.url} changed since it was listed`);
    return now instanceof Map ? this.download(src.url, now.get(file.id)!) : now.bytes;
  }
}
