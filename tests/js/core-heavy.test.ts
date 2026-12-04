import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, type SourceOps } from '../../src/net/core/fold';
import { view } from '../../src/net/core/score';
import { aliasResolver } from '../../src/net/core/aliases';
import type { Rec } from '../../src/net/core/records';

const SOURCES = 300;
const LINKS = 500;
const LOAD_BUDGET_MS = 1000;
const TAG_VIEW_BUDGET_MS = 500;

function mulberry32(seed: number) {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function generate(): SourceOps[] {
  const r = mulberry32(42);
  const pick = (n: number) => Math.floor(r() ** 2 * n);
  const out: SourceOps[] = [];
  let id = 0;
  const op = () => `heavy${String(++id).padStart(10, '0')}`;
  for (let s = 0; s < SOURCES; s++) {
    const records: Rec[] = [];
    for (let i = 0; i < LINKS; i++) {
      const url = r() < 0.3 ? `https://popular.example/${pick(1000)}` : `https://site${Math.floor(r() * 2000)}.example/${Math.floor(r() * 50)}`;
      const tags = [...new Set([`t${pick(200)}`, `t${pick(200)}`, `t${pick(200)}`])].join(' ');
      records.push({ type: 'link', id: op(), url, title: `link ${i}`, tags, ts: 1e12 + i });
      if (i % 5 === 0) records.push({ type: 'vote', id: op(), url, tag: `t${pick(200)}`, v: r() < 0.8 ? 1 : -1, ts: 1e12 + i + 1 });
      if (i % 50 === 0) records.push({ type: 'delete', id: op(), url, ts: 1e12 + i + 2 });
    }
    for (let a = 0; a < 5; a++) records.push({ type: 'alias', id: op(), from: `t${pick(200)}`, to: `t${pick(200)} x${a}`, v: 1, ts: 1e12 });
    out.push({ author: `a${s}`, source: `drive:a${s}`, records });
  }
  return out;
}

test(`heavy fold + score: ${SOURCES} sources x ${LINKS} links fold + root view under ${LOAD_BUDGET_MS}ms`, () => {
  const sources = generate();
  const t0 = performance.now();
  const f = fold(sources);
  const t1 = performance.now();
  const expand = aliasResolver(f, 'a0', ['a1', 'a2']);
  const root = view(f, [], { expand, self: 'a0' });
  const t2 = performance.now();
  const tagged = view(f, ['t0'], { expand, self: 'a0' });
  const t3 = performance.now();
  const load = t2 - t0;
  console.log(`heavy: ${sources.reduce((n, s) => n + s.records.length, 0)} records, ${root.length} urls, ` +
    `${tagged.length} on /t0; fold ${(t1 - t0).toFixed(0)}ms, root view ${(t2 - t1).toFixed(0)}ms, ` +
    `tag view ${(t3 - t2).toFixed(0)}ms`);
  assert.ok(root.length > 10_000);
  assert.ok(tagged.length > 0);
  assert.ok(load < LOAD_BUDGET_MS, `fold + root view took ${load.toFixed(0)}ms`);
  assert.ok(t3 - t2 < TAG_VIEW_BUDGET_MS, `tag view took ${(t3 - t2).toFixed(0)}ms`);
});
