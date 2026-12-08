// usage: node drive_links.js FOLLOW_LINK_FILE API_KEY_FILE TROVE_LOG [LISTING_STATE]
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DriveBackend } from '../src/net/backend/drive';
import { parseFollow } from '../src/net/core/share';
import { driveLogLines } from './drive_log';

async function main(): Promise<void> {
  const [linkFile, keyFile, log, stateFile] = process.argv.slice(2);
  if (!linkFile || !keyFile || !log) throw new Error('usage: drive_links FOLLOW_LINK_FILE API_KEY_FILE TROVE_LOG [LISTING_STATE]');
  const target = parseFollow(readFileSync(linkFile, 'utf8'));
  if (target?.kind !== 'drive') throw new Error(`${linkFile}: not a Drive follow link`);
  const driveKey = readFileSync(keyFile, 'utf8').trim();
  // referer: the key only answers requests from the site
  const fetchFn: typeof fetch = (input, init = {}) => fetch(input, { ...init, headers: { ...init.headers as Record<string, string>, Referer: 'https://goodlinks.pw/' } });
  const reader = new DriveBackend({ config: async () => ({ driveKey, googleClientId: '' }), fetch: fetchFn });
  const files = await reader.listSource(target);
  const listing = files.map(f => `${f.id} ${f.sha256 ?? f.modified}`).sort().join('\n');
  if (stateFile && existsSync(stateFile) && readFileSync(stateFile, 'utf8') === listing) return;
  const { lines, live } = await driveLogLines(reader, target, files, readFileSync(log, 'utf8'), 'saul');
  if (lines.length) appendFileSync(log, lines.map(l => `${l}\n`).join(''));
  if (stateFile) writeFileSync(stateFile, listing);
  console.log(`${live} links on Drive, ${lines.length} new to ${log}`);
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
