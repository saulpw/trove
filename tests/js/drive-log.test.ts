import './domstub';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeOps, exportKey, generateKey } from '../../src/net/core/codec';
import { DriveBackend } from '../../src/net/backend/drive';
import { driveLogLines } from '../../scripts/drive_log';
import { fakeDriveFetch, KEY, newDrive, sharedFolder } from './backend-fakedrive';
import { link, save, vote } from './core-fixtures';

const FOLDER = 'publishedfolder01';
const T = Date.UTC(2026, 11, 1);

test('new live links and saves become add lines; logged, deleted, and vote-only URLs do not', async () => {
  const key = await generateKey();
  const kept = link('/kept', 'games', T + 1, { title: 'Kept' });
  const records = [
    kept,
    link('/new', 'games retro', T + 3, { title: 'Café', desc: 'a note', thumb: 'https://example.com/t.png' }),
    save('/saved', 'drive', T + 2, { title: 'Saved', tags: 'books' }),
    link('/gone', 'x', T + 4),
    { type: 'delete' as const, id: 'del-gone', url: link('/gone', '', 0).url, ts: T + 5 },
    vote('/voted', 'games', 1, T + 6),
  ];
  const d = newDrive();
  sharedFolder(d, FOLDER, { 'ops-dev-1.jsonl.gz': await encodeOps(records, key), 'notes.txt': new Uint8Array([1]) });
  const reader = new DriveBackend({ config: async () => ({ driveKey: KEY, googleClientId: '' }), fetch: fakeDriveFetch(d) });
  const log = `${JSON.stringify({ op: 'delete', url: `${kept.url}?utm_source=x` })}\n`;

  const target = { kind: 'drive', folderId: FOLDER, key: await exportKey(key) } as const;
  const { lines, live } = await driveLogLines(reader, target, await reader.listSource(target), log, 'saul');

  assert.equal(live, 3);
  assert.deepEqual(lines.map(l => JSON.parse(l).url), [records[2], records[1]].map(r => (r as { url: string }).url));
  assert.equal(lines[1], `{"op": "add", "url": "${records[1].url}", "added": "2026-12-01T00:00:00.003Z", "title": "Caf\\u00e9", "tags": "games retro", "notes": "a note", "thumbnail": "https://example.com/t.png", "submitted_by": "saul"}`);
  assert.equal(JSON.parse(lines[0]).tags, 'books');
});
