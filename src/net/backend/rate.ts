/** Download limits for anonymous Drive reads; live, so a change applies to the next read.  Source: .meta/spikes/dtrove-probe.md. */
export const RATE = {
  /** key `alt=media` reads per rolling window: two-thirds of the lowest trip seen (150) */
  keyPerWindow: 100,
  /** the same for the first window after a block clears, when Google trips at about half */
  keyPerWindowAfterBlock: 50,
  windowMs: 15 * 60_000,
  /** no key reads for this long after a block */
  blockBackoffMs: 30 * 60_000,
  /** then one probe read this often until one succeeds */
  probeIntervalMs: 10 * 60_000,
};

export type RateConfig = typeof RATE;

export interface BudgetState { keyLeft: number; nextKeyAt: number; blocked: boolean; blockedUntil: number }

/** The slice of `localStorage` the shared budget needs. */
export interface BudgetStore { getItem(key: string): string | null; setItem(key: string, value: string): void }

/** localStorage key: every tab on this origin spends from one budget, as they share one IP. */
export const BUDGET_KEY = 'trove-net-key-budget';

interface Shared {
  /** times of counted key reads, oldest first */
  reads: number[];
  blocked: boolean;
  /** while blocked: no key read before this; the first one after it is the probe */
  blockedUntil: number;
  /** the reduced window after a block ends here */
  afterBlockUntil: number;
}

export function memoryBudgetStore(): BudgetStore {
  const m = new Map<string, string>();
  return { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } };
}

const isNums = (a: unknown): a is number[] => Array.isArray(a) && a.every(n => typeof n === 'number' && Number.isFinite(n));

export type Refusal = { code: 'blocked' | 'throttled'; waitMs: number };

/** Rolling-window count of key reads plus the block latch, read and written through `store` on every call. */
export class KeyBudget {
  constructor(private rate: RateConfig, private now: () => number, private store: BudgetStore = memoryBudgetStore()) {}

  private load(): Shared {
    let raw: Partial<Shared> = {};
    try { raw = JSON.parse(this.store.getItem(BUDGET_KEY) ?? '{}') ?? {}; } catch { /* unreadable: start fresh */ }
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const t = this.now();
    return {
      reads: isNums(raw.reads) ? raw.reads.filter(r => r > t - this.rate.windowMs && r <= t) : [],
      blocked: raw.blocked === true,
      blockedUntil: num(raw.blockedUntil),
      afterBlockUntil: num(raw.afterBlockUntil),
    };
  }

  private save(s: Shared): void {
    try { this.store.setItem(BUDGET_KEY, JSON.stringify(s)); } catch { /* storage full or blocked */ }
  }

  private limit(s: Shared, t: number): number {
    return t < s.afterBlockUntil ? this.rate.keyPerWindowAfterBlock : this.rate.keyPerWindow;
  }

  blockedFor(): number {
    const s = this.load();
    return s.blocked ? Math.max(0, s.blockedUntil - this.now()) : 0;
  }

  /** null when a read may go now (counted; while blocked it is the probe, which pushes the next one out), else why not. */
  take(): Refusal | null {
    const s = this.load();
    const t = this.now();
    if (s.blocked) {
      if (t < s.blockedUntil) return { code: 'blocked', waitMs: s.blockedUntil - t };
      s.blockedUntil = t + this.rate.probeIntervalMs;
    } else {
      const max = this.limit(s, t);
      if (s.reads.length >= max) return { code: 'throttled', waitMs: s.reads[s.reads.length - max] + this.rate.windowMs - t };
    }
    s.reads.push(t);
    this.save(s);
    return null;
  }

  /** Google refused a key read: back off `ms`, or one probe interval when already blocked. */
  block(ms: number): void {
    const s = this.load();
    const t = this.now();
    s.blockedUntil = Math.max(s.blockedUntil, t + (s.blocked ? this.rate.probeIntervalMs : ms));
    s.blocked = true;
    this.save(s);
  }

  /** A key read succeeded: any block is over, and the next window runs at the reduced budget. */
  ok(): void {
    const s = this.load();
    if (!s.blocked) return;
    this.save({ ...s, blocked: false, blockedUntil: 0, afterBlockUntil: this.now() + this.rate.windowMs });
  }

  state(): BudgetState {
    const s = this.load();
    const t = this.now();
    const max = this.limit(s, t);
    const keyLeft = s.blocked ? 0 : Math.max(0, max - s.reads.length);
    const nextKeyAt = s.blocked ? Math.max(t, s.blockedUntil) : keyLeft ? t : s.reads[s.reads.length - max] + this.rate.windowMs;
    return { keyLeft, nextKeyAt, blocked: s.blocked, blockedUntil: s.blocked ? s.blockedUntil : 0 };
  }
}

/** At most `max()` callers inside `run` at once; `max` is read per call so it stays tunable. */
export function limiter(max: () => number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    while (active >= Math.max(1, max())) await new Promise<void>(r => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  };
}
