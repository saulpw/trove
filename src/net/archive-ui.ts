import type { Owner } from './backend/types';
import { Archive } from './archive';
import { archiveFold, archiveLinks } from './archive-view';
import type { Folded } from './core/fold';
import { ago, netLinks, type NetLink, type NetOptions } from './model';
import type { OwnTrove } from './own';
import type { SyncEngine } from './sync';

const CHECK_MS = 10 * 60_000;
const FIRST_CHECK_MS = 60_000;

export interface ArchiveHost {
  engine: SyncEngine;
  own(): OwnTrove | null;
  render(): void;
}

const $ = (id: string): HTMLElement => document.getElementById(id)!;

let host: ArchiveHost;
let archive: Archive | null = null;
let showArchive = false;
let archived: Folded | null = null;
let state = '';

/** Wire the live/archive toggle and the backup controls; call once the engine exists. */
export function initArchive(h: ArchiveHost): void {
  host = h;
  h.engine.subscribe(e => { if (e.type === 'fold') archived = null; });
  $('view-select').addEventListener('change', e => {
    showArchive = (e.target as HTMLSelectElement).value === 'archive';
    h.render();
  });
  $('backup-now').addEventListener('click', () => { void backupNow(); });
}

/** Links for the current view: the live fold, or everything ever seen with the gone ones marked. */
export function viewLinks(live: Folded, filter: readonly string[], o: NetOptions = {}): NetLink[] {
  if (!showArchive) return netLinks(live, filter, o);
  archived ??= archiveFold(host.engine.dump(), archive?.extras() ?? new Map(), host.own()?.records());
  const vanished = new Set(host.engine.status().sources.filter(s => s.vanished).map(s => s.id));
  return archiveLinks(archived, live, vanished, filter, o);
}

/** Before the engine takes the owner's follows: seed whatever the archive covers, then back up weekly while open. */
export async function connectArchive(owner: Owner, own: OwnTrove): Promise<void> {
  archive = new Archive(owner, own.device);
  try {
    await archive.restore(host.engine, own.follows());
  } catch (e) {
    state = `Could not read the backup: ${(e as Error).message}`;
  }
  setTimeout(maybeBackup, FIRST_CHECK_MS);
  setInterval(maybeBackup, CHECK_MS);
}

function maybeBackup(): void {
  const st = host.engine.status();
  if (archive?.due() && !host.own()?.stalled && !st.queued && !st.downloading) void backupNow();
}

async function backupNow(): Promise<void> {
  if (!archive) return;
  state = 'Backing up…';
  renderBackup();
  try {
    await archive.backup(host.engine, new Set(host.own()?.follows().map(f => f.source)));
    state = '';
    archived = null;
  } catch (e) {
    state = `Backup failed; it will retry: ${(e as Error).message}`;
  }
  host.render();
}

export function renderBackup(): void {
  if (!host) return;
  const info = archive?.info;
  const kb = info ? Math.max(1, Math.round(info.bytes / 1024)) : 0;
  $('backup-status').textContent = state || (!host.own()
    ? 'Connect Drive to keep a private backup of everything your follows publish.'
    : info
      ? `Last backup ${ago(info.at, Date.now())}: ${info.sources} sources, ${info.records} records, ${kb} KB.`
      : 'Last backup: never.');
  $('backup-now').hidden = !archive || state === 'Backing up…';
}
