/** Download limits for anonymous Drive reads; live, so a change applies to the next read.  Source: .meta/spikes/dtrove-probe.md. */
export const RATE = {
  /** key `alt=media` reads allowed per rolling window, under grayroom's lowest observed trip (~30) */
  keyPerWindow: 25,
  windowMs: 15 * 60_000,
  /** how long to stop key reads after Google's block page when it gives no Retry-After */
  blockBackoffMs: 30 * 60_000,
  /** try drive.usercontent.google.com before key reads */
  ucEnabled: true,
  ucConcurrency: 4,
  /** consecutive usercontent failures after which it is off until ucRetryMs passes */
  ucMaxFailures: 3,
  ucRetryMs: 60 * 60_000,
};

export type RateConfig = typeof RATE;

export interface BudgetState { keyLeft: number; nextKeyAt: number; blockedUntil: number }

/** Rolling-window count of key reads plus the block latch. */
export class KeyBudget {
  private reads: number[] = [];
  private blockedUntil = 0;

  constructor(private rate: RateConfig, private now: () => number) {}

  blockedFor(): number { return Math.max(0, this.blockedUntil - this.now()); }

  block(ms: number): void { this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms); }

  /** 0 when a read is allowed (and counted), else ms until the oldest counted read leaves the window. */
  take(): number {
    const t = this.now();
    this.reads = this.reads.filter(r => r > t - this.rate.windowMs);
    if (this.reads.length >= this.rate.keyPerWindow) return this.reads[0] + this.rate.windowMs - t;
    this.reads.push(t);
    return 0;
  }

  state(): BudgetState {
    const t = this.now();
    const live = this.reads.filter(r => r > t - this.rate.windowMs);
    const keyLeft = Math.max(0, this.rate.keyPerWindow - live.length);
    return { keyLeft, nextKeyAt: keyLeft ? t : live[0] + this.rate.windowMs, blockedUntil: this.blockedUntil };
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
