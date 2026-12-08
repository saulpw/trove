import type { Owner } from './backend/types';
import { Archive } from './archive';
import { archiveFold, archiveLinks } from './archive-view';
import type { Folded } from './core/fold';
import { netLinks, type NetLink, type NetOptions } from './model';
import type { OwnTrove } from './own';
import type { StatusLog } from './statuslog';
import type { SyncEngine } from './sync';

const CHECK_MS = 10 * 60_000;
const FIRST_CHECK_MS = 60_000;

export interface ArchiveHost {
  engine: SyncEngine;
  own(): OwnTrove | null;
  render(): void;
  log: StatusLog;
}

const $ = (id: string): HTMLElement => document.getElementById(id)!;

let host: ArchiveHost;
let archive: Archive | null = null;
let showArchive = false;
let archived: Folded | null = null;

/** Wire the live/archive toggle and the backup controls; call once the engine exists. */
export function initArchive(h: ArchiveHost): void {
  host = h;
  h.engine.subscribe(e => { if (e.type === 'fold') archived = null; });
  showArchive = ($('view-select') as HTMLSelectElement).value === 'archive';
  $('view-select').addEventListener('change', e => {
    showArchive = (e.target as HTMLSelectElement).value === 'archive';
    h.render();
  });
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
  const restoring = archive.restore(host.engine, own.follows()).catch(e => {
    host.log.note(`backup: could not read it: ${(e as Error).message}`, true);
  });
  // only a source this device has never listed takes a seed; otherwise the read runs in the background
  const known = new Set(host.engine.dump().filter(d => d.listedAt > 0).map(d => d.id));
  if (own.follows().some(f => !known.has(f.source))) await restoring;
  setTimeout(maybeBackup, FIRST_CHECK_MS);
  setInterval(maybeBackup, CHECK_MS);
}

function maybeBackup(): void {
  const st = host.engine.status();
  if (archive?.due() && !host.own()?.stalled && !st.queued && !st.downloading) void backupNow();
}

export async function backupNow(): Promise<void> {
  if (!archive) return;
  const task = host.log.start('backup', 'writing');
  try {
    await archive.backup(host.engine, new Set(host.own()?.follows().map(f => f.source)));
    archived = null;
    const info = archive.info;
    task.done(info ? `${info.sources} sources, ${info.records} records, ${Math.max(1, Math.round(info.bytes / 1024))} KB` : 'done');
  } catch (e) {
    task.fail(e);
  }
  host.render();
}
