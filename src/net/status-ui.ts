import { esc } from '../render';
import type { LogEntry, StatusLog } from './statuslog';
import type { SyncStatus } from './sync';

const $ = (id: string): HTMLElement => document.getElementById(id)!;

/** A source's current name, so a line logged before its profile arrived still shows it. */
let label: (id: string) => string = id => id;
const text = (e: LogEntry): string => (e.src ? `${label(e.src)}: ${e.msg}` : e.msg);

/** The status bar: a running task's current step, else cold-start download progress, else the last log line.  A click opens the log. */
export function renderStatus(log: StatusLog, p: { have: number; files: number; label: string } | null): void {
  const box = $('progress');
  const bar = $('progress-bar') as HTMLProgressElement;
  const task = log.active();
  const last = log.entries()[log.entries().length - 1];
  let line = '';
  bar.hidden = !task && !p;
  if (task) {
    bar.removeAttribute('value');
    line = `${task.name}: ${task.current}…`;
  } else if (p) {
    bar.max = Math.max(1, p.files);
    bar.value = p.have;
    line = p.label;
  } else if (last) {
    line = text(last);
  }
  box.classList.toggle('idle', !task && !p);
  box.classList.toggle('error', !task && !p && !!last?.error);
  $('progress-label').textContent = line;
  box.hidden = !line;
  if (!$('status-panel').hidden) renderList(log);
}

function renderList(log: StatusLog): void {
  const rows = [...log.entries()].reverse().map(e => {
    const time = new Date(e.t).toLocaleTimeString([], { hour12: false });
    const took = e.ms === undefined ? '' : ` <span class="status-ms">${e.ms < 1000 ? `${e.ms} ms` : `${(e.ms / 1000).toFixed(1)} s`}</span>`;
    return `<li${e.error ? ' class="error"' : ''}><span class="status-time">${esc(time)}</span> ${esc(text(e))}${took}</li>`;
  });
  $('status-list').innerHTML = rows.join('') || '<li>Nothing yet.</li>';
}

/** The bar and the notice open the log; `rerender` runs on every log change; `name` labels sources. */
export function initStatusUi(log: StatusLog, rerender: () => void, name: (id: string) => string): void {
  label = name;
  const panel = $('status-panel');
  const open = (): void => { panel.hidden = false; renderList(log); };
  $('progress').addEventListener('click', open);
  $('notice').addEventListener('click', open);
  $('status-close').addEventListener('click', () => { panel.hidden = true; });
  panel.addEventListener('click', e => { if (e.target === panel) panel.hidden = true; });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') panel.hidden = true; });
  log.subscribe(rerender);
}

interface Seen { error: string; vanished: boolean; fetched: number }
const seen = new Map<string, Seen>();
let lastNotice: string | null = null;

/** Sync goes into the log as it changes: new files downloaded, a listing error, a vanished folder, a download block. */
export function logSync(log: StatusLog, st: SyncStatus): void {
  for (const s of st.sources) {
    const was = seen.get(s.id);
    const now: Seen = { error: s.lastError?.message ?? '', vanished: s.vanished, fetched: s.fetched };
    seen.set(s.id, now);
    if (now.error && now.error !== was?.error) log.note(now.error, true, s.id);
    if (now.vanished && !was?.vanished) log.note('folder gone (deleted or unshared)', true, s.id);
    const n = s.fetched - (was?.fetched ?? 0);
    if (n > 0) log.note(`downloaded ${n} file${n === 1 ? '' : 's'}`, false, s.id);
  }
  if (st.notice && st.notice !== lastNotice) log.note(st.notice, true);
  lastNotice = st.notice;
}
