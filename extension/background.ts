import { DriveBackend } from '../src/net/backend/drive';
import { fetchAppConfig, type AppConfig } from '../src/net/backend/google';
import { troveToRecords } from '../src/net/backend/plainurl';
import type { Owner } from '../src/net/backend/types';
import { addParams } from '../src/net/model';
import { OwnTrove, type KV } from '../src/net/own';
import { idbQueue, queueDb } from '../src/net/queue';
import { checkDrive, ext, ExtTokens, log, login, session, siteFetch } from './auth';

const RENEW = 'renew';
const tokens = new ExtTokens();
let owner: Owner;
let own: OwnTrove | null = null;
let kv: KV;

/** localStorage for the shared code (device ID, download budget), mirrored into storage.local: a service worker has none. */
async function storageKV(): Promise<KV> {
  const data = ((await ext.storage.local.get('kv')).kv as Record<string, string> | undefined) ?? {};
  return {
    getItem: k => data[k] ?? null,
    setItem: (k, v) => { data[k] = v; void ext.storage.local.set({ kv: data }); },
  };
}

const ready = (async () => {
  kv = await storageKV();
  await tokens.load();
  tokens.hint = ((await ext.storage.local.get('siteUser')).siteUser as string | undefined) ?? '';
  let cfg: Promise<AppConfig> | null = null;
  const config = () => (cfg ??= fetchAppConfig(siteFetch).catch(e => { cfg = null; throw e; }));
  owner = new DriveBackend({ config, tokens, budgetStore: kv }).owner!;
})();

async function stored(key: string): Promise<string[]> {
  return ((await ext.storage.local.get(key))[key] as string[] | undefined) ?? [];
}

/** The own trove append-only; Google's window only if silent renewal fails. */
async function openOwn(): Promise<OwnTrove> {
  await ready;
  return (own ??= await OwnTrove.openToAppend(owner, true, { storage: kv, queue: await idbQueue(queueDb(false)).catch(() => undefined) }));
}

/** A stalled flush logs in again once, then sends what waited. */
async function flush(o: OwnTrove): Promise<void> {
  try {
    await o.flush();
  } catch (e) {
    if (!o.stalled) throw e;
    await owner.reconnect();
    await o.flush();
  }
}

async function add(fields: Record<string, string>, progress: (text: string) => void): Promise<void> {
  const link = addParams(`?${new URLSearchParams(fields)}`);
  if (!link) throw new Error('Not an http(s) link');
  tokens.onInteractive = () => progress('Waiting for the Google login window...');
  try {
    progress('Opening your trove...');
    const o = await openOwn();
    o.addLink({ url: link.url, tags: link.tags, ...(link.title ? { title: link.title } : {}), ...(link.notes ? { desc: link.notes } : {}) });
    progress('Writing to Drive...');
    await flush(o);
  } finally {
    tokens.onInteractive = null;
  }
  const used = new Set(await stored('usedTags'));
  for (const t of link.tags.split(' ').filter(Boolean)) used.add(t);
  await ext.storage.local.set({ usedTags: [...used] });
}

/** A failure shows as ! on the toolbar button, its message in the button's tooltip, until something succeeds. */
async function result(kind: string, ok: boolean, detail: string): Promise<void> {
  await log(kind, ok, detail);
  await ext.action.setBadgeText({ text: ok ? '' : '!' });
  await ext.action.setTitle({ title: ok ? 'add to goodlinks' : `goodlinks ${kind} failed: ${detail}` });
  if (!ok) await ext.action.setBadgeBackgroundColor({ color: '#c22' });
}

/** The page refused the panel (about:, the add-on store, PDF viewer): the panel opens in its own window instead. */
async function addWindow(url: string, title: string, why: string): Promise<void> {
  await log('open', false, `${url || 'this page'}: ${why}; opened the add window`);
  await ext.windows.create({ url: ext.runtime.getURL(`add.html?${new URLSearchParams({ url, title })}`), type: 'popup', width: 380, height: 480 });
}

async function renew(kind: string): Promise<void> {
  if (!(await session())) return;
  try {
    const s = await login(false);
    await tokens.load();
    await log(kind, true, s.email);
  } catch (e) {
    await log(kind, false, (e as Error).message);
  }
}

async function handle(msg: ExtMessage): Promise<unknown> {
  try {
    switch (msg.type) {
      case 'panel-shown':
        await log('panel', true, String(msg.detail));
        return null;
      case 'panel-failed':
        await addWindow(String(msg.url ?? ''), String(msg.title ?? ''), String(msg.error));
        return null;
      case 'import': {
        const res = await siteFetch('/trove.jsonl');
        if (!res.ok) throw new Error(`trove.jsonl HTTP ${res.status}`);
        const recs = await troveToRecords(await res.text());
        const o = await openOwn();
        const n = o.importLinks(recs);
        await flush(o);
        await log('import', true, `${n} of ${recs.length} links`);
        return null;
      }
      case 'tags':
        return [...new Set([...await stored('siteTags'), ...await stored('usedTags')])];
      case 'site':
        await ext.storage.local.set({ siteTags: msg.tags ?? [], siteUser: msg.user ?? '' });
        tokens.hint = String(msg.user ?? '');
        return null;
      case 'login': {
        const s = await login(true, tokens.hint);
        await tokens.load();
        await result('login', true, s.email);
        return null;
      }
      case 'renew':
        await renew('renew-now');
        return null;
      case 'drive': {
        const s = await session();
        if (!s) throw new Error('not logged in');
        await log('drive', true, await checkDrive(s.token));
        return null;
      }
    }
  } catch (e) {
    await result(msg.type, false, (e as Error).message);
    return { ok: false, error: (e as Error).message };
  }
  return null;
}

ext.alarms.create(RENEW, { periodInMinutes: 50 });
ext.alarms.onAlarm.addListener(a => { if (a.name === RENEW) void renew('renew-alarm'); });
ext.runtime.onStartup.addListener(() => { void renew('renew-startup'); });
ext.runtime.onMessage.addListener((msg, _sender, reply) => {
  void handle(msg).then(reply);
  return true;
});
ext.runtime.onConnect.addListener(port => {
  if (port.name !== 'add') return;
  const post = (m: unknown) => { try { port.postMessage(m); } catch { /* the panel closed */ } };
  port.onMessage.addListener(m => {
    const fields = m as Record<string, string>;
    add(fields, progress => post({ progress }))
      .then(() => { post({ ok: true }); return result('add', true, fields.url); },
        e => { post({ ok: false, error: (e as Error).message }); return result('add', false, `${fields.url}: ${(e as Error).message}`); })
      .catch(() => {});
  });
});
ext.action.onClicked.addListener(tab => {
  const open = tab.id === undefined ? Promise.reject(new Error('no tab'))
    : ext.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  open.then(() => log('open', true, `${tab.url ?? 'this page'}: script injected`),
    e => addWindow(tab.url ?? '', tab.title ?? '', (e as Error).message)).catch(() => {});
});
