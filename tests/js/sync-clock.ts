import { fold, type Folded } from '../../src/net/core/fold';
import type { Clock, SyncEngine } from '../../src/net/sync';

/** Real macrotask turns, so gzip and WebCrypto work on the libuv threadpool can land between timer steps. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
};

/** Manual time: `advance` runs due timers in order, settling async work between them. */
export class TestClock implements Clock {
  private timers = new Map<number, { at: number; fn: () => void }>();
  private n = 0;

  constructor(public t = Date.UTC(2026, 11, 1)) {}

  now = (): number => this.t;

  setTimeout = (fn: () => void, ms: number): number => {
    this.timers.set(++this.n, { at: this.t + Math.max(0, ms), fn });
    return this.n;
  };

  clearTimeout = (id: unknown): void => { this.timers.delete(id as number); };

  sleep = (ms: number): Promise<void> => new Promise(r => this.setTimeout(r, ms));

  pending(): number[] { return [...this.timers.values()].map(t => t.at - this.t).sort((a, b) => a - b); }

  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      let id = 0;
      let at = Infinity;
      for (const [k, v] of this.timers) if (v.at <= end && v.at < at) { id = k; at = v.at; }
      if (!id) break;
      const { fn } = this.timers.get(id)!;
      this.timers.delete(id);
      this.t = Math.max(this.t, at);
      fn();
    }
    this.t = end;
    await settle();
  }
}

/** The engine's latest fold, as its subscribers see it. */
export function foldOf(engine: SyncEngine): () => Folded {
  let current = fold([]);
  engine.subscribe(e => { if (e.type === 'fold') current = e.folded; });
  return () => current;
}
