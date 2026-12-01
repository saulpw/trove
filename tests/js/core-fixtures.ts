import type { AliasRec, DeleteRec, LinkRec, MetaRec, Rec, SaveRec, Vote, VoteRec } from '../../src/net/core/records';
import type { SourceOps } from '../../src/net/core/fold';

let n = 0;
const nextId = () => `op${String(++n).padStart(8, '0')}`;

export const U = (path: string) => `https://example.com/${path}`;

export const link = (path: string, tags: string, ts: number, extra: Partial<LinkRec> = {}): LinkRec =>
  ({ type: 'link', id: nextId(), url: U(path), tags, ts, title: path, ...extra });
export const save = (path: string, via: string, ts: number, extra: Partial<SaveRec> = {}): SaveRec =>
  ({ type: 'save', id: nextId(), url: U(path), via, ts, ...extra });
export const vote = (path: string, tag: string, v: Vote, ts: number, extra: Partial<VoteRec> = {}): VoteRec =>
  ({ type: 'vote', id: nextId(), url: U(path), tag, v, ts, ...extra });
export const alias = (from: string, to: string, v: Vote, ts: number): AliasRec =>
  ({ type: 'alias', id: nextId(), from, to, v, ts });
export const del = (path: string, ts: number): DeleteRec => ({ type: 'delete', id: nextId(), url: U(path), ts });
export const meta = (path: string, title: string, ts: number): MetaRec => ({ type: 'meta', id: nextId(), url: U(path), title, ts });

export const src = (author: string, records: Rec[], source = `drive:${author}`): SourceOps => ({ author, source, records });
