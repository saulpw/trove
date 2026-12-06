import { createBackend } from './backend/index';
import type { Backend } from './backend/types';
import { troveToRecords } from './backend/plainurl';
import { OwnTrove } from './own';
import { idbQueue, queueDb } from './queue';
import { CHANNEL, rememberedProvider, rememberedUser, storage } from './session';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const kv = storage(location.search);
let backend: Backend;
let own: OwnTrove | null = null;

function status(msg: string): void { $('status').textContent = msg; }

async function text(): Promise<string> {
  const file = $<HTMLInputElement>('import-file').files?.[0];
  return file ? file.text() : $<HTMLTextAreaElement>('import-text').value;
}

/** Silent first; logged out, the login link retries from a click. */
async function run(interactive: boolean): Promise<void> {
  const recs = await troveToRecords(await text());
  if (!recs.length) { status('No links found.'); return; }
  if (!backend.owner) { status('This site cannot save links.'); return; }
  try {
    own ??= await OwnTrove.openToAppend(backend.owner, interactive, { storage: kv, queue: await idbQueue(queueDb(false)).catch(() => undefined) });
  } catch (e) {
    $('login').hidden = false;
    status(interactive ? (e as Error).message : '');
    return;
  }
  $('login').hidden = true;
  status('Importing...');
  const n = own.importLinks(recs);
  try {
    await own.flush();
  } catch (e) {
    if (!own.stalled) { status((e as Error).message); return; }
    await backend.owner.reconnect();
    await own.flush();
  }
  if (typeof BroadcastChannel !== 'undefined') new BroadcastChannel(CHANNEL).postMessage('own-changed');
  status(`Imported ${n} of ${recs.length} links.`);
}

async function main(): Promise<void> {
  backend = await createBackend(location.search, rememberedUser(kv), kv);
  backend.warm?.();
  $('import-form').addEventListener('submit', e => { e.preventDefault(); void run(false).catch(err => status((err as Error).message)); });
  $('login').addEventListener('click', e => {
    e.preventDefault();
    // a Nextcloud popup opens inside the click, before run() awaits the file
    const p = rememberedProvider(kv);
    const signing = p?.kind === 'nc' && p.mode === 'popup' && backend.owner ? backend.owner.reconnect() : Promise.resolve();
    void signing.then(() => run(true)).catch(err => status((err as Error).message));
  });
}

void main();
