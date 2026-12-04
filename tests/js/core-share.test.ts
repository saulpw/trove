import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatFollow, parseFollow, sourceId } from '../../src/net/core/share';

const FOLDER = '1AbC_dEf-GhIjKlMnOpQrStUvWxYz0123';
const KEY = 'k'.repeat(43);
const APP = 'https://dtrove--trove.netlify.app/';

test('drive follow links roundtrip with and without a key', () => {
  for (const t of [{ kind: 'drive', folderId: FOLDER } as const, { kind: 'drive', folderId: FOLDER, key: KEY } as const]) {
    const link = formatFollow(t, APP);
    assert.deepEqual(parseFollow(link), t);
  }
  assert.equal(formatFollow({ kind: 'drive', folderId: FOLDER, key: KEY }, APP), `${APP}#follow=${FOLDER}.${KEY}`);
});

test('plain-URL sources roundtrip through the fragment', () => {
  const t = { kind: 'url', url: 'https://trove.saul.pw/trove.jsonl?x=1&y=2' } as const;
  const link = formatFollow(t, APP);
  assert.equal(link, `${APP}#follow=https%3A%2F%2Ftrove.saul.pw%2Ftrove.jsonl%3Fx%3D1%26y%3D2`);
  assert.deepEqual(parseFollow(link), t);
});

test('accepted input shapes', () => {
  const t = { kind: 'drive', folderId: FOLDER, key: KEY };
  assert.deepEqual(parseFollow(`#follow=${FOLDER}.${KEY}`), t);
  assert.deepEqual(parseFollow(`follow=${FOLDER}.${KEY}`), t);
  assert.deepEqual(parseFollow(`  ${FOLDER}.${KEY}\n`), t);
  assert.deepEqual(parseFollow(`https://other.host/app#x=1&follow=${FOLDER}`), { kind: 'drive', folderId: FOLDER });
  assert.deepEqual(parseFollow('https://trove.saul.pw/trove.jsonl'), { kind: 'url', url: 'https://trove.saul.pw/trove.jsonl' });
  assert.equal(formatFollow({ kind: 'drive', folderId: FOLDER }, `${APP}#old`), `${APP}#follow=${FOLDER}`);
});

test('a Drive folder URL follows the folder', () => {
  const t = { kind: 'drive', folderId: FOLDER };
  for (const u of [`https://drive.google.com/drive/folders/${FOLDER}`, `https://drive.google.com/drive/folders/${FOLDER}?usp=sharing`,
    `https://drive.google.com/drive/u/1/folders/${FOLDER}`, `https://drive.google.com/open?id=${FOLDER}`]) {
    assert.deepEqual(parseFollow(u), t, u);
  }
  assert.deepEqual(parseFollow('https://drive.google.com/file/d/x'), { kind: 'url', url: 'https://drive.google.com/file/d/x' });
});

test('malformed links are rejected', () => {
  for (const bad of ['', 'short', `${FOLDER}.shortkey`, `${FOLDER}.${KEY}x`, `#follow=${FOLDER}/x`, '#follow=%E0%A4%A',
    '#follow=javascript%3Aalert(1)', 'javascript:alert(1)', `#follow=ftp%3A%2F%2Fa.com%2F`, 'https://app/#follow=']) {
    assert.equal(parseFollow(bad), null, bad);
  }
});

test('source ids ignore the key', () => {
  assert.equal(sourceId({ kind: 'drive', folderId: FOLDER, key: KEY }), `drive:${FOLDER}`);
  assert.equal(sourceId({ kind: 'url', url: 'https://a.com/x' }), 'url:https://a.com/x');
});

test('a vocabulary mark rides in the fragment and is not part of the source id', () => {
  const t = { kind: 'url', url: 'https://trove.saul.pw/net/vocab/trove.jsonl.gz', vocab: true } as const;
  const link = formatFollow(t, APP);
  assert.equal(link, `${APP}#follow=https%3A%2F%2Ftrove.saul.pw%2Fnet%2Fvocab%2Ftrove.jsonl.gz&vocab=1`);
  assert.deepEqual(parseFollow(link), t);
  assert.deepEqual(parseFollow(`#vocab=1&follow=${FOLDER}.${KEY}`), { kind: 'drive', folderId: FOLDER, key: KEY, vocab: true });
  assert.deepEqual(parseFollow(`#follow=${FOLDER}&vocab=0`), { kind: 'drive', folderId: FOLDER });
  assert.equal(sourceId(t), 'url:https://trove.saul.pw/net/vocab/trove.jsonl.gz');
});
