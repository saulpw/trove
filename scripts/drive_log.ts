import { decodeOps, importKey } from '../src/net/core/codec';
import { fold } from '../src/net/core/fold';
import { normUrl, type Rec } from '../src/net/core/records';
import { targetKey, type FollowTarget } from '../src/net/core/share';
import type { FileMeta, Reader } from '../src/net/backend/types';

/** Python's json.dumps: `", "` and `": "` separators, non-ASCII as \uXXXX, so new lines match the log's. */
function pyJson(o: Record<string, string>): string {
  const str = (s: string) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `{${Object.entries(o).map(([k, v]) => `${str(k)}: ${str(v)}`).join(', ')}}`;
}

/** Every URL the log ever named, any op: a link deleted from the log stays deleted. */
function loggedUrls(logJsonl: string): Set<string> {
  const out = new Set<string>();
  for (const line of logJsonl.split('\n')) {
    if (!line.trim()) continue;
    const u = normUrl((JSON.parse(line) as { url?: unknown }).url);
    if (u) out.add(u);
  }
  return out;
}

/** The listed files' live links and saves that the log never named, as `add` lines, oldest first. */
export async function driveLogLines(reader: Reader, target: FollowTarget, files: readonly FileMeta[], logJsonl: string, submittedBy: string): Promise<{ lines: string[]; live: number }> {
  const key = targetKey(target) ? await importKey(targetKey(target)) : undefined;
  const records: Rec[] = [];
  for (const f of files) {
    if (f.kind === 'other') continue;
    records.push(...(await decodeOps(await reader.readFile(target, f), key)).records);
  }
  const known = loggedUrls(logJsonl);
  const live = [...fold([{ author: 'me', source: 'drive', records }]).entries.values()]
    .map(byAuthor => byAuthor.get('me')!)
    .filter(e => !e.deleted);
  const lines = live
    .filter(e => !known.has(normUrl(e.url) ?? e.url))
    .sort((a, b) => a.rec.ts - b.rec.ts)
    .map(({ url, rec }) => {
      const o: Record<string, string> = { op: 'add', url, added: new Date(rec.ts).toISOString() };
      if (rec.title) o.title = rec.title;
      o.tags = rec.tags ?? '';
      if (rec.desc) o.notes = rec.desc;
      if (rec.thumb) o.thumbnail = rec.thumb;
      o.submitted_by = submittedBy;
      return pyJson(o);
    });
  return { lines, live: live.length };
}
