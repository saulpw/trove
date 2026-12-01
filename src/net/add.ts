import { initAutocomplete } from '../autocomplete';
import { createBackend } from './backend/index';
import type { Backend } from './backend/types';
import type { LinkRec } from './core/records';
import { addParams, tagNames } from './model';
import { OwnTrove } from './own';
import { CHANNEL, followTags, rememberedUser, storage } from './session';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const field = (id: string): HTMLInputElement => $<HTMLInputElement>(id);

const kv = storage(location.search);
let backend: Backend;
let own: OwnTrove | null = null;

function status(msg: string, cls = ''): void {
  $('add-status').textContent = msg;
  $('add-status').className = cls;
}

async function connect(interactive: boolean): Promise<void> {
  if (!backend.owner) { status('This backend cannot save links.', 'err'); return; }
  try {
    own = await OwnTrove.open(backend.owner, interactive, { storage: kv });
    const mine = tagNames(own.records().filter((r): r is LinkRec => r.type === 'link'));
    const tags = [...new Set([...mine, ...followTags(kv)])];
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
    if (typeof BroadcastChannel !== 'undefined') new BroadcastChannel(CHANNEL).postMessage('own-changed');
    status('Added.', 'ok');
    document.documentElement.dataset.added = '1';
    setTimeout(() => {
      window.close();
      status('Added.  This window can be closed.', 'ok');
    }, 600);
  } catch (e) {
    field('add-submit').disabled = false;
    status(`Not saved: ${(e as Error).message}`, 'err');
  }
}

async function main(): Promise<void> {
  const p = addParams(location.search);
  field('add-url').value = p?.url ?? '';
  field('add-title').value = p?.title ?? '';
  $<HTMLTextAreaElement>('add-notes').value = p?.notes ?? '';
  $('add-form').addEventListener('submit', e => { e.preventDefault(); void submit(); });
  $('add-connect').addEventListener('click', () => { void connect(true); });
  backend = await createBackend(location.search, rememberedUser(kv), kv);
  $('add-connect').addEventListener('pointerenter', () => backend.warm?.());
  await connect(false);
}

void main();
