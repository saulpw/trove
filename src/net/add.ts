import { initAutocomplete } from '../autocomplete';
import { createBackend, isFake } from './backend/index';
import type { Backend } from './backend/types';
import { addParams } from './model';
import { OwnTrove, type OwnOptions } from './own';
import { idbQueue, queueDb } from './queue';
import { CHANNEL, rememberedTags, rememberedUser, storage } from './session';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const field = (id: string): HTMLInputElement => $<HTMLInputElement>(id);

const kv = storage(location.search);
let backend: Backend;
let own: OwnTrove | null = null;
let ownOpts: OwnOptions = { storage: kv };

function status(msg: string, cls = ''): void {
  $('add-status').textContent = msg;
  $('add-status').className = cls;
}

async function connect(interactive: boolean): Promise<void> {
  if (!backend.owner) { status('This backend cannot save links.', 'err'); return; }
  try {
    own = await OwnTrove.openToAppend(backend.owner, interactive, ownOpts);
    const tags = rememberedTags(kv);
    initAutocomplete(field('add-tags'), $('add-suggest'), () => tags);
    $('add-connect').hidden = true;
    field('add-submit').disabled = false;
    status(own.account.email ? `Saving to ${own.account.email}'s trove.` : '');
    field('add-tags').focus();
  } catch (e) {
    $('add-connect').hidden = false;
    status(interactive ? `Could not connect Drive: ${(e as Error).message}` : 'Connect Drive to save this link.', interactive ? 'err' : '');
  }
}

function saved(): void {
  if (typeof BroadcastChannel !== 'undefined') new BroadcastChannel(CHANNEL).postMessage('own-changed');
  status('Added.', 'ok');
  document.documentElement.dataset.added = '1';
  setTimeout(() => {
    window.close();
    status('Added.  This window can be closed.', 'ok');
  }, 600);
}

/** Refused for sign-in, the link waits for Reconnect; any other failure lets Add try again. */
function notSaved(o: OwnTrove, e: unknown): void {
  $('add-reconnect').hidden = !o.stalled;
  if (o.stalled) {
    status('Not in Drive yet: Google Drive sign-in needed.  The link is kept on this device and uploads after you reconnect, here or in the app.', 'err');
    return;
  }
  field('add-submit').disabled = false;
  status(`Not saved: ${(e as Error).message}`, 'err');
}

async function submit(): Promise<void> {
  const o = own;
  if (!o) return;
  field('add-submit').disabled = true;
  status('Saving…');
  try {
    const tags = field('add-tags').value.trim();
    const title = field('add-title').value.trim();
    const desc = $<HTMLTextAreaElement>('add-notes').value.trim();
    o.addLink({ url: field('add-url').value.trim(), tags, ...(title ? { title } : {}), ...(desc ? { desc } : {}) });
    await o.flush();
    saved();
  } catch (e) {
    notSaved(o, e);
  }
}

/** The popup first, inside the click; then the link that waited goes out. */
async function reconnect(): Promise<void> {
  const o = own;
  if (!o || !backend.owner) return;
  try {
    await backend.owner.reconnect();
    status('Saving…');
    await o.flush();
    $('add-reconnect').hidden = true;
    saved();
  } catch (e) {
    notSaved(o, e);
  }
}

async function main(): Promise<void> {
  const p = addParams(location.search);
  field('add-url').value = p?.url ?? '';
  field('add-title').value = p?.title ?? '';
  $<HTMLTextAreaElement>('add-notes').value = p?.notes ?? '';
  $('add-form').addEventListener('submit', e => { e.preventDefault(); void submit(); });
  $('add-connect').addEventListener('click', () => { void connect(true); });
  $('add-reconnect').addEventListener('click', () => { void reconnect(); });
  backend = await createBackend(location.search, rememberedUser(kv), kv);
  ownOpts = { storage: kv, queue: await idbQueue(queueDb(isFake(location.search))).catch(() => undefined) };
  if (backend.owner) backend.warm?.();
  await connect(false);
  (window as unknown as { troveAdd: unknown }).troveAdd = isFake(location.search) ? { backend } : undefined;
}

void main();
