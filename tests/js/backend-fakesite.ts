import { PlainUrlBackend } from '../../src/net/backend/plainurl';
import { sha256Hex, type Bytes } from '../../src/net/backend/types';

export const INDEX_URL = 'https://pages.example/trove/index.jsonl';
export const sibling = (name: string) => new URL(name, INDEX_URL).href;

export const HEADER = { trove: 'index', v: 1 };
export const indexBody = (entries: unknown[], header: unknown = HEADER): string =>
  [header, ...entries].map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';

export const entryFor = async (name: string, bytes: Bytes, extra: object = {}) =>
  ({ name, size: bytes.length, sha256: await sha256Hex(bytes), ...extra });

/** A static host: `files` by absolute URL, 404 for the rest; `gets` records every fetch. */
export function fakeSite(files: Record<string, string | Bytes>) {
  const gets: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    gets.push(url);
    if (init?.credentials !== 'omit') throw new Error('credentials must be omitted');
    const body = files[url];
    return body === undefined ? new Response('', { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;
  return { gets, files, plain: new PlainUrlBackend(fetchFn) };
}
