import { createBackend, isFake } from './backend/index';
import type { Backend } from './backend/types';
import { addParams } from './model';
import { OwnTrove, type OwnOptions } from './own';
import { idbQueue, queueDb } from './queue';
import { CHANNEL, markLogin, rememberedProvider, rememberedUser, storage } from './session';

const $ = (id: string): HTMLElement => document.getElementById(id)!;

const kv = storage(location.search);
const link = addParams(location.search);
let backend: Backend;
let own: OwnTrove | null = null;
let ownOpts: OwnOptions = { storage: kv };

function status(msg: string, cls = ''): void {
  $('status').textContent = msg;
  $('status').className = `msg ${cls}`;
}

function showLogin(show: boolean): void {
  $('login').hidden = !show;
}

/** A refused app password can't be typed here; the main page takes it, and sends whatever this popup queued. */
function pastedAgain(): boolean {
  const p = rememberedProvider(kv);
  if (p?.kind !== 'nc' || p.mode !== 'pasted') return false;
  showLogin(false);
  status(`Nextcloud refused the app password: enter it again on ${location.host}${own ? ', which sends this link' : ', then add the link again'}.`, 'err');
  return true;
}

function added(): void {
  if (typeof BroadcastChannel !== 'undefined') new BroadcastChannel(CHANNEL).postMessage('own-changed');
  document.documentElement.dataset.added = '1';
  status('Added! Closing...', 'ok');
  setTimeout(() => window.close(), 800);
  setTimeout(() => status('Added! You can close this tab.', 'ok'), 1200);
}

/** Sends what waits; a lapsed login keeps it on this device until the login link is clicked. */
async function flush(o: OwnTrove): Promise<void> {
  try {
    await o.flush();
    showLogin(false);
    added();
  } catch (e) {
    if (o.stalled && pastedAgain()) return;
    showLogin(o.stalled);
    status(o.stalled ? 'Login expired.' : (e as Error).message, 'err');
  }
}

async function submit(interactive: boolean): Promise<void> {
  if (!link || !backend.owner) { status('Missing parameters', 'err'); return; }
  if (own?.stalled) {
    try { await backend.owner.reconnect(); } catch (e) { status((e as Error).message, 'err'); return; }
    status('Submitting...');
    await flush(own);
    return;
  }
  try {
    own ??= await OwnTrove.openToAppend(backend.owner, interactive, ownOpts);
  } catch (e) {
    if (pastedAgain()) return;
    showLogin(true);
    status(interactive ? (e as Error).message : '', interactive ? 'err' : '');
    return;
  }
  markLogin(true);
  showLogin(false);
  status('Submitting...');
  own.addLink({ url: link.url, tags: link.tags, ...(link.title ? { title: link.title } : {}), ...(link.notes ? { desc: link.notes } : {}) });
  await flush(own);
}

async function main(): Promise<void> {
  if (!link) { status('Missing parameters', 'err'); return; }
  $('login').addEventListener('click', e => { e.preventDefault(); void submit(true); });
  backend = await createBackend(location.search, rememberedUser(kv), kv);
  ownOpts = { storage: kv, queue: await idbQueue(queueDb(isFake(location.search))).catch(() => undefined) };
  backend.warm?.();
  await submit(false);
  (window as unknown as { troveAdd: unknown }).troveAdd = isFake(location.search) ? { backend } : undefined;
}

void main();
