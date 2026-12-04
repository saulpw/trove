import { toBase64url } from './b64';

export type Vote = 1 | -1 | 0;

interface Base { id: string; ts: number }

/** A later link record for the same URL is an edit: absent fields are unchanged, '' clears one. */
export interface LinkRec extends Base {
  type: 'link';
  url: string;
  title?: string;
  desc?: string;
  thumb?: string;
  tags?: string;
  noreshare?: boolean;
  /** when first added, on a record compaction merged from edits */
  added?: number;
}
export interface SaveRec extends Base { type: 'save'; url: string; via: string; title?: string; tags?: string; desc?: string; thumb?: string; added?: number }
export interface VoteRec extends Base { type: 'vote'; url: string; tag: string; v: Vote; title?: string }
export interface AliasRec extends Base { type: 'alias'; from: string; to: string; v: Vote }
export interface DeleteRec extends Base { type: 'delete'; url: string }
export interface MetaRec extends Base { type: 'meta'; url: string; title?: string; desc?: string; thumb?: string }
/** One field of the author's own profile; '' clears it. */
export interface ProfileRec extends Base { type: 'profile'; field: ProfileField; value: string }

export type Rec = LinkRec | SaveRec | VoteRec | AliasRec | DeleteRec | MetaRec | ProfileRec;
export type RecType = Rec['type'];

/** field -> longest value */
export const PROFILE_FIELDS = { name: 40 } as const;
export type ProfileField = keyof typeof PROFILE_FIELDS;

export const LIMITS = {
  id: 64,
  url: 2048,
  title: 500,
  desc: 4000,
  tag: 64,
  tags: 50,
  via: 256,
  line: 16 * 1024,
  /** lines per file, and records per source across its files */
  records: 100_000,
  fileBytes: 16 * 1024 * 1024,
  compressedBytes: 4 * 1024 * 1024,
  /** files in one source's listing, and their total listed size */
  files: 1000,
  sourceBytes: 32 * 1024 * 1024,
  futureMs: 86_400_000,
  /** parse work between yields to the page, and in all for one file */
  sliceMs: 10,
  parseMs: 5000,
};

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TAG_RE = /^[^\s/\u0000-\u001f\u007f]+$/u;

const TRACKING = new Set([
  'fbclid', 'gclid', 'gclsrc', 'msclkid', 'twclid', 'dclid', 'yclid',
  'mc_eid', 'mc_cid', '_ga', '_gl', 's_kwcid',
]);

export function newOpId(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** http(s) only, tracking params stripped; null when not a usable link URL. */
export function normUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > LIMITS.url) return null;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  for (const k of [...u.searchParams.keys()]) {
    if (k.startsWith('utm_') || TRACKING.has(k)) u.searchParams.delete(k);
  }
  const out = u.toString().replace(/\?(?=#|$)/, '');
  return out.length > LIMITS.url ? null : out;
}

export function normTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toLowerCase();
  return t.length <= LIMITS.tag && TAG_RE.test(t) ? t : null;
}

/** Space-separated tag list; any invalid tag or more than LIMITS.tags rejects the whole list. */
export function normTags(raw: unknown, allowEmpty = true): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    const t = normTag(p);
    if (t === null) return null;
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > LIMITS.tags || (!allowEmpty && !out.length)) return null;
  return out.join(' ');
}

export const splitTags = (tags: string | undefined): string[] => (tags ? tags.split(' ').filter(Boolean) : []);

const text = (raw: unknown, max: number): string | undefined | null => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return typeof raw === 'string' && raw.length <= max ? raw : null;
};

const optUrl = (raw: unknown): string | undefined => (raw ? normUrl(raw) ?? undefined : undefined);

/** Like `text`, but '' survives: in a link record it clears the field. */
const field = (raw: unknown, max: number): string | undefined | null => (raw === '' ? '' : text(raw, max));

const isVote = (v: unknown): v is Vote => v === 1 || v === -1 || v === 0;

export type Checked = { ok: true; rec: Rec } | { ok: false; error: string };

