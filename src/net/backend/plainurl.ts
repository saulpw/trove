import { encodeOps } from '../core/codec';
import { toBase64url } from '../core/b64';
import { checkRecord, LIMITS, normTag, parseOps, type LinkRec } from '../core/records';
import type { FollowTarget } from '../core/share';
import { BackendError, sha256Hex, type Backend, type Bytes, type FileMeta } from './types';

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
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let r: TroveLine;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || typeof r.url !== 'string') continue;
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
  }
  return out;
}

const isGzip = (b: Bytes): boolean => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** First record line has a `type`: an ops file served uncompressed (or decompressed by the server). */
function isOpsJsonl(text: string): boolean {
  const line = text.slice(0, LIMITS.line).split('\n').find(l => l.trim());
  try { return typeof JSON.parse(line ?? '')?.type === 'string'; } catch { return false; }
}

/** A gzipped ops file passes through as is; ops JSONL is re-encoded; anything else is read as trove.jsonl. */
export async function bodyToOps(raw: Bytes, now = Date.now()): Promise<Bytes> {
  if (isGzip(raw)) return raw;
  const text = new TextDecoder().decode(raw);
  return encodeOps(isOpsJsonl(text) ? parseOps(text, now).records : await troveToRecords(text, now));
}

/** A read-only source at one URL (a trove.jsonl or an ops file); each distinct body is one file. */
export class PlainUrlBackend implements Backend {
  readonly owner = null;
  private held = new Map<string, { id: string; bytes: Bytes }>();
  private fetch: typeof fetch;

  constructor(fetchFn?: typeof fetch) {
    this.fetch = fetchFn ?? ((...a) => fetch(...a));
  }

  private async get(url: string): Promise<{ id: string; raw: Bytes }> {
    let res: Response;
    try {
      res = await this.fetch(url, { credentials: 'omit', cache: 'no-cache' });
    } catch {
      throw new BackendError('network', `${url}: no response (offline, or refused by CORS)`);
    }
    if (!res.ok) throw new BackendError(res.status === 404 ? 'notfound' : 'http', `${url}: HTTP ${res.status}`, { status: res.status });
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.length > LIMITS.fileBytes) throw new BackendError('http', `${url}: over ${LIMITS.fileBytes} bytes`);
    return { id: `url:${(await sha256Hex(raw)).slice(0, 32)}`, raw };
  }

  /** The listing is the download: one file whose ID changes with its body. */
  async listSource(src: FollowTarget): Promise<FileMeta[]> {
    if (src.kind !== 'url') throw new BackendError('http', `not a URL source: ${src.kind}`);
    const { id, raw } = await this.get(src.url);
    const bytes = await bodyToOps(raw);
    this.held.set(src.url, { id, bytes });
    return [{ id, name: src.url, kind: 'snapshot', size: bytes.length, modified: Date.now() }];
  }

  async readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> {
    if (src.kind !== 'url') throw new BackendError('http', `not a URL source: ${src.kind}`);
    const held = this.held.get(src.url);
    if (held?.id === file.id) return held.bytes;
    await this.listSource(src);
    const now = this.held.get(src.url)!;
    if (now.id !== file.id) throw new BackendError('notfound', `${src.url} changed since it was listed`);
    return now.bytes;
  }
}
