import { toBase64url } from './b64';
import { checkRecord, normTag, normTags, type AliasRec } from './records';

export interface TagsMdAliases { records: AliasRec[]; errors: string[] }

const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim().replace(/^`|`$/g, ''));

/** Same alias, same op ID: a rebuild of an unchanged TAGS.md publishes identical bytes. */
async function opId(from: string, to: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`TAGS.md\n${from}\n${to}`));
  return toBase64url(new Uint8Array(d).slice(0, 16));
}

/** The `| tag | also shows under |` table under TAGS.md's `## Aliases` heading, as +1 alias records stamped `ts`. */
export async function tagsMdToAliases(md: string, ts: number): Promise<TagsMdAliases> {
  const records: AliasRec[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let inSection = false;
  let header = true;
  for (const [i, line] of md.split('\n').entries()) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = /^##\s+aliases\s*$/i.test(line.trim());
      header = true;
      continue;
    }
    if (!inSection || !line.trim().startsWith('|')) continue;
    if (header || /^\|[\s|:-]+\|?$/.test(line.trim())) { header = false; continue; }
    const [rawFrom = '', rawTo = ''] = cells(line);
    const from = normTag(rawFrom);
    const to = normTags(rawTo, false);
    const where = `TAGS.md:${i + 1}`;
    if (!from || !to) { errors.push(`${where}: not a tag and a tag list: ${line.trim()}`); continue; }
    if (seen.has(from)) { errors.push(`${where}: ${from} is aliased twice; keeping the first`); continue; }
    const c = checkRecord({ type: 'alias', id: await opId(from, to), ts, from, to, v: 1 }, ts);
    if (!c.ok) { errors.push(`${where}: ${c.error}`); continue; }
    seen.add(from);
    records.push(c.rec as AliasRec);
  }
  return { records, errors };
}