/** Cleaned copy or an error; an invalid thumb is dropped rather than rejecting the record. */
export function checkRecord(raw: unknown, now = Date.now()): Checked {
  const bad = (error: string): Checked => ({ ok: false, error });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('not an object');
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return bad('id');
  if (typeof r.ts !== 'number' || !Number.isSafeInteger(r.ts) || r.ts < 0) return bad('ts');
  if (r.ts > now + LIMITS.futureMs) return bad('ts in the future');
  const base = { id: r.id, ts: r.ts };
  const added = r.added === undefined ? undefined : Number.isSafeInteger(r.added) && (r.added as number) >= 0 && (r.added as number) <= r.ts ? r.added as number : null;
  if (added === null) return bad('added');

  const needUrl = (): string | null => normUrl(r.url);
  const title = text(r.title, LIMITS.title);
  if (title === null) return bad('title');

  switch (r.type) {
    case 'link': {
      const url = needUrl();
      if (!url) return bad('url');
      const tags = r.tags === undefined ? undefined : normTags(r.tags);
      if (tags === null) return bad('tags');
      const linkTitle = field(r.title, LIMITS.title);
      if (linkTitle === null) return bad('title');
      const desc = field(r.desc, LIMITS.desc);
      if (desc === null) return bad('desc');
      const rec: LinkRec = { type: 'link', ...base, url };
      if (linkTitle !== undefined) rec.title = linkTitle;
      if (desc !== undefined) rec.desc = desc;
      if (tags !== undefined) rec.tags = tags;
      const thumb = r.thumb === '' ? '' : optUrl(r.thumb);
      if (thumb !== undefined) rec.thumb = thumb;
      if (r.noreshare === true) rec.noreshare = true;
      if (added !== undefined) rec.added = added;
      return { ok: true, rec };
    }
    case 'save': {
      const url = needUrl();
      if (!url) return bad('url');
      if (typeof r.via !== 'string' || !r.via || r.via.length > LIMITS.via) return bad('via');
      const tags = r.tags === undefined ? '' : normTags(r.tags);
      if (tags === null) return bad('tags');
      const rec: SaveRec = { type: 'save', ...base, url, via: r.via };
      if (title) rec.title = title;
      if (tags) rec.tags = tags;
      const desc = field(r.desc, LIMITS.desc);
      if (desc === null) return bad('desc');
      if (desc !== undefined) rec.desc = desc;
      const thumb = r.thumb === '' ? '' : optUrl(r.thumb);
      if (thumb !== undefined) rec.thumb = thumb;
      if (added !== undefined) rec.added = added;
      return { ok: true, rec };
    }
    case 'vote': {
      const url = needUrl();
      if (!url) return bad('url');
      const tag = r.tag === '' ? '' : normTag(r.tag);
      if (tag === null) return bad('tag');
      if (!isVote(r.v)) return bad('v');
      const rec: VoteRec = { type: 'vote', ...base, url, tag, v: r.v };
      if (title) rec.title = title;
      return { ok: true, rec };
    }
    case 'alias': {
      const from = normTag(r.from);
      if (!from) return bad('from');
      const to = normTags(r.to, false);
      if (!to) return bad('to');
      const targets = splitTags(to).filter(t => t !== from);
      if (!targets.length) return bad('to');
      if (!isVote(r.v)) return bad('v');
      return { ok: true, rec: { type: 'alias', ...base, from, to: targets.join(' '), v: r.v } };
    }
    case 'delete': {
      const url = needUrl();
      if (!url) return bad('url');
      return { ok: true, rec: { type: 'delete', ...base, url } };
    }
    case 'meta': {
      const url = needUrl();
      if (!url) return bad('url');
      const desc = text(r.desc, LIMITS.desc);
      if (desc === null) return bad('desc');
      const rec: MetaRec = { type: 'meta', ...base, url };
      if (title) rec.title = title;
      if (desc) rec.desc = desc;
      const thumb = optUrl(r.thumb);
      if (thumb) rec.thumb = thumb;
      return { ok: true, rec };
    }
    case 'profile': {
      if (typeof r.field !== 'string' || !Object.prototype.hasOwnProperty.call(PROFILE_FIELDS, r.field)) return bad('field');
      const field = r.field as ProfileField;
      if (typeof r.value !== 'string') return bad('value');
      const value = r.value.trim().replace(/\s+/g, ' ');
      if (value.length > PROFILE_FIELDS[field] || /[\u0000-\u001f\u007f]/.test(value)) return bad('value');
      return { ok: true, rec: { type: 'profile', ...base, field, value } };
    }
    default:
      return bad('type');
  }
}

export interface Parsed { records: Rec[]; rejected: number }

export class LimitError extends Error {}

const tick = (): number => globalThis.performance?.now() ?? Date.now();
const yieldToPage = (): Promise<void> => new Promise(r => setTimeout(r, 0));

/** Each JSON line of `text` to `each`, yielding to the page every LIMITS.sliceMs.  -> lines rejected (over `maxLine`, not JSON); LimitError past the file limits. */
export async function scanJsonl(text: string, maxLine: number, each: (raw: unknown, line: string) => void | Promise<void>): Promise<number> {
  if (text.length > LIMITS.fileBytes) throw new LimitError('file too large');
  let rejected = 0;
  let lines = 0;
  let busy = 0;
  let from = tick();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (++lines > LIMITS.records) throw new LimitError('too many records');
    if ((lines & 63) === 0) {
      const t = tick();
      if (busy + t - from > LIMITS.parseMs) throw new LimitError('took too long to read');
      if (t - from > LIMITS.sliceMs) {
        busy += t - from;
        await yieldToPage();
        from = tick();
      }
    }
    if (line.length > maxLine) { rejected++; continue; }
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { rejected++; continue; }
    const p = each(raw, line);
    if (p) await p;
  }
  return rejected;
}

/** Parse JSONL, dropping bad lines; a file over LIMITS.records, LIMITS.fileBytes, or LIMITS.parseMs throws LimitError. */
export async function parseOps(jsonl: string, now = Date.now()): Promise<Parsed> {
  const records: Rec[] = [];
  let invalid = 0;
  const rejected = await scanJsonl(jsonl, LIMITS.line, raw => {
    const c = checkRecord(raw, now);
    if (c.ok) records.push(c.rec); else invalid++;
  });
  return { records, rejected: rejected + invalid };
}

export const formatOps = (records: readonly Rec[]): string =>
  records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
