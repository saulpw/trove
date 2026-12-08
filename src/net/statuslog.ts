import type { KV } from './own';

/** One line of the status log: `ms` is how long its step took, set once the next step starts; `src` is the followed source it is about, named when shown. */
export interface LogEntry { t: number; msg: string; ms?: number; error?: boolean; src?: string }

export const LOG_KEY = 'trove-net-log';
const MAX = 300;

/** A running activity (login, upload, backup): each step shows on the status bar and goes into the log. */
export class Task {
  private last: LogEntry;
  private readonly started: number;
  current: string;

  constructor(private log: StatusLog, readonly name: string, first: string) {
    this.started = log.now();
    this.current = first;
    this.last = log.add({ t: this.started, msg: `${name}: ${first}` });
  }

  step(msg: string): void {
    const t = this.close();
    this.last = this.log.add({ t, msg: `${this.name}: ${msg}` });
    this.current = msg;
  }

  /** The step in progress ends now: its line gets its duration. */
  private close(): number {
    const t = this.log.now();
    this.log.amend(this.last, { ms: t - this.last.t });
    return t;
  }

  done(msg = 'done'): void { this.end(msg, false); }

  fail(e: unknown): void { this.end(`failed: ${e instanceof Error ? e.message : String(e)}`, true); }

  private end(msg: string, error: boolean): void {
    const t = this.close();
    this.log.add({ t, msg: `${this.name}: ${msg}`, ms: t - this.started, ...(error ? { error } : {}) });
    this.log.finish(this);
  }
}

/** The recent status lines, kept in this browser (shared by its tabs) so a reload doesn't lose why something failed. */
export class StatusLog {
  private list: LogEntry[] = [];
  private running: Task[] = [];
  private listeners = new Set<() => void>();

  constructor(private kv: KV | null, readonly now: () => number = Date.now) {
    this.list = this.load();
  }

  private load(): LogEntry[] {
    try {
      const saved = JSON.parse(this.kv?.getItem(LOG_KEY) || '[]');
      if (Array.isArray(saved)) return saved.filter(e => e && typeof e.t === 'number' && typeof e.msg === 'string').slice(-MAX);
    } catch { /* none, or storage blocked */ }
    return this.list;
  }

  /** Re-read first, so lines another tab wrote stay. */
  private save(change: (list: LogEntry[]) => void): void {
    this.list = this.load();
    change(this.list);
    if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX);
    try { this.kv?.setItem(LOG_KEY, JSON.stringify(this.list)); } catch { /* storage blocked or full */ }
    this.changed();
  }

  start(name: string, first: string): Task {
    const t = new Task(this, name, first);
    this.running.push(t);
    this.changed();
    return t;
  }

  /** A one-off line, outside any task. */
  note(msg: string, error = false, src?: string): void {
    this.add({ t: this.now(), msg, ...(error ? { error } : {}), ...(src ? { src } : {}) });
  }

  add(e: LogEntry): LogEntry {
    this.save(list => list.push(e));
    return e;
  }

  /** Change a line this tab added (matched by time and text, since a re-read makes new objects). */
  amend(e: LogEntry, change: Partial<LogEntry>): void {
    Object.assign(e, change);
    this.save(list => {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].t === e.t && list[i].msg === e.msg) { list[i] = { ...list[i], ...change }; break; }
      }
    });
  }

  finish(t: Task): void {
    this.running = this.running.filter(x => x !== t);
    this.changed();
  }

  entries(): readonly LogEntry[] { return this.list; }

  /** The newest running task, for the bar. */
  active(): Task | null { return this.running[this.running.length - 1] ?? null; }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void { for (const fn of this.listeners) fn(); }
}
