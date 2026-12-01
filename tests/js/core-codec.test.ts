import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodecError, decodeOps, encodeOps, exportKey, generateKey, importKey } from '../../src/net/core/codec';
import { LIMITS } from '../../src/net/core/records';
import { del, link, vote } from './core-fixtures';

const records = [link('a', 'games retro', 10, { desc: 'ünïcødé ✓' }), vote('b', '', -1, 11), del('c', 12)];

const code = async (p: Promise<unknown>, expected: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof CodecError && e.code === expected);
};

const gzip = async (text: string) =>
  new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

test('roundtrip without encryption is plain gzip', async () => {
  const bytes = await encodeOps(records);
  assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b]);
  assert.deepEqual(await decodeOps(bytes), { records, rejected: 0 });
});

test('roundtrip with encryption, key through base64url', async () => {
  const key = await generateKey();
  const s = await exportKey(key);
  assert.match(s, /^[A-Za-z0-9_-]{43}$/);
  const bytes = await encodeOps(records, key);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'TRE1');
  assert.deepEqual(await decodeOps(bytes, await importKey(s)), { records, rejected: 0 });
  assert.notDeepEqual(bytes, await encodeOps(records, key));
});

test('empty op set roundtrips', async () => {
  assert.deepEqual(await decodeOps(await encodeOps([])), { records: [], rejected: 0 });
});

test('wrong key, missing key, and unexpected plaintext fail with codes', async () => {
  const bytes = await encodeOps(records, await generateKey());
  await code(decodeOps(bytes, await generateKey()), 'decrypt');
  await code(decodeOps(bytes), 'needkey');
  const tampered = bytes.slice();
  tampered[tampered.length - 1] ^= 1;
  await code(decodeOps(tampered, await importKey(await exportKey(await generateKey()))), 'decrypt');
  await code(decodeOps(await encodeOps(records), await generateKey()), 'unexpected-plain');
});

test('bad key strings are refused', async () => {
  for (const s of ['', 'abc', 'A'.repeat(42), 'A'.repeat(43) + '!', 'A'.repeat(44)]) await code(importKey(s), 'badkey');
});

test('garbage and truncated gzip fail as format errors', async () => {
  await code(decodeOps(new TextEncoder().encode('{"type":"link"}')), 'format');
  const gz = await encodeOps(records);
  await code(decodeOps(gz.slice(0, gz.length - 10)), 'format');
});

test('decompression bomb stops at the byte limit', async () => {
  const bomb = await gzip(' '.repeat(LIMITS.fileBytes + 1));
  assert.ok(bomb.length < LIMITS.compressedBytes);
  await code(decodeOps(bomb), 'toolarge');
});

test('oversized compressed input is refused before decoding', async () => {
  await code(decodeOps(new Uint8Array(LIMITS.compressedBytes + 1)), 'toolarge');
});

test('hostile records inside a valid file are counted, not fatal', async () => {
  const text = [JSON.stringify(records[0]), JSON.stringify({ ...records[0], id: 'zzzzzzzzzz', url: 'javascript:alert(1)' }), '[[[[[[[['].join('\n');
  const r = await decodeOps(await gzip(text));
  assert.equal(r.records.length, 1);
  assert.equal(r.rejected, 2);
});
