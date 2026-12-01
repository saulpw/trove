// usage: node build_vocab.js TAGS.md OUT.jsonl.gz [TS_MS]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeOps } from '../src/net/core/codec';
import { tagsMdToAliases } from '../src/net/core/tagsmd';

async function main(): Promise<void> {
  const [src, out, tsArg] = process.argv.slice(2);
  if (!src || !out) throw new Error('usage: build_vocab TAGS.md OUT.jsonl.gz [TS_MS]');
  const ts = Number(tsArg) || 0;
  const { records, errors } = await tagsMdToAliases(readFileSync(src, 'utf8'), ts);
  for (const e of errors) console.error(e);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, await encodeOps(records));
  console.log(`${out}: ${records.length} aliases`);
  if (errors.length) process.exitCode = 1;
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
